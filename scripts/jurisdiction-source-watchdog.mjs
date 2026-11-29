import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const DAY = 24 * 60 * 60 * 1000;

// Pure so the thresholds are testable without a deployment.
export function assessSourceHealth(health, { now = new Date(), warnDays = 14 } = {}) {
  const findings = [];
  if (!health || typeof health !== "object") return { healthy: false, findings: ["Source health is missing."] };
  if (health.status !== "ready") findings.push(`Status is ${health.status ?? "unknown"}, not ready.`);
  if (health.errorCode) findings.push(`Error code: ${health.errorCode}.`);
  if ((health.expiredDocuments ?? 0) > 0) findings.push(`${health.expiredDocuments} document(s) expired.`);
  if ((health.rejectedChunks ?? 0) > 0) findings.push(`${health.rejectedChunks} chunk(s) rejected.`);
  if (health.missingSourceIds?.length) findings.push(`Missing sources: ${health.missingSourceIds.join(", ")}.`);
  if (!(health.usableDocuments > 0)) findings.push("No usable documents.");
  let daysRemaining = null;
  if (health.nextExpiryAt) {
    const expiry = Date.parse(health.nextExpiryAt);
    if (Number.isNaN(expiry)) findings.push("Next expiry date is unreadable.");
    else {
      daysRemaining = Math.floor((expiry - now.getTime()) / DAY);
      if (daysRemaining <= warnDays) {
        findings.push(`Earliest source evidence expires ${health.nextExpiryAt} (${daysRemaining} day(s)).`);
      }
    }
  }
  return { healthy: findings.length === 0, daysRemaining, findings };
}

export async function readSourceHealth({ baseUrl, jurisdiction, fetchImpl = fetch, pause, attempts = 3 }) {
  const url = new URL(baseUrl);
  assert.equal(url.protocol, "https:", "Use an HTTPS deployment URL.");
  const wait = pause ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetchImpl(new URL("/api/capabilities", url), {
        redirect: "error", signal: AbortSignal.timeout(30_000),
      });
      assert.equal(response.status, 200, `Capabilities returned HTTP ${response.status}.`);
      const capabilities = await response.json();
      assert.equal(capabilities.jurisdiction, jurisdiction, "The URL serves a different jurisdiction.");
      return {
        deployment: response.headers.get("x-bc-api-deployment"),
        sourceHealth: capabilities.sourceHealth ?? null,
      };
    } catch (error) {
      if (attempt >= attempts || !(error instanceof TypeError)) throw error;
      await wait(5000 * attempt);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      url: { type: "string" }, jurisdiction: { type: "string" },
      "warn-days": { type: "string", default: "14" },
    },
  });
  try {
    assert.ok(values.url && values.jurisdiction, "Use --url and --jurisdiction.");
    const { deployment, sourceHealth } = await readSourceHealth({
      baseUrl: values.url, jurisdiction: values.jurisdiction,
    });
    const result = assessSourceHealth(sourceHealth, { warnDays: Number(values["warn-days"]) });
    console.log(JSON.stringify({ jurisdiction: values.jurisdiction, deployment, ...result, sourceHealth }));
    if (!result.healthy) process.exitCode = 2;
  } catch (error) {
    const message = error instanceof Error ? error.cause?.message ?? error.message : "failed";
    console.log(JSON.stringify({
      jurisdiction: values.jurisdiction, healthy: false, findings: [`Check failed: ${message.split("\n")[0]}`],
    }));
    process.exitCode = 1;
  }
}
