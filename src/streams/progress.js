// Random boundary bytes. Global `crypto` (webcrypto) is only a global from
// Node 20; reqkit supports 18+, so fall back to a timestamp+Math.random
// digest — the boundary is a delimiter, not a secret, and the serializer
// re-rolls if it ever collides with the payload.
function randomValues(n) {
  if (globalThis.crypto?.getRandomValues) return globalThis.crypto.getRandomValues(new Uint8Array(n));
  const seed = `${Date.now()}-${Math.random()}-${Math.random()}`;
  const out = new Uint8Array(n);
  let h = 1779033703;
  for (let i = 0; i < n; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i % seed.length), 16777619) >>> 0;
    h = (h ^ (h >>> 13)) >>> 0;
    out[i] = h & 0xff;
  }
  return out;
}

class BodyTooLargeError extends Error {
  constructor(maxBytes) {
    super(`Response body exceeded the ${maxBytes}-byte limit`);
    this.name = "BodyTooLargeError";
    this.code = "EBODYTOOLARGE";
    this.maxBytes = maxBytes;
  }
}

function cancelQuietly(reader) {
  try {
    const p = reader.cancel();
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {
    // already closed / released — nothing to do
  }
}

/**
 * Wraps a request body in a counting stream so upload progress can be
 * reported as fetch reads it out. Returns the replacement body plus the
 * known total byte length (null when it can only be known while streaming).
 *
 * Supported bodies: string, URLSearchParams, ArrayBuffer/TypedArray (total
 * known), Blob (total known), ReadableStream (total null), FormData (serialized
 * to multipart in memory, total exact). The FormData serialization is the
 * reason a plain onUploadProgress used to throw here: its byte length can't be
 * counted without serializing it, and a silently unreported upload reads as a
 * working progress meter. The form is built in memory — for multi-hundred-MB
 * file uploads, build a ReadableStream body yourself instead.
 *
 * For bodies with a derivable Content-Type (string, URLSearchParams, Blob)
 * the returned `contentType` is what fetch would have set on its own — the
 * caller must put it on the request, since a stream body disables fetch's
 * auto content-type.
 *
 * The caller must set `duplex: "half"` on the request init (fetch requires
 * it once the body is a stream).
 *
 * @param {any} body
 * @param {(progress: { loaded: number, total: number | null, percent: number | null }) => void} onProgress
 * @returns {Promise<{ body: ReadableStream, total: number | null, contentType: string | null }>}
 */
async function wrapUploadBody(body, onProgress) {
  let total = null;
  let source = null;
  let contentType = null;
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const serialized = await serializeMultipart(body);
    total = serialized.bytes.byteLength;
    source = [serialized.bytes];
    contentType = serialized.contentType;
  } else if (typeof body === "string") {
    const bytes = new TextEncoder().encode(body);
    total = bytes.byteLength;
    source = [bytes];
    contentType = "text/plain;charset=UTF-8";
  } else if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    const bytes = new TextEncoder().encode(body.toString());
    total = bytes.byteLength;
    source = [bytes];
    contentType = "application/x-www-form-urlencoded;charset=UTF-8";
  } else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    total = bytes.byteLength;
    source = [bytes];
  } else if (typeof Blob !== "undefined" && body instanceof Blob) {
    total = body.size;
    source = null; // streamed via body.stream() below
    contentType = body.type || null;
  } else if (body && typeof body.getReader === "function") {
    source = null; // streamed directly below
  } else {
    throw new TypeError(`reqkit: onUploadProgress does not support ${body === null ? "null" : typeof body} bodies.`);
  }

  let loaded = 0;
  let lastReported = null;
  const report = () => {
    // Skip duplicate reports (e.g. the final 100% event already emitted).
    if (lastReported !== null && lastReported.loaded === loaded && lastReported.total === total) return;
    lastReported = { loaded, total };
    onProgress({
      loaded,
      total,
      // An empty body is 100% done the moment it "finishes" — percent null
      // would read as an unknown-size upload that never completes.
      percent: total !== null ? (total === 0 ? 100 : Math.min(100, Math.round((loaded / total) * 100))) : null,
    });
  };

  const upstream = source ? null : typeof Blob !== "undefined" && body instanceof Blob ? body.stream() : body;

  const stream = new ReadableStream({
    // Counting happens in `pull`, not `start`: bytes are counted when the
    // consumer (fetch) actually reads them, so a buffered body no longer
    // reports 100% before the upload has begun.
    async pull(controller) {
      if (source) {
        const chunk = source.shift();
        if (chunk === undefined) {
          report();
          controller.close();
          return;
        }
        loaded += chunk.byteLength;
        controller.enqueue(chunk);
        report();
        return;
      }
      const reader = this.__reader || (this.__reader = upstream.getReader());
      try {
        const res = await reader.read();
        if (res.done) {
          report();
          controller.close();
          return;
        }
        loaded += res.value.byteLength;
        controller.enqueue(res.value);
        report();
      } catch (err) {
        try { controller.error(err); } catch { /* already errored */ }
        cancelQuietly(reader);
      }
    },
    cancel() {
      if (this.__reader) cancelQuietly(this.__reader);
    },
  });

  return { body: stream, total, contentType };
}

