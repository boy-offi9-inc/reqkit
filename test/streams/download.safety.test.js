const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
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
    if (n === 2) assert.equal(range, null, "no strong validator on the first response — the retry must not send an unvalidated Range");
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

// ---- second-pass hunt regressions (2026-12-23) ----

test("downloadResumable: adopt Content-Range total on resume (DL-1) — no silent truncation", async () => {
  const FILE = Buffer.from("A".repeat(400) + "B".repeat(300) + "C".repeat(300));
  const s = http.createServer((q, r) => {
    if (!q.headers["range"]) {
      // chunked 200 with a strong ETag, dies after 400 bytes
      r.writeHead(200, { etag: '"v1"' });
      r.write(FILE.subarray(0, 400));
      setTimeout(() => r.destroy(), 20);
      return;
    }
    const start = Number(q.headers["range"].match(/bytes=(\d+)-/)[1]);
    const body = FILE.subarray(start);
    r.writeHead(206, { etag: '"v1"', "content-range": `bytes ${start}-${FILE.length - 1}/${FILE.length}`, "content-length": String(body.length) });
    r.end(body);
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${s.address().port}`;
  const buf = await downloadResumable(url, { fetch: (u, o) => fetch(u, o), retries: 5, baseDelayMs: 1, maxDelayMs: 2 });
  assert.ok(Buffer.from(buf).equals(FILE), "resumed file must be byte-identical");
  await new Promise((r) => { s.closeAllConnections(); s.close(r); });
});

test("downloadResumable: no validator restarts from byte 0 instead of an unvalidated Range (DL-2)", async () => {
  let sawRange = false;
  const data = "x".repeat(50);
  // First response: content-length 50 but the stream dies after 25 bytes, and
  // only a WEAK etag — no validator we may safely resume against.
  const res1 = () => new Response(new ReadableStream({ start(c) { c.enqueue(data.slice(0, 25).length ? Buffer.from(data.slice(0, 25)) : null); c.close(); } }), { status: 200, headers: { etag: 'W/"weak"', "content-length": "50" } });
  const res2 = () => new Response(data, { status: 200 });
  let n = 0;
  const buf = await downloadResumable("https://x/f", {
    fetch: async (u, o) => {
      n++;
      const h = new Headers(o.headers);
      if (h.has("range")) sawRange = true;
      return n === 1 ? res1() : res2();
    },
    retries: 3, baseDelayMs: 1, maxDelayMs: 2,
  });
  assert.equal(Buffer.from(buf).toString(), data);
  assert.equal(sawRange, false, "must not send Range without a strong validator");
});

test("downloadResumable: zero-byte body reports one 100% progress event (DL-3)", async () => {
  const events = [];
  const out = await downloadResumable("https://x/f", {
    fetch: async () => new Response(null, { status: 200, headers: { "content-length": "0" } }),
    onProgress: (p) => events.push({ ...p }),
  });
  assert.equal(out.length, 0);
  assert.deepEqual(events, [{ loaded: 0, total: 0, percent: 100 }]);
});

test("downloadResumable: caller maxDelayMs caps a hostile Retry-After (DL-4)", async () => {
  let waits = [];
  let n = 0;
  const mk = () => new Response("no", { status: 429, headers: { "retry-after": "2" } });
  await assert.rejects(
    downloadResumable("https://x/f", {
      fetch: async () => { n++; return mk(); },
      retries: 1, baseDelayMs: 1, maxDelayMs: 50,
      onRetry: (e, a, d) => waits.push(d),
    }),
    (e) => e.status === 429,
  );
  assert.ok(waits.length === 1 && waits[0] <= 50, `delay ${waits[0]} must be capped by maxDelayMs`);
});

test("serializeMultipart: a Blob containing the boundary fails loud, never forges fields (PR-1)", async () => {
  const { wrapUploadBody } = require("../../src/streams/progress");
  // Pin crypto so the boundary is a known value, then make the Blob contain it.
  // Node 20+ defines globalThis.crypto as a getter WITHOUT a setter — assigning
  // it silently no-ops, so mutate the inner webcrypto object instead. Node 18
  // has no global crypto at all: create one (randomValues reads it live).
  const stubFn = (arr) => { arr.fill(0xab); return arr; };
  const hadCrypto = typeof globalThis.crypto !== "undefined";
  const realGetRandomValues = hadCrypto ? globalThis.crypto.getRandomValues : null;
  if (hadCrypto) globalThis.crypto.getRandomValues = stubFn;
  else globalThis.crypto = { getRandomValues: stubFn };
  try {
    const boundary = "reqkit-form-" + Buffer.alloc(8, 0xab).toString("hex");
    const form = new FormData();
    form.append("evil", new Blob([`x\r\n--${boundary}\r\nContent-Disposition: form-data; name="injected"\r\n\r\n`]));
    form.append("real", "ok");
    await assert.rejects(
      async () => { await wrapUploadBody(form, () => {}); },
      (e) => /boundary/.test(e.message),
    );
  } finally {
    if (hadCrypto) globalThis.crypto.getRandomValues = realGetRandomValues;
    else delete globalThis.crypto;
  }
});

test("serializeMultipart: honest Blob values upload cleanly (PR-1 guard does not over-trigger)", async () => {
  const { wrapUploadBody } = require("../../src/streams/progress");
  const form = new FormData();
  form.append("f", new Blob(["hello world"]));
  const { body, total, contentType } = await wrapUploadBody(form, () => {});
  assert.ok(contentType.startsWith("multipart/form-data; boundary="));
  assert.equal(typeof total, "number");
  const buf = await new Response(body).arrayBuffer();
  const text = Buffer.from(buf).toString();
  assert.equal(total, buf.byteLength, "total must match the exact byte length");
  assert.ok(text.includes("hello world"));
  assert.ok(text.endsWith("--\r\n"));
});
