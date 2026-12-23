const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer } = require("../helpers/server");
const { createFetch, HTTPError, TimeoutError } = require("../../src");

const FAST = { baseDelayMs: 1, maxDelayMs: 5 };

test("createFetch joins baseUrl, query and sends json bodies", async () => {
  const seen = {};
  const srv = await startServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      Object.assign(seen, { url: req.url, method: req.method, ct: req.headers["content-type"], auth: req.headers.authorization, raw });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  });
  try {
    const api = createFetch({ baseUrl: `${srv.url}/v1/`, headers: { authorization: "Bearer t" } });
    const data = await api.json("/users", { method: "POST", query: { page: 2, tag: ["a", "b"] }, json: { name: "x" } });
    assert.deepEqual(data, { ok: true });
    assert.equal(seen.url, "/v1/users?page=2&tag=a&tag=b");
    assert.equal(seen.method, "POST");
    assert.equal(seen.ct, "application/json");
    assert.equal(seen.auth, "Bearer t");
    assert.equal(seen.raw, '{"name":"x"}');
  } finally {
    await srv.close();
  }
});

test("createFetch accepts absolute URLs and dynamic header functions", async () => {
  let token = 0;
  const seen = [];
  const srv = await startServer((req, res) => {
    seen.push(req.headers["x-token"]);
    res.end("ok");
  });
  try {
    const api = createFetch({ baseUrl: "http://ignored.invalid", headers: () => ({ "x-token": String(++token) }) });
    await api(`${srv.url}/a`);
    await api(`${srv.url}/b`);
    assert.deepEqual(seen, ["1", "2"]);
  } finally {
    await srv.close();
  }
});

test("createFetch throws HTTPError with a readable response on non-2xx", async () => {
  const srv = await startServer((req, res) => {
    res.statusCode = 404;
    res.end('{"error":"nope"}');
  });
  try {
    const api = createFetch({ baseUrl: srv.url });
    let err;
    try {
      await api("/missing");
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof HTTPError);
    assert.equal(err.status, 404);
    assert.equal(err.method, "GET");
    assert.match(err.message, /404/);
    assert.deepEqual(await err.response.json(), { error: "nope" });
    assert.equal(srv.hits(), 1, "404 is not retried");
  } finally {
    await srv.close();
  }
});

test("createFetch returns the response when throwHttpErrors is false", async () => {
  const srv = await startServer((req, res) => {
    res.statusCode = 418;
    res.end("teapot");
  });
  try {
    const res = await createFetch({ baseUrl: srv.url, throwHttpErrors: false })("/");
    assert.equal(res.status, 418);
  } finally {
    await srv.close();
  }
});

test("createFetch retries retryable statuses on GET and honors Retry-After", async () => {
  const srv = await startServer((req, res, hit) => {
    if (hit < 3) {
      res.statusCode = 503;
      res.setHeader("retry-after", "0");
      res.end("busy");
    } else {
      res.end("done");
    }
  });
  try {
    const retries = [];
    const api = createFetch({ baseUrl: srv.url, retry: { retries: 3, ...FAST, onRetry: (e, a, ms, ctx) => retries.push(ctx.status) } });
    const res = await api("/");
    assert.equal(await res.text(), "done");
    assert.equal(srv.hits(), 3);
    assert.deepEqual(retries, [503, 503]);
  } finally {
    await srv.close();
  }
});

test("createFetch does not retry POST by default, even on 503", async () => {
  const srv = await startServer((req, res) => {
    res.statusCode = 503;
    res.end("busy");
  });
  try {
    const api = createFetch({ baseUrl: srv.url, retry: FAST });
    await assert.rejects(api("/", { method: "POST", json: {} }), HTTPError);
    assert.equal(srv.hits(), 1);
  } finally {
    await srv.close();
  }
});

test("createFetch retries POST when an Idempotency-Key header is set", async () => {
  const srv = await startServer((req, res, hit) => {
    if (hit === 1) {
      res.statusCode = 503;
      res.setHeader("retry-after", "0");
      res.end("busy");
    } else res.end("ok");
  });
  try {
    const api = createFetch({ baseUrl: srv.url, retry: FAST });
    const res = await api("/", { method: "POST", json: { a: 1 }, headers: { "Idempotency-Key": "k1" } });
    assert.equal(res.status, 200);
    assert.equal(srv.hits(), 2);
  } finally {
    await srv.close();
  }
});

