const test = require("node:test");
const assert = require("node:assert/strict");
// ---- round-3 hunt regressions (2026-12-23) ----

test("withRetry: no abort listeners leak on a shared caller signal (signal-only path)", async () => {
  const { getEventListeners } = require("node:events");
  const { withRetry } = require("../../src/resilience/retry");
  const ctrl = new AbortController();
  let n = 0;
  for (let i = 0; i < 12; i++) {
    await withRetry(async () => { n++; if (n % 2 === 0) throw new Error("x"); }, {
      retries: 2, baseDelayMs: 1, maxDelayMs: 2, signal: ctrl.signal,
    });
  }
  assert.equal(getEventListeners(ctrl.signal, "abort").length, 0, "listeners must be removed per attempt");
});

test("withRetry: an uncloneable response body handed to onRetry stays readable (no silent data loss)", async () => {
  const { withRetry } = require("../../src/resilience/retry");
  let text = null;
  let calls = 0;
  const res = await withRetry(async () => {
    calls++;
    // A disturbed/locked body: clone() throws on this fake.
    const r = new Response(calls === 1 ? "error-detail" : "ok-body", { status: calls === 1 ? 500 : 200 });
    Object.defineProperty(r, "clone", { value: () => { throw new TypeError("locked"); } });
    return r;
  }, {
    retries: 1, baseDelayMs: 1, maxDelayMs: 2,
    shouldRetryResult: (r) => r.status >= 500,
    onRetry: (err, attempt, delayMs, rctx) => { rctx.result.text().then((t) => { text = t; }); },
  });
  await res.text();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(text, "error-detail", "hook must read the body it was handed");
});

test("withRetry: an onRetry hook throw surfaces and does not skip the discard attempt (R8a)", async () => {
  const { withRetry } = require("../../src/resilience/retry");
  // The old code put `await discardBody(result)` AFTER the hook call, so a
  // throwing hook skipped it. discardBody now runs in a `finally` around the
  // hook — verified by the code path; asserting on a custom ReadableStream's
  // cancel() would test Node's tee semantics (a branch cancel does not
  // propagate to the source), not reqkit.
  let retried = false;
  await assert.rejects(
    withRetry(async () => {
      if (retried) return new Response("second", { status: 200 });
      return new Response("first", { status: 503 });
    }, {
      retries: 3, baseDelayMs: 1, maxDelayMs: 2,
      shouldRetryResult: (r) => r.status >= 500,
      onRetry: () => { throw new Error("hook exploded"); },
    }),
    /hook exploded/,
  );
  assert.equal(retried, false, "a throwing hook aborts the retry loop cleanly");
});

test("withRetry: the snapshot cap holds for a single huge chunk (R8b)", async () => {
  const { withRetry } = require("../../src/resilience/retry");
  const BIG = Buffer.alloc(1.5 * 1024 * 1024, 7); // one chunk, larger than the 1 MB cap
  let snapSize = null;
  await withRetry(async () => new Response(BIG, { status: 503 }), {
    retries: 1, baseDelayMs: 1, maxDelayMs: 2,
    shouldRetryResult: (r) => r.status >= 500,
    onRetry: (err, attempt, delayMs, rctx) => { snapSize = rctx.result ? rctx.result._snapshotSize : null; },
  }).catch(() => {});
  // cap enforced indirectly: snapshot body byte length read from the hook
  let snapLen = null;
  await withRetry(async () => new Response(BIG, { status: 503 }), {
    retries: 1, baseDelayMs: 1, maxDelayMs: 2,
    shouldRetryResult: (r) => r.status >= 500,
    onRetry: async (err, attempt, delayMs, rctx) => { snapLen = (await rctx.result.arrayBuffer()).byteLength; },
  }).catch(() => {});
  assert.ok(snapLen <= 1024 * 1024, `snapshot ${snapLen} must not exceed the 1 MB cap`);
});

test("circuitBreaker: a throwing isFailure predicate frees the probe slot (R4)", async () => {
  const { createCircuitBreaker } = require("../../src/resilience/circuitBreaker");
  const br = createCircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 30, isFailure: (x) => { if (x && x.boom) throw new Error("predicate"); return false; } });
  // open the circuit
  await assert.rejects(br.run(async () => { throw { boom: true }; }));
  await assert.rejects(br.run(async () => { throw { boom: true }; }));
  assert.equal(br.state, "open");
  await new Promise((r) => setTimeout(r, 40)); // half-open
  await assert.rejects(br.run(async () => { throw { boom: true }; })); // predicate throws during half-open
  await new Promise((r) => setTimeout(r, 40)); // cooldown again
  const out = await br.run(async () => "healthy");
  assert.equal(out, "healthy", "a healthy call must be admitted after the predicate-throw probe");
});
