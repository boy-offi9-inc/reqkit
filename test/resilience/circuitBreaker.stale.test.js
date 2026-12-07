const test = require("node:test");
const assert = require("node:assert/strict");
const { createCircuitBreaker } = require("../../src");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("circuitBreaker: a stale failure from a superseded generation cannot re-open a recovered circuit", async () => {
  const breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 20, halfOpenMax: 2 });
  // Admitted while closed (generation 0); FAILS after the circuit has opened,
  // cooled down and been closed again by a fresh probe.
  const stale = breaker.run(async () => { await sleep(70); throw new Error("stale-fail"); }).catch(() => "settled");
  await assert.rejects(breaker.run(async () => { throw new Error("A"); }));
  assert.equal(breaker.state, "open");
  await sleep(30); // -> half-open
  assert.equal(await breaker.run(async () => "fresh-ok"), "fresh-ok");
  assert.equal(breaker.state, "closed");
  await stale;
  // Old code: recordFailure() had no generation guard (only recordSuccess
  // did) -> the late failure counted as fresh -> failures 1 >= threshold ->
  // the healthy circuit re-opened. Fixed: superseded generations are ignored.
  assert.equal(breaker.state, "closed", "a superseded generation's failure must not re-open the circuit");
  assert.equal(await breaker.run(async () => "after"), "after");
});
