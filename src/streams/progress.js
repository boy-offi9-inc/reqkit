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
 * known), Blob (total known), ReadableStream (total null). FormData is
 * REFUSED loudly — its byte length can't be counted without serializing it,
 * and a silently unreported upload reads as a working progress meter.
 *
 * The caller must set `duplex: "half"` on the request init (fetch requires
 * it once the body is a stream).
 *
 * @param {any} body
 * @param {(progress: { loaded: number, total: number | null, percent: number | null }) => void} onProgress
 * @returns {{ body: ReadableStream, total: number | null }}
 */
function wrapUploadBody(body, onProgress) {
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    throw new TypeError(
      "reqkit: onUploadProgress cannot count FormData bodies without serializing them. Build the request with an explicit string/ArrayBuffer/ReadableStream body, or leave onUploadProgress off for this request."
    );
  }

  let total = null;
  let source = null;
  if (typeof body === "string") {
    const bytes = new TextEncoder().encode(body);
    total = bytes.byteLength;
    source = [bytes];
  } else if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    const bytes = new TextEncoder().encode(body.toString());
    total = bytes.byteLength;
    source = [bytes];
  } else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    total = bytes.byteLength;
    source = [bytes];
  } else if (typeof Blob !== "undefined" && body instanceof Blob) {
    total = body.size;
    source = null; // streamed via body.stream() below
  } else if (body && typeof body.getReader === "function") {
    source = null; // streamed directly below
  } else {
    throw new TypeError(`reqkit: onUploadProgress does not support ${body === null ? "null" : typeof body} bodies.`);
  }

  let loaded = 0;
  const report = () => {
    onProgress({
      loaded,
      total,
      percent: total !== null && total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null,
    });
  };

  const upstream = source ? null : typeof Blob !== "undefined" && body instanceof Blob ? body.stream() : body;

  const stream = new ReadableStream({
    async start(controller) {
      if (source) {
        for (const chunk of source) {
          loaded += chunk.byteLength;
          controller.enqueue(chunk);
          report();
        }
        report(); // final event at 100% so callers see completion
        controller.close();
        return;
      }
      const reader = upstream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          loaded += value.byteLength;
          controller.enqueue(value);
          report();
        }
        report();
        controller.close();
      } catch (err) {
        try { controller.error(err); } catch { /* already errored */ }
      } finally {
        cancelQuietly(reader);
      }
    },
  });

  return { body: stream, total };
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

      if (onProgress) {
        onProgress({
          loaded,
          total,
          percent: total ? Math.min(100, Math.round((loaded / total) * 100)) : null,
        });
      }
    }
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

module.exports = { withProgress, BodyTooLargeError, wrapUploadBody };
