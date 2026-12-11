const test = require("node:test");
const assert = require("node:assert/strict");
const { wrapUploadBody } = require("../../src/streams/progress");
const { streamSSE } = require("../../src/streams/streamSSE");
const { withDedupe } = require("../../src/resilience/dedupe");

test("wrapUploadBody: progress tracks actual reads, not pre-buffering", async () => {
  const events = [];
  const { body } = await wrapUploadBody("hello world", (p) => events.push({ ...p }));
  const reader = body.getReader();
  await reader.read(); // consumer has read ONE chunk — not everything
  assert.ok(events.length <= 1, `no 100%-before-read: ${JSON.stringify(events)}`);
  await reader.cancel();
});

test("wrapUploadBody: zero-byte body reports percent 100 exactly once", async () => {
  const events = [];
  const { body, total } = await wrapUploadBody("", (p) => events.push({ ...p }));
  const reader = body.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  assert.equal(total, 0);
  assert.deepEqual(events, [{ loaded: 0, total: 0, percent: 100 }]);
});

test("wrapUploadBody: no duplicate final event on a normal body", async () => {
  const events = [];
  const { body } = await wrapUploadBody("abc", (p) => events.push({ ...p }));
  const reader = body.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  assert.deepEqual(events, [
    { loaded: 3, total: 3, percent: 100 },
  ]);
});

test("wrapUploadBody: derives the content-type fetch would have set", async () => {
  const a = await wrapUploadBody(new URLSearchParams({ a: "1" }), () => {});
  assert.equal(a.contentType, "application/x-www-form-urlencoded;charset=UTF-8");
  const b = await wrapUploadBody("hello", () => {});
  assert.equal(b.contentType, "text/plain;charset=UTF-8");
  const c = await wrapUploadBody(new Blob(["x"], { type: "image/png" }), () => {});
  assert.equal(c.contentType, "image/png");
});

test("streamSSE: a server retry: hint persists even with no data event after it", async () => {
  let n = 0;
  const fetchFn = async () => {
    n++;
    if (n === 1) {
      return new Response(
        new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("retry: 5000\n\n")); c.close(); } }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }
    return new Response(null, { status: 204 });
  };
  const t0 = Date.now();
  for await (const _ of streamSSE("https://x/sse", { fetch: fetchFn, reconnectDelayMs: 100 })) { /* no events */ }
  const waited = Date.now() - t0;
  assert.ok(waited >= 4900, `reconnect honored the retry hint (waited ${waited}ms; old code waited ~100ms)`);
});

test("withDedupe: literal {$ref} args no longer collide with identity sentinels", async () => {
  const marker = () => {};
  const calls = [];
  const fn = withDedupe(async (arg) => {
    calls.push(arg);
    return { arg };
  });
  // Old code serialized a literal {$ref: "#fn-1"} and the function `marker`
  // to the SAME key -> the second call would receive the first's result.
  const [a, b] = await Promise.all([fn({ $ref: "#fn-1" }), fn(marker)]);
  assert.equal(a.arg.$ref, "#fn-1");
  assert.equal(typeof b.arg, "function");
  assert.equal(calls.length, 2, "two different args must not share one in-flight call");
});
