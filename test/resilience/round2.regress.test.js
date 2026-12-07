const test = require("node:test");
const assert = require("node:assert/strict");
const { withRetry } = require("../../src");
const { withHedge } = require("../../src");
const { getEventListeners } = require("node:events");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("withRetry: no abort-listener accumulation on a long-lived caller signal", async () => {
  const signal = AbortSignal.timeout(30000);
  for (let i = 0; i < 20; i++) {
    await withRetry(() => "ok", { retries: 0, totalDeadlineMs: 50, signal });
  }
  assert.equal(getEventListeners(signal, "abort").length, 0, "one withRetry call must not leave a listener behind");
});

test("withRetry: a non-Error abort reason surfaces as-is", async () => {
  const ctl = new AbortController();
  const reason = { code: "SHUTDOWN" };
  const p = withRetry(() => sleep(1000).then(() => "late"), { retries: 0, signal: ctl.signal });
  setTimeout(() => ctl.abort(reason), 20);
  await assert.rejects(p, (err) => err === reason, "the caller's exact reason object comes back");
});

test("withHedge: a throwing isFailure predicate settles instead of hanging forever", async () => {
  const p = withHedge(async (signal) => new Response("x", { status: 503 }), {
    delayMs: 10,
    isFailure: () => {
      throw new Error("buggy predicate");
    },
  });
  const outcome = await Promise.race([
    p.then(() => "resolved", (e) => `rejected:${e.message}`),
    sleep(300).then(() => "HUNG"),
  ]);
  assert.equal(outcome, "rejected:buggy predicate");
});

test("withHedge: a throwing delayMs function settles instead of hanging forever", async () => {
  const p = withHedge(async () => new Response("x", { status: 503 }), {
    delayMs: () => {
      throw new Error("buggy delay");
    },
    hedgeOnError: false,
  });
  const outcome = await Promise.race([
    p.then(() => "resolved", (e) => `rejected:${e.message}`),
    sleep(300).then(() => "HUNG"),
  ]);
  assert.equal(outcome, "rejected:buggy delay");
});

test("createCircuitBreaker: halfOpenMax 0 is refused (it would deadlock half-open)", () => {
  const { createCircuitBreaker } = require("../../src");
  assert.throws(() => createCircuitBreaker({ halfOpenMax: 0 }), /halfOpenMax/);
});
