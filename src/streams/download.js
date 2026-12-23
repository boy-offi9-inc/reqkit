const { HTTPError } = require("../errors/HTTPError");
const { BodyTooLargeError } = require("./progress");
const { normalizeError } = require("../errors/normalizeError");
const { getWaitMsFromHeaders } = require("../internal/http");
const { abortableSleep } = require("../internal/sleep");

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function parseContentRange(header) {
  // "bytes 100-199/1000" (total may be "*")
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(header || "").trim());
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === "*" ? null : Number(m[3]) };
}

function isRetryable(err) {
  if (err instanceof BodyTooLargeError) return false;
  if (err instanceof HTTPError) return RETRYABLE_STATUS.has(err.status);
  const n = normalizeError(err);
  if (n.isAborted) return false;
  return n.isNetworkError || n.isTimeout;
}

/**
 * Downloads a URL into memory and, if the connection drops mid-body, resumes
 * from where it stopped with an HTTP `Range` request instead of starting
 * over. Uses `If-Range` with the first response's strong ETag (or
 * Last-Modified) so a file that changed on the server is restarted rather
 * than stitched together wrongly. If the server ignores Range, it simply
 * restarts from zero.
 *
 * `retries` counts consecutive attempts *without progress* — a flaky link
 * that keeps making headway keeps going. Honors Retry-After on 429/503.
 *
 * Pass `onChunk(chunk, { offset, loaded, total })` to stream the body through
 * instead of buffering it: chunks are handed over in order as they arrive and
 * the promise resolves with the total byte count instead of the bytes. This
 * is how you download multi-GB files without holding them in RAM. If a
 * download restarts (416, If-Range mismatch), `offset` goes back to 0 —
 * write chunks at their offset and restarts stay correct.
 *
 * ```js
 * const bytes = await downloadResumable(url, {
 *   onProgress: ({ percent }) => console.log(percent),
 *   maxBytes: 200 * 1024 * 1024,
 * });
 * ```
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {typeof fetch} [opts.fetch=globalThis.fetch] - e.g. `createFetch(...)` or a mock
 * @param {HeadersInit} [opts.headers]
 * @param {number} [opts.retries=5]
 * @param {number} [opts.baseDelayMs=500]
 * @param {number} [opts.maxDelayMs=10000]
 * @param {(p: {loaded: number, total: number | null, percent: number | null}) => void} [opts.onProgress]
 * @param {(chunk: Uint8Array, info: {offset: number, loaded: number, total: number | null}) => void} [opts.onChunk]
 * @param {number} [opts.maxBytes] - throws BodyTooLargeError past this
 * @param {AbortSignal} [opts.signal]
 * @param {(err: any, attempt: number, delayMs: number, info: {resumeFrom: number}) => void} [opts.onRetry]
 * @returns {Promise<Uint8Array | number>} the bytes, or the byte count when `onChunk` is set
 */
