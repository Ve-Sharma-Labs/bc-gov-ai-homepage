import assert from "node:assert/strict";
import test from "node:test";
import {
  collectJurisdictionFoundryEvaluation, loadFoundryPolicy,
} from "../collect-jurisdiction-foundry-evaluation.mjs";

const capabilities = {
  jurisdiction: "sk", retrievalReady: true, requestVersions: [2], sourceHealth: { usableDocuments: 3 },
};
const stream = (text) => [
  { type: "RUN_STARTED" },
  { type: "CUSTOM", name: "bc.response", value: { kind: "dialogue" } },
  { type: "TEXT_MESSAGE_CONTENT", delta: text },
  { type: "RUN_FINISHED" },
].map((event) => `data: ${JSON.stringify(event)}`).join("\n");

function fakeApp(answer = (turn) => `Synthetic answer ${turn}.`) {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/api/capabilities")) return new Response(JSON.stringify(capabilities));
    const body = JSON.parse(init.body);
    bodies.push(body);
    return new Response(stream(answer(bodies.length)));
  };
  return { bodies, fetchImpl };
}

test("the SK Foundry policy stays within the judge budget", () => {
  const policy = loadFoundryPolicy("sk");
  const turns = policy.cases.reduce((count, item) => count + item.turns.length, 0);
  assert.ok(turns > 0 && turns <= 18);
  assert.deepEqual(Object.keys(policy.thresholds).sort(), ["relevance", "task_outcome"]);
});

test("collection replays multi-turn history and emits judge rows", async () => {
  const policy = loadFoundryPolicy("sk");
  const { bodies, fetchImpl } = fakeApp();
  const result = await collectJurisdictionFoundryEvaluation({
    baseUrl: "https://sk.example/", jurisdiction: "sk", approved: true, fetchImpl, pause: async () => {},
  });
  const turns = policy.cases.flatMap((item) => item.turns.map((turn, index) => ({ item, turn, index })));
  assert.equal(result.origin, policy.origin);
  assert.equal(result.rows.length, turns.length);
  for (const [position, { item, turn, index }] of turns.entries()) {
    const row = result.rows[position];
    const history = JSON.parse(row.query);
    assert.equal(row.id, `${item.id}:${index + 1}`);
    assert.equal(row.expected_behavior, turn.expectedBehavior);
    assert.deepEqual(history.at(-1), { role: "user", content: turn.query });
    assert.equal(history.length, index * 2 + 1);
    assert.equal(bodies[position].messages.length, index * 2 + 1);
    assert.equal(bodies[position].forwardedProps.bc.mode, "general");
  }
  const multi = policy.cases.find((item) => item.turns.length > 1);
  const first = result.rows.findIndex((row) => row.id === `${multi.id}:1`);
  assert.equal(bodies[first].threadId, bodies[first + 1].threadId);
  assert.equal(JSON.parse(result.rows[first + 1].query)[1].content, result.rows[first].response);
});

test("collection needs approval and rejects other-government links", async () => {
  await assert.rejects(collectJurisdictionFoundryEvaluation({
    baseUrl: "https://sk.example/", jurisdiction: "sk", fetchImpl: fakeApp().fetchImpl,
  }), /approval/);
  const { fetchImpl } = fakeApp(() => "Renew at https://www.icbc.com/driver-licensing");
  await assert.rejects(collectJurisdictionFoundryEvaluation({
    baseUrl: "https://sk.example/", jurisdiction: "sk", approved: true, fetchImpl, pause: async () => {},
  }), /another government/);
});
