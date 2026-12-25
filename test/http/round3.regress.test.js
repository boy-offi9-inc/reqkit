const test = require("node:test");
const assert = require("node:assert/strict");
const { createFetch } = require("../../src");
const { createMockFetch } = require("../../src/testing/createMockFetch");

// ---- round-3 hunt regressions (2026-12-23) ----

test("auth: refresh() runs again on a SECOND 401 after the fresh token also expired (P1)", async () => {
  let refreshCalls = 0;
  let current = "t1";
  const expired = new Set(["t1"]); // the server rejects whatever has expired
  const mock = createMockFetch();
  mock.on("GET", "/x").replyWith(({ headers }) => {
    const token = String(headers.authorization ?? headers["Authorization"] ?? "").replace(/^Bearer /, "");
    return expired.has(token) ? { status: 401, body: "no" } : { status: 200, body: "ok" };
  });
  const rf = createFetch({
    fetch: mock.fetch,
    auth: {
      header: "authorization",
      getToken: async () => current,
      refresh: async () => { refreshCalls++; expired.add(current); current = `t${refreshCalls + 1}`; return current; },
    },
    retry: false,
  });
  await rf("https://h/x"); // t1 expired -> refresh -> t2
  expired.add(current); // t2 expires too
  await rf("https://h/x"); // t2 used, rejected -> must refresh AGAIN -> t3
  assert.equal(refreshCalls, 2, "memoized fresh token must be keyed to the token it replaces");
});

test("paginate: structurally-equal non-JSON-able cursors are caught by the cycle guard (P2)", async () => {
  const { paginate } = require("../../src/pagination/paginate");
  let n = 0;
  const cursorFor = (i) => ({ offset: BigInt(i) }); // BigInt: JSON.stringify used to throw
  const gen = paginate(async (cursor) => {
      n++;
      return { items: [String(cursor.offset)], next: cursorFor(Number(cursor.offset) === 4 ? 0 : Number(cursor.offset) + 1) };
    }, {
    start: cursorFor(0),
    maxPages: 100000,
  });
  await assert.rejects(async () => { for await (const p of gen) { /* loop */ } }, (e) => /cycling|already used|stuck/i.test(e.message));
});

test("beforeRetry: init.header mutations take effect even when onRequest replaced the headers (P3)", async () => {
  const seen = [];
  const mock = createMockFetch();
  let tries = 0;
  mock.on("GET", "/x").replyWith(({ headers }) => { seen.push(headers["x-retry"] ?? headers["X-Retry"]); tries++; return { status: tries === 1 ? 500 : 200, body: "ok" }; });
  let first = true;
  const rf = createFetch({
    fetch: mock.fetch,
    retry: { retries: 1, baseDelayMs: 1, maxDelayMs: 2, shouldRetryResult: (r) => r.status >= 500 },
    onRequest: (ctx) => { ctx.init.headers = new Headers({ "x-original": "1" }); },
    beforeRetry: (ctx) => { ctx.init.headers.set("x-retry", "refreshed-" + ctx.attempt); },
  });
  await rf("https://h/x", { retry: { retries: 1, baseDelayMs: 1, maxDelayMs: 2, shouldRetryResult: () => true, methods: ["GET"] } });
  // one failed then one replayed attempt: the replay must see the mutation
  assert.ok(seen.some((v) => v && v.startsWith("refreshed-")), `beforeRetry mutation must reach the wire, saw ${JSON.stringify(seen)}`);
});

test("createFetch: caller abort AFTER headers lands rejects the body read (F-1)", async () => {
  const http = require("node:http");
  const s = http.createServer((q, r) => {
      r.writeHead(200, { "content-length": "1000" });
      r.write("x".repeat(100));
      const iv = setInterval(() => r.write("y"), 20);
      r.on("close", () => clearInterval(iv)); // otherwise the timer pins the test process
    });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const rf = createFetch({ fetch: (u, o) => fetch(u, o), retry: false, timeout: 5000 });
  const ctrl = new AbortController();
  const res = await rf(`http://127.0.0.1:${s.address().port}`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  setTimeout(() => ctrl.abort(new Error("user-abort")), 50);
  await assert.rejects(async () => { for (;;) await reader.read(); }, /user-abort/);
  await new Promise((r) => { s.closeAllConnections?.(); s.close(r); });
});

test("onDownloadProgress: compressed body reports null total instead of a lying percent (F-2)", async () => {
  const seen = [];
  const mock = createMockFetch();
  mock.on("GET", "/z").reply(200, "hello world", { headers: { "content-encoding": "gzip", "content-length": "68" } });
  const rf = createFetch({ fetch: mock.fetch, onDownloadProgress: (p) => seen.push({ ...p }) });
  const res = await rf("https://h/z");
  await res.text();
  assert.equal(seen[seen.length - 1].total, null, "Content-Length counts wire bytes, not decompressed bytes");
  assert.equal(seen[seen.length - 1].loaded, 11);
});

test("onDownloadProgress: a zero-byte body still reports one 100% event (F-3)", async () => {
  const seen = [];
  const mock = createMockFetch();
  mock.on("GET", "/e").reply(200, new ReadableStream({ start(c) { c.close(); } }), { headers: { "content-length": "0" } });
  const rf = createFetch({ fetch: mock.fetch, onDownloadProgress: (p) => seen.push({ ...p }) });
  const res = await rf("https://h/e");
  await res.text();
  assert.deepEqual(seen, [{ loaded: 0, total: 0, percent: 100 }]);
});

test("cache: per-call cache:'no-cache' revalidates instead of serving fresh (F-4)", async () => {
  let hits = 0;
  const mock = createMockFetch();
  mock.on("GET", "/a").replyWith(() => {
    hits++;
    return { status: 200, body: `n${hits}`, headers: { etag: '"e1"', "content-type": "text/plain" } };
  });
  const store = new Map();
  const rf = createFetch({ fetch: mock.fetch, cache: { store: { get: async (k) => store.get(k), set: async (k, v) => store.set(k, v) }, ttl: 60000 } });
  const a = await (await rf("https://h/a")).text();
  const b = await (await rf("https://h/a", { cache: "no-cache" })).text();
  assert.equal(a, "n1");
  assert.equal(b, "n2", "no-cache must hit the origin (revalidate) even inside the TTL");
  assert.equal(hits, 2);
});

test("onError: ctx.init is defined even when default headers throw (F-5)", async () => {
  let captured = "MISSING";
  const rf = createFetch({
    fetch: async () => new Response("ok"),
    headers: () => { throw new Error("headers exploded"); },
    onError: (ctx) => { captured = typeof ctx.init; },
  });
  await assert.rejects(rf("https://h/x"), /headers exploded/);
  assert.equal(captured, "object", "onError must receive ctx.init even before ctx exists");
});

test("createMockFetch: full-URL matchers match query params in any order (F-6)", async () => {
  const mock = createMockFetch();
  mock.on("GET", "https://h/full?a=1&b=2").reply(200, "ordered");
  const r = await mock.fetch("https://h/full?b=2&a=1");
  assert.equal(await r.text(), "ordered");
});

test("createMockFetch: HEAD responses carry no body (F-7)", async () => {
  const mock = createMockFetch();
  mock.on("HEAD", "/h").reply(200, "ignored");
  const r = await mock.fetch("https://h/h", { method: "HEAD" });
  assert.equal(r.body, null);
});
