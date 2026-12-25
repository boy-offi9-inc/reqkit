const { abortableSleep } = require("../internal/sleep");

const BODYLESS = new Set([101, 204, 205, 304]);

function toBody(body, headers) {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") return body;
  if (
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    (typeof Blob !== "undefined" && body instanceof Blob) ||
    (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) ||
    body instanceof URLSearchParams
  ) {
    return body;
  }
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return JSON.stringify(body);
}

function buildResponse(status, body, extraHeaders, method) {
  if (status < 200) {
    throw new TypeError(`createMockFetch: status ${status} cannot be mocked — the Response constructor rejects 1xx, and real fetch never surfaces them as Response objects either`);
  }
  const headers = new Headers(extraHeaders || undefined);
  const payload = BODYLESS.has(status) ? null : toBody(body, headers);
  // Real fetch never sends a body for HEAD — a mock that does would break
  // callers relying on body === null semantics (F-7).
  return new Response(method === "HEAD" ? null : payload, { status, headers });
}

function matchesUrl(matcher, url) {
  if (typeof matcher === "function") return Boolean(matcher(url));
  if (matcher instanceof RegExp) return matcher.test(url);
  if (matcher === "*" || matcher === undefined) return true;
  if (url === matcher) return true;
  try {
    const u = new URL(url);
    if (matcher === u.pathname + u.search) return true;
    if (!String(matcher).includes("?") && matcher === u.pathname) return true;
    // Full-URL matchers: same param set in a different order is the same
    // resource — the path?query form already matches order-insensitively, so
    // the absolute form must too.
    if (String(matcher).includes("://")) {
      const m = new URL(String(matcher));
      if (m.origin === u.origin && m.pathname === u.pathname) {
        const mParams = [...m.searchParams.entries()].sort();
        const uParams = [...u.searchParams.entries()].sort();
        if (mParams.length === uParams.length && mParams.every(([k, v], i) => k === uParams[i][0] && v === uParams[i][1])) return true;
      }
    }
    // Same param set in a different order is the same resource — match it.
    if (String(matcher).includes("?")) {
      const [mPath, mQuery] = String(matcher).split("?");
      if (mPath === u.pathname) {
        const mParams = [...new URLSearchParams(mQuery).entries()].sort();
        const uParams = [...u.searchParams.entries()].sort();
        if (mParams.length === uParams.length && mParams.every(([k, v], i) => k === uParams[i][0] && v === uParams[i][1])) return true;
      }
    }
  } catch {
    // relative/odd URL — exact match only
  }
  return false;
}

/**
 * A scriptable, fetch-compatible test double — for testing code that uses
 * retries, timeouts, rate limits and so on without a network.
 *
 * ```js
 * const mock = createMockFetch();
 * mock.on("GET", "/users/1")
 *   .replyOnce(503, "busy", { headers: { "retry-after": "0" } })
 *   .reply(200, { id: 1 });
 * mock.on("POST", /\/orders/).fail(mock.networkError());
 *
 * const api = createFetch({ fetch: mock.fetch, baseUrl: "https://api.test" });
 * await api.json("/users/1");          // → { id: 1 } after one retry
 * mock.calls.length;                   // 2
 * ```
 *
 * String matchers match the full URL, `pathname + search`, or the bare
 * `pathname`; you can also pass a RegExp or a `(url) => boolean`. `"*"` as the
 * method matches any method. Unmatched requests reject with a clear error.
 */
