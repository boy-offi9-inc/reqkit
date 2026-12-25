const { RetryAbortedError, sleep } = require("../internal/sleep");
const { getWaitMsFromHeaders, discardBody } = require("../internal/http");

const SNAPSHOT_CAP = 1024 * 1024; // 1 MB: error bodies for hooks are small

async function snapshotResponse(response) {
  if (!response || typeof response.clone !== "function") return response;
  try {
    const clone = response.clone();
    const reader = clone.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // The cap must hold PER CHUNK too: a body delivered as one >=1 MB chunk
      // (servers love to buffer a whole error page) used to be buffered whole.
      const room = SNAPSHOT_CAP - total;
      if (value.byteLength > room) {
        const piece = value.subarray(0, Math.max(0, room));
        if (piece.length) { chunks.push(piece); total += piece.byteLength; }
        // Fire-and-forget: on in-memory (mock) responses reader.cancel() can
        // never settle, and awaiting a handle-less promise lets Node exit
        // silently mid-flight. The dangling promise doesn't keep the loop alive.
        Promise.resolve(reader.cancel()).catch(() => {});
        break;
      }
      total += value.byteLength;
      chunks.push(value);
    }
    const body = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { body.set(c, off); off += c.byteLength; }
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch {
    return response;
  }
}


function defaultShouldRetry(err) {
  // Retry thrown errors except deliberate aborts. Narrow it with `shouldRetry`
  // (e.g. network errors only). HTTP *statuses* aren't errors with fetch, so
  // opt in with `retryStatusCodes` / `shouldRetryResult`.
  return Boolean(err) && err.name !== "AbortError";
}

/**
 * Throw this from inside `fn` to stop retrying immediately. If you pass an
 * Error, that exact error is what withRetry rethrows; with a string, the
 * StopRetry itself is thrown. (Same idea as p-retry's AbortError.)
 */
class StopRetry extends Error {
  constructor(reasonOrMessage) {
    const isError = reasonOrMessage instanceof Error;
    super(isError ? reasonOrMessage.message : String(reasonOrMessage ?? "Retrying was stopped"));
    this.name = "StopRetry";
    this.original = isError ? reasonOrMessage : null;
  }
}

/**
 * Retries an async function with exponential backoff + jitter. Retries on
 * thrown errors, and — opt-in — on *results* too (HTTP status codes, or any
 * predicate), honoring Retry-After / X-RateLimit-Reset when the result has
 * headers.
 *
 * @param {(attempt: number) => Promise<any>} fn
 * @param {object} [opts]
 * @param {number} [opts.retries=3] - max retry attempts after the first try (Infinity is fine with maxRetryTime)
 * @param {number} [opts.baseDelayMs=300] - initial delay
 * @param {number} [opts.maxDelayMs=10000] - backoff ceiling
 * @param {number} [opts.factor=2] - backoff multiplier
 * @param {number|"full"} [opts.jitter=0.2] - fraction of extra random delay
 *   added on top (0 disables); "full" picks uniformly in [0, delay] — the
 *   AWS "full jitter" strategy, best when many clients retry at once
 * @param {number} [opts.maxRetryTime=Infinity] - total time budget in ms
 *   across all attempts and waits; once the next wait would blow it, stop
 *   and surface the last error/result
 * @param {number} [opts.totalDeadlineMs=Infinity] - hard deadline in ms from
 *   the start of the loop that covers EVERYTHING: in-flight attempts, backoff
 *   waits and Retry-After waits alike. When it expires, the in-flight `fn`
 *   is aborted via `opts.fnSignal` (if provided) and the loop settles with
 *   `DeadlineError` (or the caller signal's reason). Unlike `maxRetryTime`,
 *   which only checks before scheduling a wait, this is enforced *while*
 *   waiting and while an attempt is in flight, so no dispatch can start —
 *   and no attempt can outlive — the deadline. `fnSignal` must be the
 *   AbortController whose signal your `fn` observes; it is aborted (with the
 *   DeadlineError) when the deadline or the caller's `signal` fires, so the
 *   in-flight attempt is actually cancelled, not abandoned. Passing a bare
 *   AbortSignal is rejected — a signal cannot be aborted from the outside.
 * @param {(err: any, attempt: number) => boolean} [opts.shouldRetry] - for thrown errors
 * @param {number[]} [opts.retryStatusCodes=[]] - retry when the result's `.status` is in this list
 * @param {(result: any, attempt: number) => boolean} [opts.shouldRetryResult] - retry on any result predicate
 * @param {boolean} [opts.respectRetryAfter=true] - use Retry-After/X-RateLimit-Reset from `result.headers`
 * @param {number} [opts.maxRetryAfterMs=60000] - cap on a header-provided wait
 * @param {(info: {attempt: number, error: any, result: any, delayMs: number}) => number|false} [opts.calculateDelay]
 *   - override the wait; return a number of ms, or false to stop retrying
 * @param {(err: any, attempt: number, delayMs: number, ctx: {reason: "error"|"result", result?: any, status?: number}) => void} [opts.onRetry]
 *   - `err` is undefined when the retry was triggered by a result
 * @param {AbortSignal} [opts.signal] - cancels the whole retry loop,
 *   including any pending backoff wait, throwing RetryAbortedError (with the
 *   last failure as `cause`). Separate from a per-call signal you pass into
 *   `fn` yourself — this one governs whether *another attempt starts at all*.
 * @param {{ abort: (reason?: any) => void, signal: AbortSignal }} [opts.fnSignal] - the
 *   AbortController whose signal `fn` observes; aborted on the deadline
 *   (the per-attempt signal). When `totalDeadlineMs` expires, this signal is
 *   aborted so the in-flight attempt is actually cancelled, not abandoned.
 */