async function downloadResumable(url, opts = {}) {
  const {
    fetch: fetchFn = globalThis.fetch,
    headers,
    retries = 5,
    baseDelayMs = 500,
    maxDelayMs = 10000,
    onProgress,
    onChunk,
    maxBytes,
    signal,
    onRetry,
  } = opts;

  const chunks = [];
  const buffering = !onChunk; // with onChunk the body streams through, nothing is held in memory
  let loaded = 0;
  let total = null;
  let validator = null;
  let attempt = 0; // consecutive attempts without progress
  let rangeRestarts = 0; // bounded: a server that keeps sending nonsense ranges

  const initialHeaders = new Headers(headers || undefined);
  if (initialHeaders.has("range")) {
    // Resumable download owns the Range header — a caller-supplied one would
    // collide with the resume offset and silently duplicate bytes into the
    // output. Refuse instead of producing corrupt data.
    throw new TypeError(
      "downloadResumable: a caller-supplied Range header would collide with the resume offsets this function manages. Pass a plain start via your own fetch if you need a fixed range."
    );
  }

  const report = () => {
    if (onProgress) {
      // A zero-byte body is 100% complete — same semantics as the upload path.
      onProgress({ loaded, total, percent: total !== null ? (total === 0 ? 100 : Math.min(100, Math.round((loaded / total) * 100))) : null });
    }
  };

  for (;;) {
    signal?.throwIfAborted?.();
    const loadedBefore = loaded;

    try {
      const reqHeaders = new Headers(headers || undefined);
      // Range offsets count encoded bytes, so ask for an uncompressed body.
      if (!reqHeaders.has("accept-encoding")) reqHeaders.set("accept-encoding", "identity");
      if (loaded > 0) {
        if (!validator) {
          // DL-2: no strong ETag / Last-Modified — an unvalidated Range could
          // stitch two different files together and still pass every offset
          // check. Restart from byte 0 instead of gambling.
          chunks.length = 0;
          loaded = 0;
        } else {
          reqHeaders.set("range", `bytes=${loaded}-`);
          reqHeaders.set("if-range", validator);
        }
      }

      const res = await fetchFn(url, { headers: reqHeaders, signal });

      if (res.status === 416 && loaded > 0) {
        // Our offset no longer fits the file — start over, without burning a retry.
        await res.body?.cancel?.().catch(() => {});
        chunks.length = 0;
        loaded = 0;
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw new HTTPError(res, { method: "GET", url });
      }

      const encoding = res.headers.get("content-encoding");
      const encoded = Boolean(encoding) && encoding.trim().toLowerCase() !== "identity";

      if (loaded > 0) {
        const range = res.status === 206 ? parseContentRange(res.headers.get("content-range")) : null;
        if (!range || range.start !== loaded || encoded) {
          // Server ignored Range, the file changed (If-Range failed), or the
          // bytes don't line up: discard the response and re-request — never
          // stream THIS body, its bytes start at the wrong offset. Bounded, so
          // a server that keeps sending nonsense ranges can't loop forever.
          await res.body?.cancel?.().catch(() => {});
          chunks.length = 0;
          loaded = 0;
          if (++rangeRestarts > 3) {
            throw new Error(`downloadResumable: the server keeps sending ranges that don't match the requested offset (gave up after ${rangeRestarts} restarts)`);
          }
          continue;
        }
      } else if (res.status === 206) {
        const range = parseContentRange(res.headers.get("content-range"));
        // A fresh download must start at byte 0 — a 206 that claims otherwise
        // would silently mis-align every byte we store.
        if (range && range.start !== 0) {
          await res.body?.cancel?.().catch(() => {});
          if (++rangeRestarts > 3) {
            throw new Error(`downloadResumable: the server keeps sending 206 responses that don't start at byte 0 (gave up after ${rangeRestarts} restarts)`);
          }
          continue;
        }
      }

      if (loaded === 0) {
        const range = res.status === 206 ? parseContentRange(res.headers.get("content-range")) : null;
        const length = Number(res.headers.get("content-length"));
        total = encoded ? null : range ? range.total : Number.isFinite(length) && res.headers.has("content-length") ? length : null;
        const etag = res.headers.get("etag");
        validator = etag && !etag.startsWith("W/") ? etag : res.headers.get("last-modified");
      }

      // DL-1: a resume response may reveal the true total even when the first
      // attempt couldn't (chunked body, no Content-Length). Without adopting
      // it, a truncated resume passes the incomplete check and returns a
      // silently short file as success.
      if (total === null && !encoded && loaded > 0) {
        const range = res.status === 206 ? parseContentRange(res.headers.get("content-range")) : null;
        if (range && typeof range.total === "number") {
          total = range.total;
        } else {
          const length = Number(res.headers.get("content-length"));
          if (res.headers.has("content-length") && Number.isFinite(length)) total = loaded + length;
        }
      }

      if (maxBytes !== undefined && total !== null && total > maxBytes) {
        await res.body?.cancel?.().catch(() => {});
        throw new BodyTooLargeError(maxBytes);
      }

      if (!res.body || typeof res.body.getReader !== "function") {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (maxBytes !== undefined && buf.byteLength > maxBytes) throw new BodyTooLargeError(maxBytes);
        if (buf.byteLength > 0) {
          // A zero-length body (204, content-length 0) reports via the DL-3
          // completion report below — an empty chunk event is just noise.
          if (buffering) chunks.push(buf);
          if (onChunk) onChunk(buf, { offset: loaded, loaded: loaded + buf.byteLength, total });
          loaded += buf.byteLength;
          total = total ?? loaded;
          report();
        }
      } else {
        const reader = res.body.getReader();
        const onAbort = () => reader.cancel(signal.reason).catch(() => {});
        signal?.addEventListener("abort", onAbort, { once: true });
        let finished = false;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            signal?.throwIfAborted?.();
            if (done) break;
            if (buffering) chunks.push(value);
            if (onChunk) onChunk(value, { offset: loaded, loaded: loaded + value.byteLength, total });
            loaded += value.byteLength;
            if (maxBytes !== undefined && loaded > maxBytes) throw new BodyTooLargeError(maxBytes);
            report();
          }
          finished = true;
        } finally {
          signal?.removeEventListener("abort", onAbort);
          if (!finished) reader.cancel().catch(() => {});
        }
      }

      // DL-3: a zero-byte body still reports its completion, like the upload
      // and withProgress paths do — no events at all is indistinguishable
      // from "progress broken".
      if (loaded === 0 && total === 0) report();

      if (total !== null && loaded < total) {
        // Stream ended early without an error (some servers just close the socket).
        throw Object.assign(new Error(`Incomplete download: got ${loaded} of ${total} bytes`), { code: "ECONNRESET" });
      }

      if (!buffering) return loaded; // streamed through — the caller owns the bytes
      const out = new Uint8Array(loaded);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out;
    } catch (err) {
      if (signal?.aborted) throw signal.reason ?? err;
      if (!isRetryable(err)) throw err;

      if (loaded > loadedBefore) {
        attempt = 0; // it made progress — doesn't count against the budget
        rangeRestarts = 0; // and it proved the server CAN speak Range properly
      }
      if (attempt >= retries) throw err;

      let delayMs = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
      if (err instanceof HTTPError) {
        const headerMs = getWaitMsFromHeaders(err.response && err.response.headers);
        if (headerMs !== null) delayMs = Math.min(headerMs, maxDelayMs);
      }
      attempt++;
      if (onRetry) onRetry(err, attempt, delayMs, { resumeFrom: loaded });
      await abortableSleep(delayMs, signal);
    }
  }
}

module.exports = { downloadResumable };