function createMockFetch() {
  let routes = [];
  const calls = [];

  function on(method, matcher) {
    const route = { method: String(method).toUpperCase(), matcher, once: [], fallback: null };
    routes.push(route);

    const chain = {
      /** Always answer like this (once any `…Once` replies are used up). */
      reply(status = 200, body, opts) {
        route.fallback = replyHandler(status, body, opts);
        return chain;
      },
      replyOnce(status = 200, body, opts) {
        route.once.push(replyHandler(status, body, opts));
        return chain;
      },
      /** `fn(call)` returns a Response, `{ status, body, headers }`, or throws/rejects. */
      replyWith(fn) {
        route.fallback = customHandler(fn);
        return chain;
      },
      replyWithOnce(fn) {
        route.once.push(customHandler(fn));
        return chain;
      },
      /** Reject like fetch does on a network failure. */
      fail(err = networkError()) {
        route.fallback = async () => {
          throw err;
        };
        return chain;
      },
      failOnce(err = networkError()) {
        route.once.push(async () => {
          throw err;
        });
        return chain;
      },
    };
    return chain;
  }

  function replyHandler(status, body, opts = {}) {
    return async (call) => {
      if (opts.delayMs) await abortableSleep(opts.delayMs, call.signal);
      return buildResponse(status, body, opts.headers, call.method);
    };
  }

  function customHandler(fn) {
    return async (call) => {
      const out = await fn(call);
      if (out instanceof Response) return out;
      return buildResponse(out.status ?? 200, out.body, out.headers, call.method);
    };
  }

  function networkError(code = "ECONNREFUSED") {
    const err = new TypeError("fetch failed");
    err.cause = Object.assign(new Error(`connect ${code}`), { code });
    return err;
  }

  async function mockFetch(input, init = {}) {
    const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
    const method = String(init.method || (typeof input === "object" && input.method) || "GET").toUpperCase();
    const signal = init.signal || (typeof input === "object" ? input.signal : undefined);
    signal?.throwIfAborted?.();

    const headers = {};
    new Headers(init.headers || (typeof input === "object" ? input.headers : undefined)).forEach((v, k) => {
      headers[k] = v;
    });

    // A Request object carries its body in input.body, not init.body — clone
    // and read it so body assertions and replyWith(call => call.json) see what
    // real fetch would have sent. (The mock never forwards the Request, so the
    // clone is free to be consumed.)
    let bodyValue = init.body;
    if (
      bodyValue === undefined &&
      typeof input === "object" &&
      typeof input.clone === "function" &&
      input.body !== null &&
      method !== "GET" &&
      method !== "HEAD"
    ) {
      try { bodyValue = await input.clone().text(); } catch { bodyValue = undefined; }
    }

    const call = {
      url,
      method,
      headers,
      body: bodyValue,
      signal,
      get json() {
        try {
          return typeof this.body === "string" ? JSON.parse(this.body) : undefined;
        } catch {
          return undefined;
        }
      },
    };
    calls.push(call);

    // Query-specific routes win over bare-pathname routes regardless of
    // registration order: "/search?q=special" must beat "/search".
    // Within a pool, a route with an unconsumed `…Once` reply wins over an
    // earlier plain fallback — otherwise a later .replyOnce on the same
    // matcher would be dead code.
    const matching = routes.filter(
      (r) => (r.method === "*" || r.method === method) && matchesUrl(r.matcher, url) && (r.once.length > 0 || r.fallback)
    );
    const poolOf = (pred) => matching.filter(pred);
    const pick = (pool) => pool.find((r) => r.once.length > 0) || pool[0];
    const queryPool = poolOf((r) => typeof r.matcher === "string" && r.matcher.includes("?"));
    const route = queryPool.length > 0 ? pick(queryPool) : pick(matching);
    if (!route) {
      throw new Error(`createMockFetch: no mock registered for ${method} ${url}`);
    }
    const handler = route.once.length > 0 ? route.once.shift() : route.fallback;
    return handler(call);
  }

  return {
    fetch: mockFetch,
    on,
    get: (m) => on("GET", m),
    post: (m) => on("POST", m),
    put: (m) => on("PUT", m),
    patch: (m) => on("PATCH", m),
    delete: (m) => on("DELETE", m),
    /** A TypeError("fetch failed") with `cause.code`, like Node's fetch throws. */
    networkError,
    /** Every request made so far, in order. */
    calls,
    /** Remove all routes and forget recorded calls. */
    reset() {
      routes = [];
      calls.length = 0;
    },
  };
}

module.exports = { createMockFetch };