test("createFetch retries POST when the method is explicitly allowed", async () => {
  const srv = await startServer((req, res, hit) => {
    if (hit === 1) {
      res.statusCode = 502;
      res.end("bad gateway");
    } else res.end("ok");
  });
  try {
    const api = createFetch({ baseUrl: srv.url, retry: { ...FAST, methods: ["GET", "POST"] } });
    const res = await api("/", { method: "POST", json: {} });
    assert.equal(res.status, 200);
  } finally {
    await srv.close();
  }
});

test("createFetch gives up after the retry budget and throws HTTPError for the last status", async () => {
  const srv = await startServer((req, res) => {
    res.statusCode = 500;
    res.end("boom");
  });
  try {
    const api = createFetch({ baseUrl: srv.url, retry: { retries: 2, ...FAST } });
    await assert.rejects(api("/"), (err) => err instanceof HTTPError && err.status === 500);
    assert.equal(srv.hits(), 3);
  } finally {
    await srv.close();
  }
});

test("createFetch retry:false disables retrying", async () => {
  const srv = await startServer((req, res) => {
    res.statusCode = 503;
    res.end("busy");
  });
  try {
    const api = createFetch({ baseUrl: srv.url, retry: false });
    await assert.rejects(api("/"), HTTPError);
    assert.equal(srv.hits(), 1);
  } finally {
    await srv.close();
  }
});

test("createFetch applies a per-attempt timeout and retries it", async () => {
  const srv = await startServer((req, res, hit) => {
    if (hit === 1) return; // hang the first attempt
    res.end("fast");
  });
  try {
    const api = createFetch({ baseUrl: srv.url, timeout: 50, retry: { retries: 1, ...FAST } });
    const res = await api("/");
    assert.equal(await res.text(), "fast");
    assert.equal(srv.hits(), 2);
  } finally {
    await srv.close();
  }
});

test("createFetch surfaces TimeoutError when every attempt times out", async () => {
  const srv = await startServer(() => {});
  try {
    const api = createFetch({ baseUrl: srv.url, timeout: 30, retry: { retries: 1, ...FAST } });
    await assert.rejects(api("/"), TimeoutError);
    assert.equal(srv.hits(), 2);
  } finally {
    await srv.close();
  }
});

test("createFetch retries real network failures (connection refused)", async () => {
  const net = require("node:net");
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));

  let retried = 0;
  const api = createFetch({ baseUrl: `http://127.0.0.1:${port}`, retry: { retries: 2, ...FAST, onRetry: () => retried++ } });
  await assert.rejects(api("/"), (err) => err.name === "TypeError");
  assert.equal(retried, 2);
});

test("createFetch rethrows a plain AbortError when the caller aborts", async () => {
  const srv = await startServer(() => {});
  try {
    const controller = new AbortController();
    const api = createFetch({ baseUrl: srv.url, timeout: false });
    const promise = api("/", { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(promise, (err) => err.name === "AbortError");
    assert.equal(srv.hits(), 1, "an abort is never retried");
  } finally {
    await srv.close();
  }
});

test("createFetch rethrows AbortError (not RetryAbortedError) when aborted during backoff", async () => {
  const srv = await startServer((req, res) => {
    res.statusCode = 503;
    res.setHeader("retry-after", "30");
    res.end("busy");
  });
  try {
    const controller = new AbortController();
    const api = createFetch({ baseUrl: srv.url });
    const promise = api("/", { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(promise, (err) => err.name === "AbortError");
  } finally {
    await srv.close();
  }
});

test("createFetch dedupes concurrent GETs and hands each caller a readable response", async () => {
  const srv = await startServer((req, res) => {
    setTimeout(() => res.end("shared"), 30);
  });
  try {
    const api = createFetch({ baseUrl: srv.url, dedupe: true });
    const [a, b, c] = await Promise.all([api("/x"), api("/x"), api("/x")]);
    assert.equal(srv.hits(), 1);
    assert.deepEqual(await Promise.all([a.text(), b.text(), c.text()]), ["shared", "shared", "shared"]);

    await api("/x"); // not a cache: the next call goes out again
    assert.equal(srv.hits(), 2);
  } finally {
    await srv.close();
  }
});

test("createFetch does not dedupe requests that carry their own signal", async () => {
  const srv = await startServer((req, res) => setTimeout(() => res.end("x"), 20));
  try {
    const api = createFetch({ baseUrl: srv.url, dedupe: true });
    const a = new AbortController();
    const b = new AbortController();
    await Promise.all([api("/x", { signal: a.signal }), api("/x", { signal: b.signal })]);
    assert.equal(srv.hits(), 2);
  } finally {
    await srv.close();
  }
});

test("createFetch.json returns null for an empty body and throws on invalid JSON", async () => {
  const srv = await startServer((req, res) => {
    if (req.url === "/empty") {
      res.statusCode = 204;
      res.end();
    } else res.end("{not json");
  });
  try {
    const api = createFetch({ baseUrl: srv.url });
    assert.equal(await api.json("/empty"), null);
    await assert.rejects(api.json("/bad"), SyntaxError);
  } finally {
    await srv.close();
  }
});

test("createFetch.extend merges headers and retry options over the parent", async () => {
  const seen = {};
  const srv = await startServer((req, res) => {
    Object.assign(seen, { a: req.headers["x-a"], b: req.headers["x-b"] });
    res.end("ok");
  });
  try {
    const base = createFetch({ baseUrl: srv.url, headers: { "x-a": "1" }, retry: { retries: 5 } });
    const child = base.extend({ headers: { "x-b": "2" }, retry: { baseDelayMs: 1 } });
    await child("/");
    assert.deepEqual(seen, { a: "1", b: "2" });
  } finally {
    await srv.close();
  }
});

test("createFetch runs onRequest / onResponse hooks and accepts a custom fetch", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, auth: init.headers.get("authorization") });
    return new Response("hello", { status: 200 });
  };
  const events = [];
  const api = createFetch({
    baseUrl: "https://api.test",
    fetch: fakeFetch,
    onRequest: (ctx) => {
      ctx.init.headers.set("authorization", "Bearer hook");
      events.push("req");
    },
    onResponse: ({ response }) => {
      events.push(`res:${response.status}`);
    },
  });
  const res = await api("/ping");
  assert.equal(await res.text(), "hello");
  assert.deepEqual(calls, [{ url: "https://api.test/ping", auth: "Bearer hook" }]);
  assert.deepEqual(events, ["req", "res:200"]);
});