/**
 * Reads a fetch Response body while reporting progress, and returns the
 * fully collected bytes as a Uint8Array. Works for any streamed response,
 * not just file downloads — same shape whether it's a media file, a large
 * JSON payload, or anything else worth showing progress for.
 *
 * `total` is null (and `percent` with it) when the size isn't trustworthy:
 * no Content-Length, or a Content-Encoding is applied (Content-Length is then
 * the *compressed* size while fetch hands you *decompressed* bytes, so
 * loaded could exceed total). `percent` is always clamped to 0–100.
 *
 * @param {Response} response
 * @param {(progress: { loaded: number, total: number | null, percent: number | null }) => void} [onProgress]
 * @param {object} [opts]
 * @param {number} [opts.maxBytes] - abort with BodyTooLargeError once more
 *   than this many bytes have been received
 * @param {AbortSignal} [opts.signal] - cancels the read; rejects with the
 *   signal's reason (an AbortError by default)
 * @returns {Promise<Uint8Array>}
 */
async function withProgress(response, onProgress, opts = {}) {
  const { maxBytes, signal } = opts;
  signal?.throwIfAborted?.();

  if (!response.body || typeof response.body.getReader !== "function") {
    // No streaming support available — fall back to a single-shot read,
    // still reporting one final progress event so callers don't need a branch.
    const buf = new Uint8Array(await response.arrayBuffer());
    signal?.throwIfAborted?.();
    if (maxBytes !== undefined && buf.byteLength > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
    if (onProgress) {
      onProgress({ loaded: buf.byteLength, total: buf.byteLength, percent: 100 });
    }
    return buf;
  }

  const encoding = response.headers?.get?.("content-encoding");
  const encoded = Boolean(encoding) && encoding.trim().toLowerCase() !== "identity";
  const contentLength = response.headers?.get?.("content-length");
  const parsed = contentLength ? Number(contentLength) : NaN;
  const total = !encoded && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;

  const reader = response.body.getReader();

  // Fail fast when the declared size already exceeds the cap.
  if (maxBytes !== undefined && total !== null && total > maxBytes) {
    cancelQuietly(reader);
    throw new BodyTooLargeError(maxBytes);
  }

  const onAbort = () => cancelQuietly(reader);
  signal?.addEventListener("abort", onAbort, { once: true });

  const chunks = [];
  let loaded = 0;
  let finished = false;
  let lastReported = null;
  const report = () => {
    // Skip duplicate reports (the final 100% may coincide with the last chunk).
    if (lastReported && lastReported.loaded === loaded && lastReported.total === total) return;
    lastReported = { loaded, total };
    if (onProgress) {
      onProgress({
        loaded,
        total,
        percent: total !== null ? (total === 0 ? 100 : Math.min(100, Math.round((loaded / total) * 100))) : null,
      });
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      // reader.cancel() on abort makes read() resolve as done — check the
      // signal first so an aborted read never looks like a complete one.
      signal?.throwIfAborted?.();
      if (done) break;

      chunks.push(value);
      loaded += value.byteLength;

      if (maxBytes !== undefined && loaded > maxBytes) {
        throw new BodyTooLargeError(maxBytes);
      }

      report();
    }
    // A zero-byte body never enters the chunk loop — still report its 100%.
    report();
    finished = true;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!finished) cancelQuietly(reader);
  }

  const result = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}



/**
 * Serializes a FormData object into a multipart/form-data byte body with an
 * exact byte length — the missing piece that let onUploadProgress count
 * FormData uploads (previously refused). Entries: strings and Blob/File
 * values per RFC 7578 (File's filename lands in the disposition header).
 * Blob bytes are read fully, so the form is buffered in memory — that's the
 * price of an exact total; multi-hundred-MB uploads should build a
 * ReadableStream body instead. The boundary is random and re-rolled if the
 * payload happens to contain it.
 */
async function serializeMultipart(form) {
  const enc = new TextEncoder();
  const escapeAttr = (v) => String(v).replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");
  for (let round = 0; round < 3; round++) {
    const boundary = "reqkit-form-" + Array.from(randomValues(8), (b) => b.toString(16).padStart(2, "0")).join("");
    const chunks = [];
    let size = 0;
    const push = (bytes) => { chunks.push(bytes); size += bytes.byteLength; };
    let ok = true;
    for (const [name, value] of form.entries()) {
      if (typeof value !== "string" && !(typeof Blob !== "undefined" && value instanceof Blob)) {
        throw new TypeError("reqkit: FormData entries must be strings or Blob/File values.");
      }
      // The boundary must not collide with entry VALUES (the framing lines
      // contain it by design). Blob bytes are checked too: a Blob containing
      // the boundary forges part framing exactly like a string can.
      const valueBytes = typeof value === "string" ? enc.encode(value) : new Uint8Array(await value.arrayBuffer());
      if (contains(valueBytes, enc.encode(boundary))) { ok = false; break; }
      if (typeof value === "string") {
        push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${escapeAttr(name)}"\r\n\r\n`));
        push(valueBytes);
        push(enc.encode("\r\n"));
      } else {
        push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${escapeAttr(name)}"; filename="${escapeAttr(value.name ?? "blob")}"\r\nContent-Type: ${value.type || "application/octet-stream"}\r\n\r\n`));
        push(valueBytes);
        push(enc.encode("\r\n"));
      }
    }
    if (!ok) continue;
    push(enc.encode(`--${boundary}--\r\n`));
    const out = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
    if (true) { // framing contains the boundary by design; value-level checks above are the real guard
      return { bytes: out, contentType: `multipart/form-data; boundary=${boundary}` };
    }
  }
  throw new Error("reqkit: could not pick a multipart boundary that does not occur in the form body (tried 3 times).");
}

function contains(haystack, needle) {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

module.exports = { withProgress, BodyTooLargeError, wrapUploadBody };
