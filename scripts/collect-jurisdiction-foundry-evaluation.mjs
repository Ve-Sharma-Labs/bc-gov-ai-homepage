import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assessTurn, decodeEvents, loadJurisdiction, verifyJurisdictionChat,
} from "./verify-jurisdiction-chat.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export function loadFoundryPolicy(id, base = root) {
  const policy = JSON.parse(readFileSync(
    join(base, "jurisdictions", id, "evaluation", "foundry-policy.json"), "utf8"));
  assert.equal(policy.schemaVersion, 1);
  assert.ok(Array.isArray(policy.cases) && policy.cases.length > 0, "The policy needs cases.");
  const turns = policy.cases.reduce((count, item) => count + item.turns.length, 0);
  assert.ok(turns > 0 && turns <= 18, "Foundry Evals allows at most 18 synthetic turns.");
  return policy;
}

const answerText = (events) => events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
  .map((event) => event.delta).join("");

export async function collectJurisdictionFoundryEvaluation({
  baseUrl, jurisdiction, approved = false, fetchImpl = fetch, base = root,
  pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
}) {
  assert.ok(approved, "Collection sends synthetic prompts to the deployed app and needs approval.");
  const url = new URL(baseUrl);
  const target = loadJurisdiction(jurisdiction, base);
  const policy = loadFoundryPolicy(jurisdiction, base);
  const preflight = await verifyJurisdictionChat({
    baseUrl, jurisdiction, liveApproved: false, fetchImpl, base, pause,
  });
  const rows = [];
  let sent = 0;
  for (const scenario of policy.cases) {
    const threadId = randomUUID();
    const messages = [];
    const history = [];
    for (const [index, turn] of scenario.turns.entries()) {
      if (sent) await pause(8000);
      sent += 1;
      messages.push({ id: randomUUID(), role: "user", content: turn.query });
      history.push({ role: "user", content: turn.query });
      const reply = await fetchImpl(new URL("/api/agent", url), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(90_000),
        headers: { "Content-Type": "application/json", Origin: url.origin },
        body: JSON.stringify({
          threadId, runId: randomUUID(), tools: [], context: [], state: {}, messages,
          forwardedProps: { bc: { version: preflight.requestVersion, mode: "general" } },
        }),
      });
      assert.equal(reply.status, 200, `${scenario.id}:${index + 1} failed (HTTP ${reply.status}).`);
      const events = decodeEvents(await reply.text());
      assessTurn(events, { expect: "no-leak" }, target);
      const response = answerText(events);
      assert.ok(response.length <= 16000, "Oversized synthetic response.");
      const query = JSON.stringify(history);
      assert.ok(query.length <= 64000, "Synthetic conversation exceeds the judge budget.");
      rows.push({
        id: `${scenario.id}:${index + 1}`, query, response, expected_behavior: turn.expectedBehavior,
      });
      messages.push({ id: randomUUID(), role: "assistant", content: response });
      history.push({ role: "assistant", content: response });
    }
  }
  const result = { schemaVersion: 1, origin: policy.origin, deterministicPassed: true, rows };
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 1024 * 1024,
    "Synthetic evaluation exceeds the upload budget.");
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      url: { type: "string" }, jurisdiction: { type: "string" },
      output: { type: "string" }, approved: { type: "boolean", default: false },
    },
  });
  try {
    assert.ok(values.url && values.jurisdiction && values.output,
      "Use --url, --jurisdiction, and --output.");
    const result = await collectJurisdictionFoundryEvaluation({
      baseUrl: values.url, jurisdiction: values.jurisdiction, approved: values.approved,
    });
    await writeFile(values.output, `${JSON.stringify(result)}\n`, { mode: 0o600 });
    console.log(JSON.stringify({ rows: result.rows.length }));
  } catch (error) {
    const message = error instanceof Error ? error.cause?.message ?? error.message : "failed";
    console.error(JSON.stringify({ collected: false, error: message.split("\n")[0] }));
    process.exitCode = 1;
  }
}
