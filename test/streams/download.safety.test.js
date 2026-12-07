const test = require("node:test");
const assert = require("node:assert/strict");
const { downloadResumable } = require("../../src/streams/download");

const FILE = Buffer.from("0123456789".repeat(5)); // 50 bytes

test("downloadResumable: a caller-supplied Range header is refused, not silently corrupted", async () => {
  await assert.rejects(
    downloadResumable("https://x/f", { fetch: async () => new Response(FILE), headers: { range: "bytes=10-" } }),
    /Range header would collide/
  );
});

test("downloadResumable: a 206 that doesn't start at byte 0 is never streamed as the file start", async () => {
  let n = 0;
  const fetchFn = async () => {
    n++;
    if (n === 1) {
      return new Response(new ReadableStream({ start(c) { c.enqueue(FILE.subarray(0, 20)); c.close(); } }), { status: 200, headers: { "content-length": "50" } });
    }
    // Lying server: claims bytes 10-49 for a fresh full request
    return new Response(FILE.subarray(10), { status: 206, headers: { "content-range": "bytes 10-49/50", "content-length": "40" } });
  };
  await assert.rejects(
    downloadResumable("https://x/f", { fetch: fetchFn, retries: 5, baseDelayMs: 1, maxDelayMs: 2 }),
    /don't start at byte 0/
  );
});

test("downloadResumable: a resume response whose range doesn't match is re-requested, not stitched", async () => {
  let n = 0;
  const fetchFn = async (u, init) => {
    n++;
    const range = init.headers.get("range");
    if (n === 1) {
      return new Response(new ReadableStream({ start(c) { c.enqueue(FILE.subarray(0, 20)); c.close(); } }), { status: 200, headers: { "content-length": "50" } });
    }
    // Server ignores the requested offset (bytes=20-) and answers bytes=10-49
    if (n === 2) assert.equal(range, "bytes=20-");
    else if (n > 2) assert.equal(range, null, "after discarding the mismatched response, the next request restarts from 0");
    // Server ignores the requested offset (bytes=20-) and answers bytes=10-49
    return new Response(FILE.subarray(10), { status: 206, headers: { "content-range": "bytes 10-49/50", "content-length": "40" } });
  };
  // Old code streamed the mismatched body from offset 0, producing corrupt
  // output; now the response is discarded and the request retried (bounded).
  await assert.rejects(
    downloadResumable("https://x/f", { fetch: fetchFn, retries: 5, baseDelayMs: 1, maxDelayMs: 2 }),
    /ranges that don't match|don't start at byte 0/
  );
});

test("downloadResumable: an honest resume still works end to end", async () => {
  let n = 0;
  const fetchFn = async (u, init) => {
    n++;
    if (n === 1) {
      return new Response(new ReadableStream({ start(c) { c.enqueue(FILE.subarray(0, 20)); c.close(); } }), { status: 200, headers: { "content-length": "50", etag: '"v1"' } });
    }
    assert.equal(init.headers.get("range"), "bytes=20-");
    return new Response(FILE.subarray(20), { status: 206, headers: { "content-range": "bytes 20-49/50", "content-length": "30" } });
  };
  const out = await downloadResumable("https://x/f", { fetch: fetchFn, baseDelayMs: 1 });
  assert.equal(Buffer.from(out).toString(), FILE.toString());
});