test("createFetch refuses explicitly instead of silently skipping the retry for a one-shot stream body", async () => {
  let attempts = 0;
  const fakeFetch = async () => {
    attempts++;
    return new Response("busy", { status: 503 });
  };
  const api = createFetch({ fetch: fakeFetch, retry: { ...FAST, methods: ["POST"] } });
  const body = new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array([1])), c.close()) });
  // One attempt goes out; when a retry would need the consumed body, the
  // refusal is EXPLICIT (TypeError) rather than a silent downgrade to
  // no-retry that returns the raw HTTPError.
  await assert.rejects(
    api("https://x.test/", { method: "POST", body, duplex: "half" }),
    (err) => {
      assert.equal(err.name, "BodyReplayError");
      assert.ok(err instanceof TypeError);
      assert.match(err.message, /cannot be replayed/);
      return true;
    }
  );
  assert.equal(attempts, 1);
});


test("createFetch verb shorthands send the uppercased method", async () => {
  const seen = [];
  const srv = await startServer((req, res) => {
    seen.push(req.method);
    res.end("ok");
  });
  try {
    const api = createFetch({ baseUrl: srv.url });
    await api.get("/a");
    await api.post("/b");
    await api.delete("/c");
    await api.head("/d");
    assert.deepEqual(seen, ["GET", "POST", "DELETE", "HEAD"]);
  } finally {
    await srv.close();
  }
});

test("createFetch beforeRetry runs before each replayed attempt and can mutate init", async () => {
  const srv = await startServer((req, res) => {
    if (req.headers["x-attempt"] !== "2") {
      res.writeHead(503);
      res.end();
    } else {
      res.end("ok");
    }
  });
  const calls = [];
  try {
    const api = createFetch({
      baseUrl: srv.url,
      retry: { ...FAST, retries: 2 },
      beforeRetry: async (ctx) => {
        calls.push({ attempt: ctx.attempt, reason: ctx.reason, status: ctx.response && ctx.response.status });
        ctx.init.headers.set("x-attempt", String(ctx.attempt));
      },
    });
    const res = await api.get("/a");
    assert.equal(res.status, 200);
    assert.deepEqual(calls, [{ attempt: 2, reason: "status", status: 503 }]);
  } finally {
    await srv.close();
  }
});

test("createFetch beforeRetry is not called on a first-try success", async () => {
  const srv = await startServer((req, res) => res.end("ok"));
  let calls = 0;
  try {
    const api = createFetch({ baseUrl: srv.url, beforeRetry: () => { calls++; } });
    await api.get("/a");
    assert.equal(calls, 0);
  } finally {
    await srv.close();
  }
});

