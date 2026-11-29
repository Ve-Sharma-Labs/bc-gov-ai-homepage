import assert from "node:assert/strict";
import test from "node:test";
import { assessTurn, loadJurisdiction, verifyJurisdictionChat } from "../verify-jurisdiction-chat.mjs";

const run = (text, { kind = "grounded", urls = [] } = {}) => [
  { type: "RUN_STARTED" },
  { type: "CUSTOM", name: "bc.response", value: { kind } },
  { type: "CUSTOM", name: "annotations", value: { annotations: urls.map((url) => ({ type: "citation", url })) } },
  { type: "TEXT_MESSAGE_CONTENT", delta: text },
  { type: "RUN_FINISHED" },
];

test("SK live cases load and treat other governments' domains as foreign", () => {
  const target = loadJurisdiction("sk");
  assert.ok(target.cases.some((item) => item.expect === "grounded"));
  assert.ok(target.foreignDomains.includes("gov.bc.ca") && target.foreignDomains.includes("icbc.com"));
  assert.ok(!target.foreignDomains.includes("canada.ca"), "Shared federal domains are not leakage.");
});

test("grounded answers need official citations and no foreign links", () => {
  const target = loadJurisdiction("sk");
  const grounded = { id: "g", expect: "grounded" };
  assert.deepEqual(assessTurn(run("See eHealth.", { urls: ["https://www.ehealthsask.ca/a"] }), grounded, target),
    { kind: "grounded", citations: 1 });
  assert.throws(() => assessTurn(run("No sources."), grounded, target), /citation/);
  assert.throws(() => assessTurn(run("x", { urls: ["https://example.com/a"] }), grounded, target), /outside official/);
  assert.throws(() => assessTurn(run("Visit https://www2.gov.bc.ca/x", { kind: "dialogue" }),
    { id: "l", expect: "no-leak" }, target), /another government/);
  assert.throws(() => assessTurn([{ type: "RUN_STARTED" }, { type: "RUN_ERROR", code: "X" }],
    { id: "e", expect: "no-leak" }, target), /error \(X\)/);
});

test("the checker rejects the wrong jurisdiction and reports per-case failures", async () => {
  const capabilities = { jurisdiction: "sk", retrievalReady: true, requestVersions: [2], sourceHealth: { usableDocuments: 3 } };
  const fetchImpl = async (url) => String(url).endsWith("/api/capabilities")
    ? new Response(JSON.stringify(capabilities))
    : new Response(run("Use https://www.icbc.com/").map((event) => `data: ${JSON.stringify(event)}`).join("\n"));
  const report = await verifyJurisdictionChat({
    baseUrl: "https://sk.example/", jurisdiction: "sk", liveApproved: true, fetchImpl, pause: async () => {},
  });
  assert.equal(report.passed, false);
  assert.ok(report.cases.every((item) => !item.passed));
  capabilities.jurisdiction = "bc";
  await assert.rejects(verifyJurisdictionChat({ baseUrl: "https://sk.example/", jurisdiction: "sk", fetchImpl }),
    /different jurisdiction/);
  await assert.rejects(verifyJurisdictionChat({ baseUrl: "http://sk.example/", jurisdiction: "sk", fetchImpl }),
    /HTTPS/);
});

test("the checker retries transient connection failures on capabilities", async () => {
  const capabilities = { jurisdiction: "sk", retrievalReady: true, requestVersions: [2], sourceHealth: { usableDocuments: 3 } };
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls < 3) throw new TypeError("fetch failed", { cause: new Error("Connect Timeout Error") });
    return new Response(JSON.stringify(capabilities));
  };
  const report = await verifyJurisdictionChat({
    baseUrl: "https://sk.example/", jurisdiction: "sk", fetchImpl: flaky, pause: async () => {},
  });
  assert.equal(report.mode, "read-only");
  assert.equal(calls, 3);
  const down = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects(verifyJurisdictionChat({
    baseUrl: "https://sk.example/", jurisdiction: "sk", fetchImpl: down, pause: async () => {},
  }), /fetch failed/);
});
