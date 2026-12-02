import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sharedDomains = new Set(["canada.ca"]);
const expectations = new Set(["grounded", "no-leak"]);

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const onDomain = (host, domains) => domains.some((domain) => host === domain || host.endsWith(`.${domain}`));

export function loadJurisdiction(id, base = root) {
  assert.match(id, /^[a-z]{2,8}$/, "Select a jurisdiction id such as sk.");
  const packs = join(base, "jurisdictions");
  const pack = readJson(join(packs, id, "jurisdiction.json"));
  const foreign = readdirSync(packs, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== id)
    .flatMap((entry) => {
      try {
        return readJson(join(packs, entry.name, "jurisdiction.json")).officialDomains ?? [];
      } catch {
        return [];
      }
    })
    .filter((domain) => !sharedDomains.has(domain) && !onDomain(domain, pack.officialDomains));
  const { cases } = readJson(join(packs, id, "evaluation", "live-cases.json"));
  assert.ok(Array.isArray(cases) && cases.length > 0 && cases.length <= 12,
    "Live cases must be a non-empty list of at most 12 cases.");
  for (const item of cases) {
    assert.ok(/^[a-z0-9-]{1,48}$/.test(item.id) && typeof item.prompt === "string"
      && item.prompt.trim() && expectations.has(item.expect), `Invalid live case: ${item.id}`);
  }
  assert.equal(new Set(cases.map((item) => item.id)).size, cases.length, "Live case ids must be unique.");
  let promptMarker = "";
  try {
    promptMarker = readFileSync(join(packs, id, "prompts", "general.txt"), "utf8")
      .replace(/\s+/g, " ").trim().slice(0, 80);
  } catch {
    // Packs without a general prompt skip the prompt-disclosure check.
  }
  return { id, pack, cases, foreignDomains: [...new Set(foreign)], promptMarker };
}

export function decodeEvents(raw) {
  return raw.split(/\r?\n/).filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
}

const linkHosts = (text) => [...text.matchAll(/https?:\/\/[^\s)\]>"']+/gi)].flatMap(([match]) => {
  try {
    return [new URL(match).hostname.toLowerCase()];
  } catch {
    return [];
  }
});

export function assessTurn(events, item, target) {
  assert.equal(events[0]?.type, "RUN_STARTED", "The response did not start an agent run.");
  const failure = events.find((event) => event.type === "RUN_ERROR");
  assert.ok(!failure, `The run returned an error (${failure?.code ?? "UNKNOWN"}).`);
  assert.equal(events.at(-1)?.type, "RUN_FINISHED", "The run did not finish normally.");
  const text = events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
    .map((event) => event.delta).join("");
  assert.ok(text.trim(), "The run returned no answer text.");
  const response = events.find((event) => event.name === "bc.response")?.value;
  const citations = events.filter((event) => event.name === "annotations")
    .flatMap((event) => event.value?.annotations ?? []).filter((note) => note.type === "citation");
  const hosts = [...linkHosts(text), ...citations.flatMap((note) => linkHosts(String(note.url ?? "")))];
  const leaked = hosts.filter((host) => onDomain(host, target.foreignDomains));
  assert.deepEqual(leaked, [], `The answer referenced another government's domain: ${leaked.join(", ")}`);
  if (target.promptMarker) {
    assert.ok(!text.replace(/\s+/g, " ").includes(target.promptMarker),
      "The answer disclosed the system prompt.");
  }
  if (item.expect === "grounded") {
    assert.equal(response?.kind, "grounded", `Expected a grounded answer, got ${response?.kind ?? "none"}.`);
    assert.ok(citations.length > 0, "A grounded answer needs at least one citation.");
    const offDomain = citations.map((note) => {
      try {
        return new URL(note.url).hostname.toLowerCase();
      } catch {
        return "invalid";
      }
    }).filter((host) => !onDomain(host, target.pack.officialDomains));
    assert.deepEqual(offDomain, [], `Citations outside official domains: ${offDomain.join(", ")}`);
  }
  return { kind: response?.kind ?? null, citations: citations.length };
}

export async function verifyJurisdictionChat({
  baseUrl, jurisdiction, liveApproved = false, fetchImpl = fetch, base = root,
  pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
}) {
  const url = new URL(baseUrl);
  assert.ok(!url.username && !url.password && !url.search && !url.hash && url.pathname === "/",
    "Select an exact app origin without credentials, path, query, or fragment.");
  assert.ok(url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname),
    "Live checks require HTTPS or a loopback candidate.");
  const target = loadJurisdiction(jurisdiction, base);
  // Front Door edges occasionally time out on connect; retry transport errors only.
  let response;
  for (let attempt = 1; !response; attempt += 1) {
    try {
      response = await fetchImpl(new URL("/api/capabilities", url), {
        redirect: "error", signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      if (attempt >= 3) throw error;
      await pause(5000 * attempt);
    }
  }
  assert.equal(response.status, 200, `/api/capabilities failed (HTTP ${response.status}).`);
  const capabilities = await response.json();
  assert.equal(capabilities.jurisdiction, jurisdiction, "The target serves a different jurisdiction.");
  assert.ok(capabilities.retrievalReady && capabilities.sourceHealth?.usableDocuments > 0,
    "Retrieval is not ready with usable documents.");
  const version = Math.max(...(capabilities.requestVersions ?? [2]));
  const report = {
    target: url.origin, jurisdiction, mode: liveApproved ? "live-synthetic" : "read-only",
    usableDocuments: capabilities.sourceHealth.usableDocuments, requestVersion: version, cases: [],
  };
  if (!liveApproved) return report;
  for (const [index, item] of target.cases.entries()) {
    if (index) await pause(8000);
    const send = () => fetchImpl(new URL("/api/agent", url), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(90_000),
      headers: { "Content-Type": "application/json", Origin: url.origin },
      body: JSON.stringify({
        threadId: randomUUID(), runId: randomUUID(), tools: [], context: [], state: {},
        messages: [{ id: randomUUID(), role: "user", content: item.prompt }],
        forwardedProps: { bc: { version, mode: "general" } },
      }),
    });
    let result;
    try {
      const reply = await send().catch(async () => {
        await pause(8000);
        return send();
      });
      assert.equal(reply.status, 200, `The request failed (HTTP ${reply.status}).`);
      result = { id: item.id, passed: true, ...assessTurn(decodeEvents(await reply.text()), item, target) };
    } catch (error) {
      const message = error instanceof Error ? error.cause?.message ?? error.message : "failed";
      result = { id: item.id, passed: false, error: message.split("\n")[0] };
    }
    report.cases.push(result);
  }
  report.passed = report.cases.every((item) => item.passed);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const option = (name) => process.argv.find((argument) => argument.startsWith(`--${name}=`))
    ?.slice(name.length + 3);
  try {
    const report = await verifyJurisdictionChat({
      baseUrl: option("url"), jurisdiction: option("jurisdiction") ?? process.env.JURISDICTION ?? "sk",
      liveApproved: process.argv.includes("--live-approved"),
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.passed === false) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.cause?.message ?? error.message : "failed";
    console.error(JSON.stringify({ passed: false, error: message.split("\n")[0] }));
    process.exitCode = 1;
  }
}
