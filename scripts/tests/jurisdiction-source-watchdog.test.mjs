import assert from "node:assert/strict";
import test from "node:test";
import { assessSourceHealth, readSourceHealth } from "../jurisdiction-source-watchdog.mjs";

const now = new Date("2026-11-29T00:00:00Z");
const ready = {
  status: "ready", usableDocuments: 42, expiredDocuments: 0, rejectedChunks: 0,
  missingSourceIds: [], errorCode: null, nextExpiryAt: "2027-02-01T00:00:00Z",
};

test("healthy sources with distant expiry raise nothing", () => {
  assert.deepEqual(assessSourceHealth(ready, { now }).findings, []);
});

test("approaching expiry, missing sources and degraded status are findings", () => {
  const soon = assessSourceHealth({ ...ready, nextExpiryAt: "2026-12-01T16:06:05Z" }, { now });
  assert.equal(soon.healthy, false);
  assert.equal(soon.daysRemaining, 2);
  assert.match(soon.findings[0], /expires 2026-12-01/);
  const degraded = assessSourceHealth({
    ...ready, status: "degraded", expiredDocuments: 3, missingSourceIds: ["sk-sgi-content"], usableDocuments: 0,
  }, { now });
  assert.equal(degraded.findings.length, 4);
  assert.equal(assessSourceHealth(null).healthy, false);
});

test("reading health checks the jurisdiction and retries connection failures", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ jurisdiction: "sk", sourceHealth: ready }), {
      headers: { "x-bc-api-deployment": "sk-ec9847f30b9671be" },
    });
  };
  const result = await readSourceHealth({
    baseUrl: "https://sk.example/", jurisdiction: "sk", fetchImpl, pause: async () => {},
  });
  assert.equal(result.deployment, "sk-ec9847f30b9671be");
  assert.equal(calls, 2);
  await assert.rejects(readSourceHealth({ baseUrl: "https://sk.example/", jurisdiction: "bc", fetchImpl }),
    /different jurisdiction/);
  await assert.rejects(readSourceHealth({ baseUrl: "http://sk.example/", jurisdiction: "sk", fetchImpl }), /HTTPS/);
});
