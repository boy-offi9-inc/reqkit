class CircuitOpenError extends Error {
  constructor(retryAfterMs) {
    super("Circuit is open — failing fast instead of calling a service that keeps failing");
    this.name = "CircuitOpenError";
    // Deliberately not an E-code: this is *not* a network error and must not be retried as one.
    this.code = "CIRCUIT_OPEN";
    this.retryAfterMs = retryAfterMs;
  }
}

function defaultIsFailure(valueOrError, isError) {
  if (isError) return !(valueOrError && valueOrError.name === "AbortError");
  return Boolean(valueOrError) && typeof valueOrError.status === "number" && valueOrError.status >= 500;
}

/**
 * Circuit breaker: after `failureThreshold` consecutive failures it "opens"
 * and fails fast with CircuitOpenError for `resetTimeoutMs`, so a dying
 * service isn't hammered (and your callers don't wait on it). Then it goes
 * "half-open" and lets `halfOpenMax` probe through: success closes the
 * circuit, failure re-opens it.
 *
 * By default a thrown error (except AbortError) or a result with status >= 500
 * counts as a failure; override with `isFailure(valueOrError, isError)`.
 *
 * @param {object} [opts]
 * @param {number} [opts.failureThreshold=5]
 * @param {number} [opts.resetTimeoutMs=30000]
 * @param {number} [opts.halfOpenMax=1]
 * @param {(valueOrError: any, isError: boolean) => boolean} [opts.isFailure]
 * @param {(state: string, prev: string) => void} [opts.onStateChange]
 */
function createCircuitBreaker(opts = {}) {
  const {
    failureThreshold = 5,
    resetTimeoutMs = 30000,
    halfOpenMax = 1,
    isFailure = defaultIsFailure,
    onStateChange,
  } = opts;
  if (!(Number.isInteger(halfOpenMax) && halfOpenMax >= 1)) {
    throw new TypeError("createCircuitBreaker: `halfOpenMax` must be an integer >= 1 — 0 would let the circuit open but never admit a probe, so it could never close");
  }

  let state = "closed";
  let failures = 0;
  let openedAt = 0;
  let probes = 0;
  // Generation counter: bumped every time the circuit opens. A success from a
  // request admitted in generation N must not influence generation N+1 —
  // otherwise a slow success arriving after a failed probe reopened the
  // breaker would clear the flag/failures of the NEW cooldown and a health
  // check would see "closed" while admission is still refused (the exact
  // stale-state bug the conformance matrix catches in three libraries).
  let generation = 0;

  function setState(next) {
    if (next === state) return;
    const prev = state;
    state = next;
    if (next === "open") generation++;
    if (onStateChange) onStateChange(next, prev);
  }

  function open() {
    // Resetting openedAt while ALREADY open restarts the cooldown for every
    // stale in-flight failure that arrives — a trickle of pre-open failures
    // would keep the circuit open forever. Only a fresh open (from closed or
    // half-open) starts a new cooldown.
    if (state !== "open") openedAt = Date.now();
    setState("open");
  }

  function current() {
    if (state === "open" && Date.now() - openedAt >= resetTimeoutMs) {
      probes = 0;
      setState("half-open");
    }
    return state;
  }

  function recordFailure(admittedGeneration) {
    // Stale failure: admitted before the most recent open, resolved after.
    // It belongs to a superseded generation — it must not re-open (or extend)
    // a circuit that has already moved on, exactly like the stale-success
    // guard in recordSuccess.
    if (admittedGeneration !== undefined && admittedGeneration !== generation) return;
    if (state === "half-open") {
      open();
      return;
    }
    failures++;
    if (failures >= failureThreshold) open();
  }

  function recordSuccess(generationAtAdmission) {
    // Stale success: admitted before the most recent open, resolved after.
    // It belongs to a superseded generation — reset nothing, close nothing.
    if (generationAtAdmission !== undefined && generationAtAdmission !== generation) return;
    failures = 0;
    if (state === "half-open") setState("closed");
  }

  async function run(fn) {
    const s = current();
    if (s === "open") {
      throw new CircuitOpenError(Math.max(0, resetTimeoutMs - (Date.now() - openedAt)));
    }
    // Snapshot the generation at admission; the request may still be in
    // flight when a failure elsewhere reopens the circuit.
    const admittedGeneration = generation;
    let probing = false;
    if (s === "half-open") {
      if (probes >= halfOpenMax) throw new CircuitOpenError(0);
      probes++;
      probing = true;
    }

    let result;
    try {
      result = await fn();
    } catch (err) {
      // A THROWING isFailure predicate must not leak the probe slot: the old
      // code skipped both recordFailure and the probe release, leaving probes
      // at halfOpenMax forever — every later call (healthy ones included)
      // threw CircuitOpenError(0), surviving cooldown after cooldown. An
      // unpredictable predicate fails closed: treat the outcome as a failure.
      let failed;
      try { failed = isFailure(err, true); } catch { failed = true; }
      if (failed) recordFailure(admittedGeneration);
      else if (probing) probes--; // e.g. an abort — free the probe slot
      throw err;
    }

    let resultFailed;
    try { resultFailed = isFailure(result, false); } catch { resultFailed = true; }
    if (resultFailed) recordFailure(admittedGeneration);
    else recordSuccess(admittedGeneration);
    return result;
  }

  return {
    run,
    get state() {
      return current();
    },
    get failures() {
      return failures;
    },
    /** Force the circuit closed and forget the failure count. */
    reset() {
      failures = 0;
      probes = 0;
      setState("closed");
    },
  };
}

module.exports = { createCircuitBreaker, CircuitOpenError };