class DeadlineError extends Error {
  constructor(ms) {
    super(`Retry loop exceeded its ${ms}ms total deadline`);
    this.name = "DeadlineError";
    this.code = "EDEADLINE";
    this.deadlineMs = ms;
  }
}

async function withRetry(fn, opts = {}) {
  const {
    retries = 3,
    baseDelayMs = 300,
    maxDelayMs = 10000,
    factor = 2,
    jitter = 0.2,
    maxRetryTime = Infinity,
    totalDeadlineMs = Infinity,
    fnSignal,
    shouldRetry = defaultShouldRetry,
    retryStatusCodes = [],
    shouldRetryResult,
    respectRetryAfter = true,
    maxRetryAfterMs = 60000,
    calculateDelay,
    onRetry,
    signal,
  } = opts;

  const startedAt = Date.now();
  const deadlineAt = totalDeadlineMs === Infinity ? Infinity : startedAt + totalDeadlineMs;
  // The deadline shares plumbing with the caller signal: build an internal
  // controller and link the caller's signal into it, so every wait and gate
  // below reacts to whichever arrives first. Aborting that controller is what
  // stops dispatches and interrupts waits; when the caller also derives the
  // per-attempt signal from their own `signal` (the createFetch pattern), the
  // in-flight attempt is cancelled by the deadline through that link.
  let loopSignal = signal;
  let deadlineTimer = null;
  let callerAbortLink = null;
  if (deadlineAt !== Infinity) {
    const deadlineController = new AbortController();
    deadlineTimer = setTimeout(
      () => deadlineController.abort(new DeadlineError(totalDeadlineMs)),
      totalDeadlineMs
    );
    if (signal) {
      const linkCallerAbort = () => deadlineController.abort(signal.reason);
      if (signal.aborted) deadlineController.abort(signal.reason);
      else signal.addEventListener("abort", linkCallerAbort, { once: true });
      callerAbortLink = linkCallerAbort;
    }
    // Cancel the in-flight attempt itself: the caller gave us the controller
    // owning the signal their fn observes, so the deadline aborts it too.
    if (fnSignal !== undefined) {
      if (typeof fnSignal.abort !== "function") {
        throw new TypeError(
          "reqkit: fnSignal must be an AbortController whose signal your fn observes — withRetry aborts it on the deadline. A bare AbortSignal cannot be aborted from the outside."
        );
      }
      deadlineController.signal.addEventListener(
        "abort",
        () => {
          if (!fnSignal.signal.aborted) fnSignal.abort(deadlineController.signal.reason);
        },
        { once: true }
      );
    }
    loopSignal = deadlineController.signal;
  }

  function backoff(attempt) {
    const exponential = Math.min(baseDelayMs * factor ** attempt, maxDelayMs);
    if (jitter === "full") return Math.round(Math.random() * exponential);
    const extra = Math.random() * exponential * (Number(jitter) || 0);
    return Math.round(exponential + extra);
  }

  // Returns the wait in ms, or null if retrying should stop (custom
  // calculateDelay said so, or the time budget would be exceeded).
  function planWait(defaultMs, attempt, error, result) {
    let waitMs = defaultMs;
    if (calculateDelay) {
      const custom = calculateDelay({ attempt, error, result, delayMs: defaultMs });
      if (custom === false || custom === null || custom === undefined) return null;
      waitMs = Math.max(0, Number(custom) || 0);
    }
    if (Date.now() - startedAt + waitMs > maxRetryTime) return null;
    return waitMs;
  }

  function wantsResultRetry(result, attempt) {
    // The caller's predicate runs FIRST for failure results so it can veto
    // built-in status-list retries (or, as createFetch does for non-replayable
    // stream bodies, throw an explicit refusal). Successful responses are never
    // retried and never shown to the predicate.
    const statusOk =
      result && typeof result.status === "number" && result.status >= 200 && result.status < 300;
    if (shouldRetryResult && !statusOk) return Boolean(shouldRetryResult(result, attempt));
    if (statusOk) return false;
    if (
      retryStatusCodes.length > 0 &&
      result &&
      typeof result.status === "number" &&
      retryStatusCodes.includes(result.status)
    ) {
      return true;
    }
    return shouldRetryResult ? Boolean(shouldRetryResult(result, attempt)) : false;
  }

  let lastErr;
  try {
    for (let attempt = 0; ; attempt++) {
      if (loopSignal?.aborted) {
        throwReasonOr(loopSignal.reason, new RetryAbortedError(lastErr));
      }

      let result;
      // Per-attempt race listeners MUST be removed once the race settles —
      // loopSignal is often the caller's own long-lived signal (the signal-only
      // path), and listeners registered per attempt here leaked forever
      // (MaxListenersExceededWarning after ~11 calls with retries).
      let onAbortRace = null;
      let onDeadline = null;
      const abortRace =
        loopSignal && !loopSignal.aborted
          ? [
              new Promise((_, reject) => {
                onAbortRace = () => reject(loopSignal.reason);
                loopSignal.addEventListener("abort", onAbortRace, { once: true });
              }),
            ]
          : [];
      const deadlineRace =
        deadlineAt === Infinity
          ? []
          : [
              new Promise((_, reject) => {
                onDeadline = () => reject(loopSignal.reason);
                if (loopSignal.aborted) onDeadline();
                else loopSignal.addEventListener("abort", onDeadline, { once: true });
              }),
            ];
      try {
        result = deadlineAt === Infinity && abortRace.length === 0
          ? await fn(attempt)
          : await Promise.race([
              fn(attempt),
              ...abortRace,
              // The deadline bounds the CALLER's promise, not just dispatches:
              // if the attempt is still in flight (or the fn ignores signals),
              // the caller settles with DeadlineError at the deadline and the
              // abandoned attempt's eventual outcome is discarded. Cooperative
              // fn implementations (they observe the signal createFetch wires
              // in) are genuinely cancelled; uncooperative ones are abandoned.
              ...deadlineRace,
            ]);
      } catch (err) {

        // A deadline abort during an attempt is terminal — never retried.
        if (loopSignal?.aborted) {
          throwReasonOr(loopSignal.reason, new RetryAbortedError(err));
        }
        if (err instanceof StopRetry) throw err.original ?? err;
        lastErr = err;
        if (attempt >= retries || !shouldRetry(err, attempt)) throw err;

        const waitMs = planWait(backoff(attempt), attempt, err, undefined);
        if (waitMs === null) throw err;

        if (onRetry) onRetry(err, attempt, waitMs, { reason: "error" });
        await sleep(waitMs, loopSignal, err).catch((sleepErr) => {
          // A deadline abort landing during this wait surfaces as DeadlineError;
          // a caller abort stays RetryAbortedError (with the failure as cause).
          if (loopSignal?.aborted) throwReasonOr(loopSignal.reason, sleepErr);
          throw sleepErr;
        });
        continue;
      } finally {
        if (onAbortRace) loopSignal.removeEventListener("abort", onAbortRace);
        if (onDeadline) loopSignal.removeEventListener("abort", onDeadline);
      }

      if (attempt >= retries || !wantsResultRetry(result, attempt)) return result;

      let defaultMs = backoff(attempt);
      if (respectRetryAfter) {
        const headerMs = getWaitMsFromHeaders(result && result.headers);
        if (headerMs !== null) defaultMs = Math.min(headerMs, maxRetryAfterMs);
      }
      const waitMs = planWait(defaultMs, attempt, undefined, result);
      if (waitMs === null) return result;

      if (onRetry) {
        // Hand the hook a SNAPSHOT: the real response's body is cancelled below
        // (freeing the connection during backoff), but beforeRetry's
        // ctx.response must still be readable — a cancelled body reports
        // bodyUsed=true per the fetch spec. The clone is drained into a
        // capped buffer so the tee can't hold the connection open; huge error
        // bodies give up the tail (headers/status stay exact either way).
        // snapshotResponse falls back to the ORIGINAL response when the body
        // can't be cloned (locked/disturbed/mock) — in that case the body we
        // hand the hook is the only copy, so it must NOT be cancelled, or the
        // hook reads {done:true} with zero data (silent data loss).
        let snapshot = null;
        try {
          snapshot = await snapshotResponse(result);
          // Only a REAL Response whose clone() failed keeps its body: presets
          // like retryAfterAware pass plain {status, headers, body} objects
          // (no clone method) and their documented contract is that retried
          // bodies are cancelled — snapshotting is impossible for them, so the
          // original must still be discarded.
          const isRealResponse = Boolean(result) && typeof result.clone === "function" && typeof result.status === "number";
          const clonable = !(snapshot === result && isRealResponse);
          try {
            onRetry(undefined, attempt, waitMs, { reason: "result", result: snapshot, status: result && result.status });
          } finally {
            // The hook's own throw must not skip the discard (a held body is a
            // held connection) — but the fallback path keeps its body.
            if (clonable) await discardBody(result);
          }
          if (!clonable) { /* body intentionally left readable for the hook */ }
        } catch (hookErr) {
          // snapshotResponse itself never throws for Responses; surface hook throws.
          throw hookErr;
        }
      } else {
        await discardBody(result);
      }
      await sleep(waitMs, loopSignal).catch((sleepErr) => {
        if (loopSignal?.aborted) throwReasonOr(loopSignal.reason, sleepErr);
        throw sleepErr;
      });
    }
  } finally {
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    // Don't leak a listener on a long-lived caller signal (createFetch reuses
    // one signal across every request) — one withRetry call, one listener.
    if (callerAbortLink && signal) signal.removeEventListener("abort", callerAbortLink);
  }
}

// The loop's terminal error: the caller's abort reason surfaces as-is (Error
// or not — what they passed to abort() is what they get back), a deadline
// surfaces as DeadlineError, and only a bare abort() falls back to the
// retry-internal AbortError with the last failure attached.
function throwReasonOr(reason, fallback) {
  if (reason !== undefined && reason !== null) {
    if (reason instanceof Error) {
      if (reason.name !== "AbortError") throw reason; // DeadlineError and custom Errors surface as-is
    } else {
      throw reason;
    }
  }
  throw fallback;
}

module.exports = { withRetry, RetryAbortedError, StopRetry, DeadlineError };
