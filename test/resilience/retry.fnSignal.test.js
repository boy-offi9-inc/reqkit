const test = require("node:test");
const assert = require("node:assert/strict");
const { withRetry } = require("../../src");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("withRetry: fnSignal controller is aborted when the total deadline fires", async () => {
  const ctl = new AbortController();
  let sawSignal = false;
  const attempt = new Promise((resolve, reject) => {
    ctl.signal.addEventListener("abort", () => {
      sawSignal = true;
      reject(ctl.signal.reason);
    });
  });
  const p = withRetry(() => attempt, { retries: 0, totalDeadlineMs: 60, fnSignal: ctl });
  await assert.rejects(p, (err) => {
    assert.equal(err.name, "DeadlineError");
    return true;
  });
  assert.equal(sawSignal, true, "the in-flight attempt's controller must be aborted, not abandoned");
});

test("withRetry: fnSignal is aborted with the caller's signal reason too", async () => {
  const ctl = new AbortController();
  const caller = new AbortController();
  const reason = new Error("user said stop");
  const p = withRetry(() => sleep(1000).then(() => "late"), { retries: 0, totalDeadlineMs: 5000, signal: caller.signal, fnSignal: ctl });
  setTimeout(() => caller.abort(reason), 30);
  await assert.rejects(p, (err) => err === reason);
  assert.equal(ctl.signal.aborted, true);
  assert.equal(ctl.signal.reason, reason);
});

test("withRetry: a bare AbortSignal as fnSignal is refused loudly (a signal cannot be aborted)", async () => {
  await assert.rejects(
    withRetry(() => "x", { retries: 0, totalDeadlineMs: 100, fnSignal: new AbortController().signal }),
    /fnSignal must be an AbortController/
  );
});
