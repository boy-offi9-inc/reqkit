const { withRetry, RetryAbortedError, DeadlineError } = require("../resilience/retry");
const { withTimeout } = require("../resilience/timeout");
const { withDedupe } = require("../resilience/dedupe");
const { wrapUploadBody } = require("../streams/progress");
const { withHedge } = require("../resilience/hedge");
const { createLatencyTracker } = require("./latency");
const { buildQuery } = require("./buildQuery");
const { parseJsonSafe } = require("./parseJsonSafe");

// Wraps a Response so that reading its body emits download progress. The count
// is driven by the caller's own reads (TransformStream), so there is no
// background drain to leak; total comes from content-length when present.
function wrapDownloadProgress(response, onProgress) {
  // No pipeThrough+new Response here: undici's brand check rejects streams
  // re-wrapped that way. A hand-pumped ReadableStream is accepted, and the
  // count still only advances when the caller reads — nothing runs in the
  // background, so an abandoned response leaks nothing.
  try {
    const totalHeader = response.headers.get("content-length");
    // A compressed body's Content-Length counts BYTES ON THE WIRE while `loaded`
    // counts DECOMPRESSED bytes — percent would hit 100 early and loaded could
    // far exceed total. No total when an encoding is active (mirrors
    // downloadResumable/withProgress semantics).
    const encHeader = response.headers.get("content-encoding");
    const encoded = Boolean(encHeader) && encHeader.trim().toLowerCase() !== "identity";
    const total = encoded ? null : totalHeader === null ? null : Number(totalHeader);
    let loaded = 0;
    const report = () => {
      // total === 0 is a complete zero-byte body: 100%, not null.
      const percent = total === 0 ? 100 : total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null;
      try {
        onProgress({ loaded, total, percent });
      } catch { /* a progress handler must not kill the stream */ }
    };
    const source = response.body.getReader();
    // HWM 0: pull runs only when the consumer actually reads. The default
    // HWM 1 prefetches a chunk at construction, which would report progress
    // before the caller has consumed anything.
    const counted = new ReadableStream(
      {
        async pull(controller) {
          const { done, value } = await source.read();
          if (done) {
            controller.close();
            // A zero-byte body must still report completion — zero events is
            // indistinguishable from broken progress (same rule as withProgress
            // and downloadResumable).
            if (loaded === 0 && total === 0) report();
            return;
          }
          loaded += value.byteLength;
          report();
          controller.enqueue(value);
        },
        cancel(reason) {
          return source.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(counted, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch {
    return response; // exotic body — serve it uncounted rather than break the request
  }
}
const { normalizeError } = require("../errors/normalizeError");
const { HTTPError } = require("../errors/HTTPError");
const { createSsrfGuard } = require("../security/ssrfGuard");
const { createRateLimiter } = require("../resilience/rateLimiter");
const { createCircuitBreaker } = require("../resilience/circuitBreaker");
const { createMemoryCache } = require("./cache/memoryCache");
const { cacheKey, snapshotResponse, entryToResponse, storeIfNewer } = require("./cache/entry");
const { discardBody, getOrigin } = require("../internal/http");

const DEFAULT_RETRY_STATUS_CODES = [408, 425, 429, 500, 502, 503, 504];
// Safe to repeat without side effects. POST/PATCH are deliberately absent.
const DEFAULT_RETRY_METHODS = ["GET", "HEAD", "OPTIONS", "PUT", "DELETE"];
// Default headers that carry credentials. They're only sent to trusted origins.
const SENSITIVE_HEADERS = ["authorization", "proxy-authorization", "cookie", "x-api-key", "x-auth-token"];

function isAbsoluteUrl(url) {
  return /^[a-z][a-z0-9+.-]*:/i.test(url);
}

// Plain scans instead of /\/+$/ and /^\/+/: a regex that ends in a quantified
// class backtracks quadratically on a long run of slashes followed by something else.
function trimTrailingSlashes(str) {
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === 47) end--;
  return str.slice(0, end);
}

function trimLeadingSlashes(str) {
  let start = 0;
  while (start < str.length && str.charCodeAt(start) === 47) start++;
  return str.slice(start);
}

function joinUrl(baseUrl, url, query) {
  let full = String(url);
  if (baseUrl && !isAbsoluteUrl(full)) {
    full = `${trimTrailingSlashes(String(baseUrl))}/${trimLeadingSlashes(full)}`;
  }
  const qs = query ? buildQuery(query) : "";
  if (qs) full += (full.includes("?") ? "&" : "?") + qs;
  return full;
}

async function resolveHeaders(source) {
  const value = typeof source === "function" ? await source() : source;
  return new Headers(value || undefined);
}

function mergeHeaders(...headerSets) {
  const out = new Headers();
  for (const set of headerSets) {
    set.forEach((value, key) => out.set(key, value));
  }
  return out;
}

function isStreamBody(body) {
  return Boolean(body) && typeof body === "object" && typeof body.getReader === "function";
}

function originOf(url) {
  return getOrigin(url) || url;
}

// One in-flight token refresh per `auth` config object, so concurrent 401s —
// even across extend() children — trigger exactly one refresh.
const refreshStates = new WeakMap();
function refreshStateFor(auth) {
  let state = refreshStates.get(auth);
  if (!state) {
    state = { inflight: null, freshToken: undefined, freshFor: undefined };
    refreshStates.set(auth, state);
  }
  return state;
}

function mergeDefaults(base, extra) {
  const merged = { ...base, ...extra };

  if (base.headers || extra.headers) {
    merged.headers = async () => {
      const a = await resolveHeaders(base.headers);
      const b = await resolveHeaders(extra.headers);
      return mergeHeaders(a, b);
    };
  }
  if (base.retry !== false && extra.retry !== false && (base.retry || extra.retry)) {
    merged.retry = { ...base.retry, ...extra.retry };
  }
  return merged;
}

/**
 * Builds a fetch-like function from the other reqkit pieces — only if you
 * want that. It's still plain `fetch` underneath: you get a standard
 * `Response` back, and `fetch` itself stays swappable.
 *
 * What you get on top of fetch:
 *  - `baseUrl`, `query` (via buildQuery), `json` request bodies
 *  - default headers (an object, or a function for tokens that change)
 *  - per-attempt `timeout` (withTimeout) and external `signal`
 *  - retries (withRetry) on network errors/timeouts and retryable statuses,
 *    honoring Retry-After; only for idempotent methods unless you opt in
 *  - `rateLimit`: stay under a budget and obey X-RateLimit-* / Retry-After
 *    *before* the server has to say 429
 *  - `circuitBreaker`: fail fast against a service that keeps failing
 *  - `cache`: in-memory GET cache with TTL, stale-while-revalidate,
 *    stale-if-error and ETag / Last-Modified revalidation (304s)
 *  - `onEvent`: one callback for everything that happens (request, attempt,
 *    retry, response, error, cache, rate-limit waits, circuit changes, token
 *    refreshes) — plug it into your logger or metrics
 *  - `hedge`: if a request is slow, send a backup and take whichever answers
 *    first (idempotent requests only) — trims tail latency
 *  - concurrent GET de-duplication (withDedupe)
 *  - `auth`: attach a token, and on a 401 refresh it ONCE (shared by all
 *    concurrent requests) and replay the request
 *  - credential safety: default credentials (`auth`, and default headers like
 *    Authorization/Cookie/X-API-Key) are only sent to `baseUrl`'s origin and
 *    `trustedOrigins` — pass an absolute URL to another host and they stay home
 *  - `HTTPError` on non-2xx (turn off with `throwHttpErrors: false`)
 *  - `onRequest` / `onResponse` hooks
 *
 * @param {object} [defaults]
 * @param {string} [defaults.baseUrl]
 * @param {HeadersInit | (() => HeadersInit | Promise<HeadersInit>)} [defaults.headers]
 * @param {number | false} [defaults.timeout=30000] - per attempt, ms
 * @param {false | object} [defaults.retry] - false disables. Options:
 *   `retries`(2), `statusCodes`, `methods`, `baseDelayMs`, `maxDelayMs`,
 *   `factor`, `jitter`, `maxRetryTime`, `totalDeadlineMs`, `onRetry`, `calculateDelay`
 * @param {boolean | object} [defaults.rateLimit] - `true` just learns from
 *   response headers; `{ requests, perMs }` also enforces a budget; or pass a
 *   createRateLimiter() instance to share one budget
 * @param {boolean | object | Function} [defaults.circuitBreaker] - options for
 *   a per-origin breaker, a createCircuitBreaker() instance, or `(url) => breaker`
 * @param {boolean | object} [defaults.cache] - `{ ttl, staleWhileRevalidate, staleIfError,
 *   maxEntries, maxBodyBytes, store, onEvent }`; `true` = 60s TTL. `staleIfError` (ms) lets a
 *   cached copy be served for that long past its TTL when the network fails or the server answers 5xx.
 * @param {object} [defaults.auth] - `{ getToken, refresh, header?, scheme?, shouldRefresh? }`.
 *   `getToken()` supplies the current token (sync or async); on a 401 (or
 *   whatever `shouldRefresh(response)` says) `refresh({ token, response })` is
 *   called once for all concurrent callers and the request is replayed with the
 *   new token. `header` defaults to "authorization", `scheme` to "Bearer" ("" for none).
 * @param {string[]} [defaults.trustedOrigins] - extra origins ("https://cdn.example.com") that may
 *   receive the default credentials, besides `baseUrl`'s. With neither `baseUrl` nor
 *   `trustedOrigins` set there is nothing to compare against and credentials go everywhere.
 * @param {boolean | object} [defaults.hedge] - `{ delayMs, maxHedges, methods }` (or `true`). If an attempt
 *   hasn't answered after `delayMs`, a backup request is sent and the first good answer wins. `delayMs`
 *   is a number, or "auto" (default) to hedge at your own recent p95 latency per origin (tuned with
 *   `percentile` = 0.95, `minDelayMs` = 20, `fallbackDelayMs` = 300 until 10 samples exist). Applies to
 *   idempotent methods (or requests with an `Idempotency-Key`) only. Disables `dedupe` for hedged requests.
 * @param {boolean} [defaults.dedupe=false] - merge identical concurrent GET/HEAD calls
 * @param {boolean} [defaults.throwHttpErrors=true]
 * @param {typeof fetch} [defaults.fetch=globalThis.fetch]
 * @param {(ctx: {url: string, init: object}) => void | Promise<void>} [defaults.onRequest] -
 *   runs once per call; may mutate ctx.url / ctx.init (e.g. add a header)
 * @param {(ctx: {url: string, init: object, response: Response}) => void | Response | Promise<void | Response>}
 *   [defaults.onResponse] — returning a Response replaces the network one and
 *   short-circuits the default `throwHttpErrors` behavior.
 * @param {(event: object) => void | Promise<void>} [defaults.onEvent] - receives `{ type, ... }` events:
 *   "request", "attempt", "retry", "response", "error", "cache", "ratelimit", "circuit", "auth".
 *   Errors thrown by the handler are swallowed — logging must never break a request.
 * @param {(ctx: {url: string, init: object, method: string, attempt: number, error?: any, response?: Response, reason: "error"|"status"|"auth-refresh", delayMs?: number}) => void | Promise<void>} [defaults.beforeRetry]
 *   runs before each REtried attempt (not the first). May mutate `ctx`-shaped
 *   state via `init` (e.g. refresh a header). A throw here aborts the retry
 *   loop and surfaces to the caller.
 * @param {(progress: { loaded: number, total: number | null, percent: number | null }) => void} [defaults.onUploadProgress]
 *   reports request-body bytes as fetch reads them out. `total`/`percent` are
 *   null when the body size isn't known up front (ReadableStream). FormData
 *   bodies throw a TypeError — their byte length can't be counted without
 *   serializing them. The body travels as a stream (`duplex: "half"`); the
 *   content-length header is preserved when the total is known.
 * @param {(progress: { loaded: number, total: number | null, percent: number | null }) => void} [defaults.onDownloadProgress]
 *   reports response-body bytes as the CALLER reads the body — an unconsumed
 *   response reports nothing. `total`/`percent` are null without a
 *   content-length header.
 * @param {(ctx: {url: string, init: object, method: string, error: any}) => void | Promise<void>} [defaults.onError]
 *   runs once per call that ends in a throw (HTTPError, network, timeout,
 *   abort). Return value is ignored; a throw from the hook is swallowed so it
 *   can never mask the real error.
 */
function createFetch(defaults = {}) {
  const {
    baseUrl,
    headers: defaultHeaders,
    timeout: defaultTimeout = 30000,
    retry: defaultRetry = {},
    rateLimit,
    circuitBreaker,
    cache,
    auth,
    trustedOrigins,
    hedge,
    dedupe = false,
    throwHttpErrors: defaultThrow = true,
    fetch: customFetch,
    ssrfGuard,
    onRequest,
    onResponse,
    beforeRetry,
    onUploadProgress,
    onDownloadProgress,
    onError,
    parseJson: defaultParseJson,
    onEvent,
  } = defaults;

    let guardedFetchImpl = null;
  if (ssrfGuard) {
    const { createSsrfGuard } = require("../security/ssrfGuard");
    guardedFetchImpl = createSsrfGuard(typeof ssrfGuard === "object" ? ssrfGuard : {}).guardedFetch(customFetch || globalThis.fetch);
  }
  const doFetch = (...args) => (guardedFetchImpl || customFetch || globalThis.fetch)(...args);

  // A throwing (or rejecting) handler must never break a request.
  const emitEvent = (event) => {
    if (!onEvent) return;
    try {
      const result = onEvent(event);
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // ignore
    }
  };

  // Origins allowed to receive default credentials. Empty = no baseUrl to compare against = unrestricted.
  const trusted = new Set();
  for (const o of [baseUrl, ...(trustedOrigins || [])]) {
    const origin = o && getOrigin(o);
    if (origin) trusted.add(origin);
  }
  const isTrustedTarget = (url) => {
    if (trusted.size === 0 || !isAbsoluteUrl(url)) return true; // relative URLs resolve against our own base
    const origin = getOrigin(url);
    return origin !== null && trusted.has(origin);
  };

  // --- stateful pieces, built once so `extend()` children share them -------
  const limiter = !rateLimit
    ? null
    : typeof rateLimit.acquire === "function"
      ? rateLimit
      : createRateLimiter(rateLimit === true ? {} : rateLimit);

  const breakerRegistry = new Map();
  const breakerFor = !circuitBreaker
    ? null
    : typeof circuitBreaker === "function"
      ? circuitBreaker
      : typeof circuitBreaker.run === "function"
        ? () => circuitBreaker
        : (url) => {
            const origin = originOf(url);
            if (!breakerRegistry.has(origin)) {
              const options = circuitBreaker === true ? {} : { ...circuitBreaker };
              const userOnStateChange = options.onStateChange;
              options.onStateChange = (state, previous) => {
                if (userOnStateChange) userOnStateChange(state, previous);
                emitEvent({ type: "circuit", origin, state, previous });
              };
              breakerRegistry.set(origin, createCircuitBreaker(options));
            }
            return breakerRegistry.get(origin);
          };

  const cacheCfg = !cache
    ? null
    : {
        ttl: 60000,
        staleWhileRevalidate: 0,
        staleIfError: 0,
        maxEntries: 100,
        maxBodyBytes: undefined,
        ...(cache === true ? {} : cache),
      };
  if (cacheCfg && !cacheCfg.store) cacheCfg.store = createMemoryCache({ maxEntries: cacheCfg.maxEntries });
  // In-flight bookkeeping lives on the (shared) cache config so `extend()`
  // children see the parent's pending writes and revalidations.
  if (cacheCfg) {
    cacheCfg.pending = cacheCfg.pending || new Map();
    cacheCfg.revalidating = cacheCfg.revalidating || new Set();
  }
  const pendingStores = cacheCfg ? cacheCfg.pending : null;
  const revalidating = cacheCfg ? cacheCfg.revalidating : null;
  const emit = (type, url) => {
    if (cacheCfg && cacheCfg.onEvent) cacheCfg.onEvent({ type, url });
    emitEvent({ type: "cache", url, method: "GET", event: type });
  };

  const hedgeDefaults = !hedge
    ? null
    : { delayMs: "auto", maxHedges: 1, ...(hedge === true ? {} : hedge) };
  if (hedgeDefaults && !hedgeDefaults.tracker) hedgeDefaults.tracker = createLatencyTracker();
  const fallbackTracker = hedgeDefaults ? null : createLatencyTracker(); // for per-request `hedge` on an instance with no defaults

  // Shared in-flight GETs. Every caller gets its own clone of the response so
  // body reads don't fight each other.
  const sharedFetch = withDedupe((key, url, init) => doFetch(url, init), { keyFn: (key) => key });

  function scheduleStore(key, response, url) {
    const p = snapshotResponse(response, cacheCfg.maxBodyBytes)
      .then(async (entry) => {
        if (entry) {
          await cacheCfg.store.set(key, entry);
          emit("store", url);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (pendingStores.get(key) === p) pendingStores.delete(key);
      });
    pendingStores.set(key, p);
  }

  // Returns a token newer than `usedToken`, refreshing at most once no matter
  // how many requests were rejected at the same time. If someone else already
  // refreshed (the current token isn't the one we used), just use that.
  async function obtainFreshToken(authCfg, tokenUsed, response, info) {
    const state = refreshStateFor(authCfg);
    const current = await authCfg.getToken();
    if (current && current !== tokenUsed) {
      // The token source moved on its own — any memoized refresh result is
      // stale relative to what getToken now returns.
      state.freshToken = undefined;
      emitEvent({ type: "auth", ...info, outcome: "reused" });
      return current;
    }
    // A concurrent 401 whose getToken resolved SLOWLY (after this refresh
    // already settled) must not start a second refresh: the token we just
    // obtained is the replacement for exactly this stale token.
    // The memo is keyed to the token it replaces: concurrent 401s for the SAME
    // stale token share one refresh, but a later 401 that used the REFRESHED
    // token must refresh again — an unkeyed memo pinned the first fresh token
    // forever, so refresh() never ran twice and auth failed permanently after
    // the first rotation.
    if (state.freshToken !== undefined && state.freshFor === tokenUsed) {
      emitEvent({ type: "auth", ...info, outcome: "reused" });
      return state.freshToken;
    }
    if (!state.inflight) {
      state.inflight = (async () => {
        try {
          const out = await authCfg.refresh({ token: tokenUsed, response });
          const fresh = typeof out === "string" && out ? out : await authCfg.getToken();
          state.freshToken = fresh;
          state.freshFor = tokenUsed;
          return fresh;
        } finally {
          state.inflight = null;
        }
      })();
    }
    try {
      const token = await state.inflight;
      emitEvent({ type: "auth", ...info, outcome: "refreshed" });
      return token;
    } catch (error) {
      emitEvent({ type: "auth", ...info, outcome: "failed", error });
      throw error;
    }
  }

  // May a cached copy be served because the origin is failing?
  const withinStaleIfError = (entry) =>
    cacheCfg && cacheCfg.staleIfError > 0 && Date.now() - entry.storedAt < cacheCfg.ttl + cacheCfg.staleIfError;

  async function execute(input, init, state) {
    // Accept a Request object as input (fetch semantics): its url, method,
    // headers and body become the defaults; explicit init options win.
    if (input && typeof input === "object" && typeof input.url === "string" && typeof input.method === "string" && typeof input.clone === "function") {
      const req = input;
      init = { method: req.method, headers: req.headers, body: req.body ?? undefined, duplex: "half", ...(init || {}) };
      input = req.url;
    }
    const {
      query,
      json,
      parseJson,
      timeout = defaultTimeout,
      retry: retryOpt,
      throwHttpErrors = defaultThrow,
      signal,
      headers: initHeaders,
      cache: cacheMode,
      hedge: hedgeOpt,
      ...fetchInit
    } = init;

    const method = String(fetchInit.method || "GET").toUpperCase();
    const url = joinUrl(baseUrl, input, query);
    state.init = fetchInit; // onError's ctx.init is defined even if we fail before ctx exists
    state.url = url;
    state.method = method;
    const credentialsAllowed = isTrustedTarget(url);

    const defaultHeaderSet = await resolveHeaders(defaultHeaders);
    if (!credentialsAllowed) {
      // An absolute URL to some other host: don't hand it our default credentials.
      for (const name of [...SENSITIVE_HEADERS, ...(auth && auth.header ? [String(auth.header).toLowerCase()] : [])]) {
        defaultHeaderSet.delete(name);
      }
    }
    // Headers the caller passes for *this* call are deliberate, so they always go through.
    const headers = mergeHeaders(defaultHeaderSet, new Headers(initHeaders || undefined));

    let body = fetchInit.body;
    if (json !== undefined) {
      body = JSON.stringify(json);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }

    const ctx = { url, init: { ...fetchInit, method, headers, body } };
    if (onRequest) await onRequest(ctx);
    const finalHeaders = ctx.init.headers instanceof Headers ? ctx.init.headers : new Headers(ctx.init.headers);
    const finalMethod = String(ctx.init.method || method).toUpperCase();
    state.url = ctx.url;
    state.method = finalMethod;
    state.init = ctx.init;
    emitEvent({ type: "request", url: ctx.url, method: finalMethod });

    // --- auth: attach the current token (unless the caller set the header) ----
    const authHeader = auth ? String(auth.header || "authorization").toLowerCase() : null;
    const formatToken = (token) => (auth.scheme === "" ? String(token) : `${auth.scheme === undefined ? "Bearer" : auth.scheme} ${token}`);
    let usedToken = null;
    if (auth && credentialsAllowed && !finalHeaders.has(authHeader)) {
      usedToken = (await auth.getToken()) || null;
      if (usedToken) finalHeaders.set(authHeader, formatToken(usedToken));
    }

    // --- retry policy ------------------------------------------------------
    const retryCfg = retryOpt === false || defaultRetry === false ? false : { ...defaultRetry, ...retryOpt };
    const methods = (retryCfg && retryCfg.methods) || DEFAULT_RETRY_METHODS;
    const hasIdempotencyKey = finalHeaders.has("idempotency-key");
    const retryableMethod =
      (methods.map((m) => m.toUpperCase()).includes(finalMethod) || hasIdempotencyKey);
    // A consumed stream can't be replayed. The first attempt always goes out;
    // if a retry would then need the consumed body, refuse EXPLICITLY instead
    // of silently downgrading to no-retry — silent skipping hides the loss of
    // the retry guarantee the caller opted into.
    const streamBodyNeedsReplay = retryCfg !== false && retryableMethod && isStreamBody(ctx.init.body);
    const canRetry = retryCfg !== false && retryableMethod && !isStreamBody(ctx.init.body);
const { statusCodes, methods: _methods, retries = 2, shouldRetry: customShouldRetry, shouldRetryResult: customShouldRetryResult, ...retryRest } = retryCfg || {};

    // When a total retry deadline is configured, compose it into the caller's
    // signal: the deadline must genuinely CANCEL the in-flight attempt (the
    // attempt observes `signal`), not just stop dispatches. An uncooperative
    // transport left running past the deadline is a request nobody waits for.
    let networkSignal = signal;
    let retryDeadlineTimer = null;
    if (retryRest.totalDeadlineMs !== undefined && Number.isFinite(retryRest.totalDeadlineMs)) {
      const deadlineController = new AbortController();
      retryDeadlineTimer = setTimeout(
        () => deadlineController.abort(new DeadlineError(retryRest.totalDeadlineMs)),
        retryRest.totalDeadlineMs
      );
      if (signal) {
        if (signal.aborted) deadlineController.abort(signal.reason);
        else signal.addEventListener("abort", () => deadlineController.abort(signal.reason), { once: true });
      }
      networkSignal = deadlineController.signal;
    }

    // --- hedging policy ----------------------------------------------------
    const hedgeCfg =
      hedgeOpt === false || (!hedgeDefaults && !hedgeOpt)
        ? null
        : { delayMs: "auto", maxHedges: 1, ...(hedgeDefaults || {}), ...(hedgeOpt && hedgeOpt !== true ? hedgeOpt : {}) };
    const hedgeMethods = ((hedgeCfg && hedgeCfg.methods) || DEFAULT_RETRY_METHODS).map((m) => m.toUpperCase());
    const canHedge =
      hedgeCfg !== null &&
      hedgeCfg.maxHedges >= 1 &&
      !isStreamBody(ctx.init.body) &&
      (hedgeMethods.includes(finalMethod) || hasIdempotencyKey);
    const tracker = canHedge ? (hedgeDefaults ? hedgeDefaults.tracker : fallbackTracker) : null;
    const trackerKey = originOf(ctx.url);
    const hedgeDelay = () => {
      if (typeof hedgeCfg.delayMs === "number") return hedgeCfg.delayMs;
      const { percentile = 0.95, minDelayMs = 20, fallbackDelayMs = 300, minSamples = 10 } = hedgeCfg;
      if (tracker.count(trackerKey) < minSamples) return fallbackDelayMs;
      return Math.max(minDelayMs, tracker.percentile(trackerKey, percentile));
    };

    // One trip to the network: rate limit → circuit breaker → per-attempt
    // timeout → fetch, retried per the policy above. `netHeaders` and
    // `netSignal` are parameters so background revalidation can reuse this.
    // `retryInfo` carries what went wrong last attempt into beforeRetry.
    let retryInfo = null;
    function network(netHeaders, netSignal) {
      const attemptOnce = async () => {
        if (state.attempts > 0 && streamBodyNeedsReplay) {
          const refusal = new TypeError(
            "reqkit: this request needs a retry, but its body is a one-shot stream that was consumed by the first attempt and cannot be replayed. Buffer the body, pass an Idempotency-Key with retry disabled, or set retry: false."
          );
          refusal.name = "BodyReplayError"; // never classified as a network error -> never retried
          throw refusal;
        }
        state.attempts++;
        if (state.attempts > 1 && beforeRetry) {
          // Runs after the backoff wait, immediately before the replayed attempt —
          // mutations to init (e.g. a refreshed header) take effect this attempt.
          await beforeRetry({
            url: ctx.url,
            init: ctx.init,
            method: finalMethod,
            attempt: state.attempts,
            ...(retryInfo || {}),
          });
          // The mutation contract: beforeRetry may mutate ctx.init.headers.
          // When onRequest REPLACED the headers object, finalHeaders is a copy
          // and the mutation used to be a silent no-op — sync the (set-based)
          // state of ctx.init.headers over so the contract holds in both cases.
          if (ctx.init.headers !== finalHeaders) {
            const mutated = ctx.init.headers instanceof Headers ? ctx.init.headers : new Headers(ctx.init.headers);
            for (const [k, v] of mutated) {
              try { finalHeaders.set(k, v); } catch { /* immutable header — skip */ }
            }
          }
        }
        emitEvent({ type: "attempt", url: ctx.url, method: finalMethod, attempt: state.attempts });
        // A single request: rate limit → per-attempt timeout → fetch. `sig` is what cancels it —
        // the caller's signal normally, or the hedge's own signal when it can lose a race.
        const runOnce = async (sig) => {
          if (limiter) {
            const waitStart = Date.now();
            await limiter.acquire({ signal: sig });
            const waitedMs = Date.now() - waitStart;
            // Only report waits that mean something; scheduling jitter on an immediate acquire is not a wait.
            if (waitedMs >= 5) emitEvent({ type: "ratelimit", url: ctx.url, method: finalMethod, waitedMs });
          }
          const startedOne = Date.now();
          const res = await withTimeout(
            async (attemptSignal) => {
              // Body-phase abort forwarding: withTimeout removes its external
              // abort listener once fetch RESOLVES (headers in), so a caller
              // abort AFTER the headers used to leave the body streaming to
              // completion. Composing the caller's signal into the fetch
              // signal lets undici forward aborts into the body natively —
              // including mid-body — and Node removes those listeners when the
              // body completes (verified: 0 leaked after 100 requests).
              // Node <18.17/<20.3 has no AbortSignal.any: headers-phase-only
              // forwarding stays (documented deviation).
              let fetchSignal = attemptSignal;
              if (sig && typeof AbortSignal.any === "function" && sig !== attemptSignal) {
                fetchSignal = AbortSignal.any([attemptSignal, sig]);
              }
              let attemptInit = { ...ctx.init, method: finalMethod, headers: netHeaders, signal: fetchSignal };
              if (onUploadProgress && ctx.init.body != null) {
                // A fresh counting stream per attempt: string/buffer/Blob bodies
                // stay replayable, so retries keep working with upload progress.
                const { body: wrapped, total, contentType } = await wrapUploadBody(ctx.init.body, onUploadProgress);
                attemptInit = { ...attemptInit, body: wrapped, duplex: "half" };
                // A stream body disables fetch's auto content-type — restore what
                // fetch would have set (URLSearchParams, string, Blob.type).
                if (contentType && !netHeaders.has("content-type")) {
                  try { netHeaders.set("content-type", contentType); } catch { /* immutable — skip */ }
                }
                // The total is known up front — keep the header the stream would otherwise cost us.
                if (total !== null && !netHeaders.has("content-length")) {
                  try { netHeaders.set("content-length", String(total)); } catch { /* immutable — skip */ }
                }
              }
              const useDedupe = dedupe && !sig && !ctx.init.body && (finalMethod === "GET" || finalMethod === "HEAD");
              if (!useDedupe) return doFetch(ctx.url, attemptInit);
              // No per-attempt signal on a shared request: aborting one caller
              // must never cancel everyone else's. It still gets its own
              // timeout so a hung server can't leak the request.
              const sharedInit = {
                ...attemptInit,
                signal: timeout === false ? undefined : AbortSignal.timeout(timeout),
              };
              const key = `${finalMethod} ${ctx.url} ${JSON.stringify([...netHeaders.entries()].sort())} t=${timeout === false ? "off" : timeout}`;
              return sharedFetch(key, ctx.url, sharedInit).then((res) => res.clone());
            },
            timeout === false ? Infinity : timeout,
            { signal: sig }
          );
          if (limiter) limiter.update(res);
          if (tracker && res.status < 500) tracker.record(trackerKey, Date.now() - startedOne);
          return res;
        };
        const attempt = canHedge
          ? () =>
              withHedge((hedgeSignal) => runOnce(hedgeSignal), {
                delayMs: hedgeDelay,
                maxHedges: hedgeCfg.maxHedges,
                signal: netSignal,
                onHedge: ({ index, afterMs }) => {
                  state.hedges++;
                  emitEvent({ type: "hedge", url: ctx.url, method: finalMethod, index, afterMs });
                },
                onWinner: (index) => {
                  state.hedgeWon = index > 0;
                },
              })
          : () => runOnce(netSignal);
        const breaker = breakerFor && breakerFor(ctx.url);
        return breaker ? breaker.run(attempt) : attempt();
      };

      return (canRetry || streamBodyNeedsReplay)
        ? withRetry(attemptOnce, {
            ...retryRest,
            retries,
            retryStatusCodes: statusCodes || DEFAULT_RETRY_STATUS_CODES,
            onRetry: (err, attempt, delayMs, rctx) => {
              retryInfo = {
                error: err ?? undefined,
                response: rctx && rctx.reason === "result" ? rctx.result : undefined,
                reason: rctx.reason === "result" ? "status" : "error",
                delayMs,
              };
              if (retryRest.onRetry) retryRest.onRetry(err, attempt, delayMs, rctx);
              emitEvent({
                type: "retry",
                url: ctx.url,
                method: finalMethod,
                attempt: attempt + 1,
                delayMs,
                reason: rctx.reason === "result" ? "status" : "error",
                status: rctx.status,
                error: err,
              });
            },
            shouldRetry:
              customShouldRetry ||
              ((err) => {
                const n = normalizeError(err);
                return n.isNetworkError || n.isTimeout;
              }),
            // A retryable RESULT (e.g. 503) on a request whose body is a one-shot
            // stream: refuse explicitly rather than silently returning the failure
            // without retrying — the caller opted into retries, silence hides it.
            shouldRetryResult: (result) => {
              const status = result && (result.status ?? null);
              const codes = statusCodes || DEFAULT_RETRY_STATUS_CODES;
              if (status != null && codes.includes(status) && streamBodyNeedsReplay) {
                const refusal = new TypeError(
                  "reqkit: this request needs a retry, but its body is a one-shot stream that was consumed by the first attempt and cannot be replayed. Buffer the body, pass an Idempotency-Key with retry disabled, or set retry: false."
                );
                refusal.name = "BodyReplayError"; // never classified as a network error -> never retried
                throw refusal;
              }
              // A caller-supplied predicate keeps its say: it runs after the
              // refusal check and can veto or extend the built-in status list.
              if (customShouldRetryResult) return Boolean(customShouldRetryResult(result));
              return status != null && codes.includes(status);
            },
            signal: netSignal,
          })
        : attemptOnce();
    }

    function conditionalHeaders(entry) {
      const h = new Headers(finalHeaders);
      if (entry) {
        if (entry.etag && !h.has("if-none-match")) h.set("if-none-match", entry.etag);
        if (entry.lastModified && !h.has("if-modified-since")) h.set("if-modified-since", entry.lastModified);
      }
      return h;
    }

    // --- cache lookup --------------------------------------------------------
    const useCache =
      Boolean(cacheCfg) &&
      finalMethod === "GET" &&
      !ctx.init.body &&
      cacheMode !== false &&
      cacheMode !== "no-store";
    let key = useCache ? cacheKey(finalMethod, ctx.url, finalHeaders) : null;
    let entry = null;

    const finish = async (response) => {
      state.responded = true;
      emitEvent({
        type: "response",
        url: ctx.url,
        method: finalMethod,
        status: response.status,
        ok: response.ok,
        durationMs: Date.now() - state.startedAt,
        attempts: state.attempts,
        cache: state.cache,
        hedges: state.hedges,
        hedgeWon: state.hedgeWon,
      });
      if (onResponse) {
        const replaced = await onResponse({ url: ctx.url, init: ctx.init, response });
        // A hook may answer with its own Response (e.g. a fabricated 200 for a
        // known-stale status) — that short-circuits the default error throwing.
        if (replaced instanceof Response) return replaced;
      }
      if (throwHttpErrors && !response.ok) {
        throw new HTTPError(response, { method: finalMethod, url: ctx.url });
      }
      // ky-parity download progress: only wrap a response we hand to the
      // caller. Progress fires as the CALLER reads the body (a TransformStream
      // counts chunks passing through) — an unconsumed response reports
      // nothing instead of leaking a buffered tee.
      if (onDownloadProgress && response.body && !response.bodyUsed) {
        response = wrapDownloadProgress(response, onDownloadProgress);
      }
      return response;
    };

    // Per-call cache:"no-cache" (ky parity): the cached entry may be USED but
    // only after a conditional revalidation — a fresh hit or a blind stale
    // serve is wrong. Previously only false/"no-store"/"reload" were
    // recognized and "no-cache" silently served fresh from cache.
    const perCallNoCache = cacheMode === "no-cache";
    if (useCache && cacheMode !== "reload") {
      if (pendingStores.has(key)) await pendingStores.get(key);
      entry = (await cacheCfg.store.get(key)) || null;
      if (entry) {
        const age = Date.now() - entry.storedAt;
        // no-cache / max-age=0+must-revalidate: never served fresh — revalidated
        // conditionally on every use (fall through to the network call below).
        if (age < cacheCfg.ttl && !entry.mustRevalidate && !perCallNoCache) {
          emit("hit", ctx.url);
          state.cache = "hit";
          return finish(entryToResponse(entry));
        }
        if (!entry.mustRevalidate && !perCallNoCache && age < cacheCfg.ttl + cacheCfg.staleWhileRevalidate) {
          emit("stale", ctx.url);
          state.cache = "stale";
          if (!revalidating.has(key)) {
            revalidating.add(key);
            const staleEntry = entry;
            (async () => {
              try {
                const res = await network(conditionalHeaders(staleEntry), undefined);
                if (res.status === 304) {
                  const vintageAt = staleEntry.storedAt;
                  staleEntry.storedAt = Date.now();
                  // A concurrent request may have stored a fresher body while
                  // this revalidation ran — a late 304 must not resurrect the
                  // stale copy over it.
                  await storeIfNewer(cacheCfg.store, key, staleEntry, vintageAt);
                  emit("revalidated", ctx.url);
                  await discardBody(res);
                } else if (res.status === 200) {
                  scheduleStore(key, res, ctx.url);
                  await pendingStores.get(key);
                } else {
                  await discardBody(res);
                }
              } catch {
                // keep serving the stale copy; try again next time
              } finally {
                revalidating.delete(key);
              }
            })();
          }
          return finish(entryToResponse(entry));
        }
      }
    }

    // --- network -------------------------------------------------------------
    let response;
    try {
      response = await network(useCache ? conditionalHeaders(entry) : finalHeaders, networkSignal);
    } catch (err) {
      // Present a user abort as the plain AbortError they caused, not as retry internals.
      if (err instanceof RetryAbortedError && signal && signal.aborted) throw signal.reason ?? err;
      // Surface the retry deadline as its own error, not retry internals.
      if (err instanceof DeadlineError || (err && err.name === "DeadlineError")) throw err;
      // The network failed but we still hold a usable copy: serve it (never for a deliberate abort).
      if (entry && !entry.mustRevalidate && withinStaleIfError(entry) && !(signal && signal.aborted) && !(err && err.name === "AbortError")) {
        emit("stale-if-error", ctx.url);
        state.cache = "stale-if-error";
        return finish(entryToResponse(entry));
      }
      throw err;
    }

    // --- auth: a rejected token is refreshed once, then the request replays ----
    const needsRefresh = auth && (auth.shouldRefresh ? auth.shouldRefresh(response) : response.status === 401);
    if (usedToken && needsRefresh && !isStreamBody(ctx.init.body)) {
      const fresh = await obtainFreshToken(auth, usedToken, response, { url: ctx.url, method: finalMethod });
      if (fresh) {
        await discardBody(response);
        finalHeaders.set(authHeader, formatToken(fresh));
        entry = null; // belongs to the old token's cache key
        if (useCache) key = cacheKey(finalMethod, ctx.url, finalHeaders);
        // The replay is not a retry of a failure: give beforeRetry an honest
        // context instead of leaving reason/error/delayMs undefined.
        retryInfo = { reason: "auth-refresh", response };
        try {
          response = await network(finalHeaders, networkSignal);
        } catch (err) {
          if (err instanceof RetryAbortedError && signal && signal.aborted) throw signal.reason ?? err;
          throw err;
        }
      }
    }

    // The server answered, but with an error, and we still hold a usable copy.
    if (useCache && entry && !entry.mustRevalidate && !perCallNoCache && response.status >= 500 && withinStaleIfError(entry)) {
      await discardBody(response);
      emit("stale-if-error", ctx.url);
      state.cache = "stale-if-error";
      return finish(entryToResponse(entry));
    }

    if (useCache) {
      if (response.status === 304 && entry) {
        const vintageAt = entry.storedAt;
        entry.storedAt = Date.now();
        // A store hiccup must not fail a request whose fresh-enough body
        // is in hand — every other cache write swallows store errors too.
        // storeIfNewer also refuses to clobber a concurrently-stored fresher
        // body with this revalidated snapshot.
        try {
          await storeIfNewer(cacheCfg.store, key, entry, vintageAt);
        } catch { /* keep serving the entry we have */ }
        emit("revalidated", ctx.url);
        state.cache = "revalidated";
        await discardBody(response);
        response = entryToResponse(entry);
      } else {
        emit("miss", ctx.url);
        state.cache = "miss";
        if (response.status === 200) scheduleStore(key, response, ctx.url);
      }
    }

    if (retryDeadlineTimer !== null) clearTimeout(retryDeadlineTimer);
    return finish(response);
  }

  async function request(input, init = {}) {
    const state = { startedAt: Date.now(), attempts: 0, hedges: 0, hedgeWon: false, responded: false, cache: undefined, url: undefined, method: undefined };
    try {
      return await execute(input, init, state);
    } catch (error) {
      // A non-2xx HTTPError was already reported as a "response" event.
      if (!state.responded) {
        emitEvent({
          type: "error",
          url: state.url,
          method: state.method,
          error,
          durationMs: Date.now() - state.startedAt,
          attempts: state.attempts,
          hedges: state.hedges,
        });
      }
      // ky-parity onError: telemetry for the caller-supplied failure. The hook
      // MUST NOT mask the real error — its own throws are swallowed.
      if (onError) {
        try {
          await onError({ url: state.url, init: state.init, method: state.method, error });
        } catch { /* never surface hook failures over the real one */ }
      }
      throw error;
    }
  }

  /** The `baseUrl` this instance was created with (paginateLinks uses it to stay on-origin). */
  request.baseUrl = baseUrl;

  /** Like `request`, but resolves to the parsed JSON body (null for an empty body). */
  request.json = async (input, init) => {
    const response = await request(input, init);
    // ky-parity parseJson: per-call override, else the instance default.
    const parse = (init && init.parseJson) || defaultParseJson;
    const { data, error } = await parseJsonSafe(response, parse);
    if (error) throw error;
    return data;
  };

  /** Verb shorthands: `request.get(url, init)`, `request.post(url, init)`, … */
  for (const verb of ["get", "post", "put", "patch", "delete", "head", "options"]) {
    request[verb] = (input, init = {}) => request(input, { ...init, method: verb.toUpperCase() });
  }

  /** A new fetch with these defaults merged over the current ones (headers and retry are merged, the rest replaced). */
  request.extend = (overrides = {}) =>
    createFetch(
      mergeDefaults(
        {
          ...defaults,
          // children share the parent's budget, breakers and cache unless they bring their own
          rateLimit: limiter || undefined,
          circuitBreaker: breakerFor || undefined,
          cache: cacheCfg || undefined,
          hedge: hedgeDefaults || undefined,
        },
        overrides
      )
    );

  return request;
}

module.exports = { createFetch, HTTPError };
