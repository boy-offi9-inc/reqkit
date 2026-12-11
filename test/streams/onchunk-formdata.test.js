// Regression + feature tests for the v0.19 slice: streaming onChunk in
// downloadResumable, and FormData upload progress (multipart serialization).
// Written against behavior that did NOT exist before this slice — verified
// failing on the v0.18.0 tree before committing.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer } = require("../helpers/server");
const { downloadResumable } = require("../../src/streams/download");
const { wrapUploadBody } = require("../../src/streams/progress");
const { createFetch } = require("../../src/http/createFetch");

const FILE = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
const FAST = { baseDelayMs: 1, maxDelayMs: 2 };

// Same shape as download.test.js's fileServer (kept local so this file stands alone).
function fileServer({ etag = '"v1"', plan = () => ({}), supportRange = true } = {}) {
  return startServer((req, res, hit) => {
    const p = plan(hit);
    if (p.status) {
      res.statusCode = p.status;
      return res.end("err");
    }
    let start = 0;
    let status = 200;
    const range = /^bytes=(\d+)-$/.exec(req.headers.range || "");
    const ifRange = req.headers["if-range"];
    if (supportRange && range && (!ifRange || ifRange === etag)) {
      start = Number(range[1]);
      status = 206;
    }
    if (start >= FILE.length) {
      res.statusCode = 416;
      return res.end();
    }
    const body = FILE.subarray(start);
    res.statusCode = status;
    res.setHeader("etag", etag);
    res.setHeader("accept-ranges", "bytes");
    res.setHeader("content-length", body.length);
    if (status === 206) res.setHeader("content-range", `bytes ${start}-${FILE.length - 1}/${FILE.length}`);
    if (p.cutAfter !== undefined) {
      res.write(body.subarray(0, p.cutAfter));
      setTimeout(() => res.socket.destroy(), 5);
      return;
    }
    res.end(body);
  });
}

// --- onChunk: streaming instead of buffering ---

test("onChunk streams chunks in order and resolves with the byte count", async () => {
  const srv = await fileServer();
  try {
    const seen = [];
    const total = await downloadResumable(`${srv.url}/f`, {
      onChunk: (chunk, info) => seen.push({ chunk, info }),
    });
    assert.equal(typeof total, "number", "with onChunk the promise resolves with the byte count");
    assert.equal(total, FILE.length);
    // chunks cover the file exactly, in order, no gaps
    let expected = 0;
    let rebuilt = Buffer.concat(seen.map((s) => Buffer.from(s.chunk)));
    assert.ok(rebuilt.equals(FILE), "chunks stitched back equal the file");
    for (const s of seen) {
      assert.equal(s.info.offset, expected);
      expected += s.chunk.byteLength;
      assert.equal(s.info.loaded, expected);
    }
    assert.equal(expected, FILE.length);
  } finally {
    srv.close();
  }
});

test("onChunk survives a mid-body connection drop via Range resume", async () => {
  let hits = 0;
  const srv = await fileServer({ plan: () => (++hits === 1 ? { cutAfter: 1000 } : {}) });
  try {
    const seen = [];
    const total = await downloadResumable(`${srv.url}/f`, { ...FAST, onChunk: (c, i) => seen.push({ c, i }) });
    assert.equal(total, FILE.length);
    assert.ok(hits >= 2, "resumed after the cut");
    // offsets restart after the resume: first chunk(s) 0..1000, then resume at 1000
    const offsets = seen.map((s) => s.c && s.i.offset);
    assert.equal(offsets[0], 0);
    assert.ok(offsets.includes(1000), `a chunk starts at the resume offset (got ${offsets.join(",")})`);
    const rebuilt = Buffer.concat(seen.map((s) => Buffer.from(s.c)));
    assert.ok(rebuilt.equals(FILE), "stitched bytes equal the file despite the restart");
  } finally {
    srv.close();
  }
});

test("without onChunk the behavior is unchanged: full Uint8Array back", async () => {
  const srv = await fileServer();
  try {
    const out = await downloadResumable(`${srv.url}/f`);
    assert.ok(Buffer.from(out).equals(FILE));
  } finally {
    srv.close();
  }
});

test("maxBytes still fires in streaming mode", async () => {
  const srv = await fileServer();
  try {
    await assert.rejects(
      () => downloadResumable(`${srv.url}/f`, { onChunk: () => {}, maxBytes: 10 }),
      (e) => e.name === "BodyTooLargeError",
    );
  } finally {
    srv.close();
  }
});

// --- FormData upload progress ---

test("wrapUploadBody serializes FormData to multipart with an exact total", async () => {
  const form = new FormData();
  form.set("field", "plain text value");
  form.set("file", new Blob(["binary-bytes-0123456789"], { type: "text/plain" }), "notes.txt");
  const { body, total, contentType } = await wrapUploadBody(form, () => {});
  assert.match(contentType, /^multipart\/form-data; boundary=reqkit-form-[0-9a-f]+$/);
  const buf = Buffer.from(await new Response(body).arrayBuffer());
  // the boundary cost is counted: total matches the actual body length exactly
  assert.equal(total, buf.length, "total is the exact serialized size");
  const text = buf.toString("latin1");
  const boundary = contentType.split("boundary=")[1];
  assert.ok(text.includes(`Content-Disposition: form-data; name="field"`));
  assert.ok(text.includes(`filename="notes.txt"`));
  assert.ok(text.includes("Content-Type: text/plain"));
  assert.ok(text.includes("binary-bytes-0123456789"));
  assert.ok(text.includes(`--${boundary}--`), "closing boundary present");
  // every part is delimited by the boundary
  assert.equal(text.split(`--${boundary}`).length - 2, 2, "two parts");
});

test("multipart entries with a quote or newline in the name are escaped", async () => {
  const form = new FormData();
  form.set('we"ird\nname', "x");
  const { body, total, contentType } = await wrapUploadBody(form, () => {});
  const buf = Buffer.from(await new Response(body).arrayBuffer());
  assert.equal(total, buf.length);
  assert.ok(buf.toString("latin1").includes('name="we%22ird%0Aname"'));
});

test("createFetch reports upload progress for a FormData body end to end", async () => {
  const srv = await startServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const payload = JSON.stringify({ got: body.length, multipart: /^multipart\/form-data; boundary=/.test(req.headers["content-type"] || "") });
      res.setHeader("content-type", "application/json");
      res.setHeader("content-length", Buffer.byteLength(payload));
      res.end(payload);
    });
  });
  const events = [];
  const api = createFetch({ retries: 0, onUploadProgress: (p) => events.push(p) });
  try {
    const form = new FormData();
    form.set("a", "1".repeat(500));
    form.set("b", new Blob(["2".repeat(300)]));
    const res = await api(`${srv.url}/upload`, { method: "POST", body: form });
    const data = await res.json();
    assert.equal(data.multipart, true, "server saw the multipart content-type");
    assert.ok(events.length > 0, "progress events emitted");
    assert.equal(events[events.length - 1].loaded, events[events.length - 1].total, "final event: loaded === total");
    assert.equal(events[events.length - 1].percent, 100);
  } finally {
    srv.close();
  }
});
