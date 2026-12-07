const test = require("node:test");
const assert = require("node:assert/strict");
const { withDedupe } = require("../src");
const { createMockFetch } = require("../src");
const { paginate } = require("../src");
const { downloadResumable, withProgress } = require("../src");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("withDedupe: undefined and null arguments do not collide", async () => {
  const calls = [];
  const fn = withDedupe(async (a, b) => {
    calls.push([a, b]);
    return { a, b };
  });
  const [x, y] = await Promise.all([fn(undefined, 1), fn(null, 1)]);
  assert.equal(x.a, undefined);
  assert.equal(y.a, null);
  assert.equal(calls.length, 2, "JSON.stringify must not fold undefined into null");
});

test("createMockFetch: a query-specific route wins regardless of registration order", async () => {
  const mock = createMockFetch();
  mock.on("GET", "/search").reply(200, { generic: true });
  mock.on("GET", "/search?q=special").reply(200, { special: true });
  const res = await mock.fetch("https://api.test/search?q=special");
  const body = await res.json();
  assert.equal(body.special, true, "the more specific route serves the query");
  const res2 = await mock.fetch("https://api.test/search");
  assert.equal((await res2.json()).generic, true);
});

test("createMockFetch: 1xx statuses are refused with a clear message", async () => {
  const mock = createMockFetch();
  mock.on("GET", "/x").reply(101, "");
  await assert.rejects(mock.fetch("https://api.test/x"), /cannot be mocked/);
});

test("paginate: structurally-equal object cursors are caught as a cycle", async () => {
  let page = 0;
  await assert.rejects(
    (async () => {
      for await (const _ of paginate(async () => ({ items: [page], next: { offset: 0 } }), { start: { offset: 0 } })) {
        page++;
        if (page > 200) return; // bounded safety in case of regression
      }
    })(),
    (err) => {
      assert.equal(err.code, "PAGINATE_STUCK");
      return true;
    }
  );
});

test("downloadResumable/withProgress: a zero-byte body still reports 100%", async () => {
  const events = [];
  const res = new Response(new Uint8Array(0), { headers: { "content-length": "0" } });
  const out = await withProgress(res, (p) => events.push({ ...p }));
  assert.equal(out.length, 0);
  const last = events.at(-1);
  assert.ok(last && last.percent === 100, `got ${JSON.stringify(events)} — old code emitted nothing`);
});

test("rateLimiter: an absurd Retry-After cannot brick the limiter", async () => {
  const { createRateLimiter } = require("../src");
  const rl = createRateLimiter({ requests: 10, perMs: 1000 });
  rl.update({ status: 429, headers: new Headers({ "retry-after": "999999999999" }) });
  assert.ok(rl.blockedForMs <= 60000, `blocked ${rl.blockedForMs}ms — old code: ~31 years`);
});