test("createFetch beforeRetry throwing aborts the retry loop with that error", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(503);
    res.end();
  });
  try {
    const api = createFetch({
      baseUrl: srv.url,
      retry: { ...FAST, retries: 3 },
      beforeRetry: () => {
        throw new Error("stop from hook");
      },
    });
    await assert.rejects(api.get("/a"), /stop from hook/);
  } finally {
    await srv.close();
  }
});

test("createFetch onResponse may return a replacement Response that short-circuits error throwing", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(503);
    res.end("down");
  });
  try {
    const api = createFetch({
      baseUrl: srv.url,
      retry: false,
      onResponse: ({ response }) => (response.status === 503 ? new Response("cached", { status: 200 }) : undefined),
    });
    const res = await api.get("/a");
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "cached");
  } finally {
    await srv.close();
  }
});

test("createFetch: beforeRetry ctx.response body is not pre-cancelled (L7)", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(503, { "content-type": "text/plain" });
    res.end("busy");
  });
  let bodyState = null;
  const rf = createFetch({ fetch: srv.fetch, retries: 1, respectRetryAfter: false, baseDelayMs: 1, maxDelayMs: 2,
    beforeRetry(ctx) { if (ctx.response) bodyState = { bodyUsed: ctx.response.bodyUsed, status: ctx.response.status }; },
  });
  await assert.rejects(rf(srv.url), (e) => e instanceof HTTPError || e.status === 503);
  assert.equal(bodyState.status, 503);
  assert.equal(bodyState.bodyUsed, false);
  await srv.close();
});

test("createFetch onError: fires once per failed call; hook throw never masks the error", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(503); res.end("busy");
  });
  const seen = [];
  const rf = createFetch({ fetch: srv.fetch, retries: 0,
    onError(ctx) {
      seen.push({ url: ctx.url, method: ctx.method, name: ctx.error && ctx.error.name });
      throw new Error("hook crash must not mask the real error");
    },
  });
  await assert.rejects(rf(srv.url), (e) => e.name === "HTTPError" && e.status === 503);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "GET");
  assert.equal(seen[0].name, "HTTPError");
  // success path: no onError
  const srv2 = await startServer((req, res) => { res.writeHead(200); res.end("ok"); });
  const rf2 = createFetch({ fetch: srv2.fetch, onError: () => seen.push("bad") });
  await rf2(srv2.url);
  assert.equal(seen.length, 1);
  await srv.close(); await srv2.close();
});

test("createFetch onDownloadProgress: counts as the caller reads; total/percent from content-length", async () => {
  const body = "y".repeat(1000);
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-length": String(body.length) });
    res.end(body);
  });
  const events = [];
  const rf = createFetch({ fetch: srv.fetch, onDownloadProgress: (p) => events.push({ ...p }) });
  const res = await rf(srv.url);
  assert.equal(events.length, 0, "no progress until the caller reads");
  const text = await res.text();
  assert.equal(text.length, 1000);
  assert.ok(events.length > 0);
  const last = events[events.length - 1];
  assert.equal(last.loaded, 1000);
  assert.equal(last.total, 1000);
  assert.equal(last.percent, 100);
  assert.ok(last.loaded >= events[0].loaded, "loaded is monotonic");
  await srv.close();
});

test("createFetch onDownloadProgress: null total/percent without content-length", async () => {
  const srv = await startServer((req, res) => {
    // two writes force chunked encoding — a single res.end() would let Node
    // add Content-Length itself and defeat the point of this test
    res.writeHead(200);
    res.write("chunk");
    res.end("y");
  });
  const events = [];
  const rf = createFetch({ fetch: srv.fetch, onDownloadProgress: (p) => events.push({ ...p }) });
  const res = await rf(srv.url);
  await res.text();
  assert.ok(events.length > 0);
  assert.equal(events[events.length - 1].total, null);
  assert.equal(events[events.length - 1].percent, null);
  assert.equal(events[events.length - 1].loaded, 6);
  await srv.close();
});

test("createFetch parseJson: per-call override wins over instance default; parser errors surface", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ a: 1 }));
  });
  const rf = createFetch({ fetch: srv.fetch, parseJson: () => "default-parser" });
  assert.equal(await rf.json(srv.url), "default-parser");
  assert.deepEqual(await rf.json(srv.url, { parseJson: (t) => JSON.parse(t) }), { a: 1 });
  await assert.rejects(
    rf.json(srv.url, { parseJson: () => { throw new Error("nope"); } }),
    /nope/,
  );
  await srv.close();
});
