#!/usr/bin/env node
// Offline jurisdiction pack checks shared by PR CI and the scheduled rights-expiry watch.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { contentPath, loadJurisdiction } from "./jurisdiction.mjs";
import { root } from "./runtime.mjs";

const DAY = 86_400_000;

export function listJurisdictions(repositoryRoot = root) {
  const packs = path.join(repositoryRoot, "jurisdictions");
  return readdirSync(packs, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(packs, entry.name, "jurisdiction.json")))
    .map((entry) => entry.name)
    .sort();
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function checkJurisdiction(id, { repositoryRoot = root, now = new Date(), warnDays = 14 } = {}) {
  const result = { id, errors: [], warnings: [], reviewSha256: null, expiresAt: null, daysRemaining: null };
  let pack;
  try {
    pack = loadJurisdiction(id, repositoryRoot);
  } catch (error) {
    result.errors.push(`manifest: ${error.message}`);
    return result;
  }
  const logoName = path.basename(pack.brand.logo);
  const logoCandidates = [
    path.join(repositoryRoot, "jurisdictions", id, "brand", logoName),
    path.join(repositoryRoot, "apps", "web", "brand-assets", id, "public", "brand", logoName),
  ];
  if (!logoCandidates.some(existsSync)) result.errors.push(`brand: missing ${logoName} in pack or web brand assets`);
  for (const [key, relative] of Object.entries(pack.content ?? {})) {
    if (typeof relative === "string" && !existsSync(contentPath(relative, repositoryRoot))) {
      result.errors.push(`content.${key}: missing ${relative}`);
    }
  }
  if (pack.sourcePolicy.approvalStatus !== "reviewed-operation-grants") return result;

  const reviewFile = contentPath(pack.sourcePolicy.operationReview.path, repositoryRoot);
  if (!existsSync(reviewFile)) {
    result.errors.push(`rights: missing ${pack.sourcePolicy.operationReview.path}`);
    return result;
  }
  result.reviewSha256 = sha256(reviewFile);
  const review = JSON.parse(readFileSync(reviewFile, "utf8"));
  if (review.jurisdictionId !== id) result.errors.push("rights: review belongs to another jurisdiction");
  if (review.revocation?.status !== "active") result.errors.push(`rights: review is ${review.revocation?.status ?? "unknown"}`);
  for (const evidence of review.evidence ?? []) {
    const file = path.join(path.dirname(reviewFile), evidence.file ?? "");
    if (!evidence.file || path.dirname(path.resolve(file)) !== path.dirname(reviewFile)) {
      result.errors.push(`rights: evidence ${evidence.id} has an invalid file reference`);
    } else if (!existsSync(file)) {
      result.errors.push(`rights: evidence ${evidence.id} file ${evidence.file} is missing`);
    } else if (sha256(file) !== evidence.sha256) {
      result.errors.push(`rights: evidence ${evidence.id} bytes do not match review.json (check line-ending normalization)`);
    }
  }
  const expires = new Date(review.expiresAt);
  if (Number.isNaN(expires.getTime())) {
    result.errors.push("rights: review has no valid expiresAt");
    return result;
  }
  result.expiresAt = expires.toISOString();
  result.daysRemaining = Math.floor((expires.getTime() - now.getTime()) / DAY);
  if (expires <= now) result.errors.push(`rights: review expired at ${result.expiresAt}`);
  else if (result.daysRemaining < warnDays) {
    result.warnings.push(`rights: review expires in ${result.daysRemaining} day(s) at ${result.expiresAt}`);
  }
  return result;
}

export function checkGitAttributes(repositoryRoot = root) {
  const file = path.join(repositoryRoot, ".gitattributes");
  const rules = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/u).map((line) => line.trim()) : [];
  return rules.includes("jurisdictions/*/ingestion/rights/** -text")
    ? []
    : [".gitattributes must keep 'jurisdictions/*/ingestion/rights/** -text' so rights evidence bytes stay pinned"];
}

function main(argv) {
  const json = argv.includes("--json");
  const warnArg = argv.find((arg) => arg.startsWith("--warn-days="));
  const warnDays = warnArg ? Number(warnArg.split("=")[1]) : 14;
  const selected = argv.filter((arg) => !arg.startsWith("--"));
  const ids = selected.length ? selected : listJurisdictions();
  const results = ids.map((id) => checkJurisdiction(id, { warnDays }));
  const repositoryErrors = checkGitAttributes();
  const annotate = process.env.GITHUB_ACTIONS === "true";
  for (const message of repositoryErrors) console.error(annotate ? `::error::${message}` : `ERROR ${message}`);
  for (const result of results) {
    for (const message of result.errors) console.error(annotate ? `::error title=${result.id}::${message}` : `ERROR [${result.id}] ${message}`);
    for (const message of result.warnings) console.warn(annotate ? `::warning title=${result.id}::${message}` : `WARN [${result.id}] ${message}`);
  }
  if (json) console.log(JSON.stringify({ jurisdictions: results, repositoryErrors }, null, 2));
  else for (const result of results) {
    const expiry = result.expiresAt ? `, rights expire ${result.expiresAt} (${result.daysRemaining}d)` : "";
    console.log(`${result.errors.length ? "FAIL" : "ok"} ${result.id}${expiry}`);
  }
  return repositoryErrors.length || results.some((result) => result.errors.length) ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main(process.argv.slice(2));
}
