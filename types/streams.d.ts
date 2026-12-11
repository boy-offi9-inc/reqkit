// Stream readers, SSE, progress and resumable downloads — src/streams/

export interface DownloadProgress {
  loaded: number;
  total: number | null;
  percent: number | null;
}

export interface WithProgressOptions {
  /** Reject with BodyTooLargeError once more than this many bytes arrive. */
  maxBytes?: number;
  /** Cancels the read; rejects with the signal's reason. */
  signal?: AbortSignal;
}

export class BodyTooLargeError extends Error {
  name: "BodyTooLargeError";
  code: "EBODYTOOLARGE";
  maxBytes: number;
  constructor(maxBytes: number);
}

export function withProgress(
  response: Response,
  onProgress?: (progress: DownloadProgress) => void,
  opts?: WithProgressOptions
): Promise<Uint8Array>;

export interface UploadProgress {
  /** Bytes handed to the network so far. */
  loaded: number;
  /** Total bytes, when the body size is known up front (null for streams). */
  total: number | null;
  /** 0-100, clamped; null when `total` is null. */
  percent: number | null;
}

/**
 * Wraps a request body in a counting stream so upload progress can be
 * reported as fetch reads it out. FormData bodies are serialized to
 * multipart/form-data in memory (exact total; the returned contentType is
 * the multipart one). The caller must set `duplex: "half"` on the request
 * init.
 */
export function wrapUploadBody(
  body: string | URLSearchParams | ArrayBuffer | Uint8Array | Blob | ReadableStream<Uint8Array> | FormData,
  onProgress: (progress: UploadProgress) => void
): Promise<{ body: ReadableStream<Uint8Array>; total: number | null; contentType: string | null }>;

export interface DownloadResumableOptions {
  fetch?: typeof fetch;
  headers?: HeadersInit;
  /** Consecutive attempts without progress before giving up. Default 5. */
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onProgress?: (progress: DownloadProgress) => void;
  /**
   * Streams the body through instead of buffering it: called per chunk in
   * order with its byte offset (which restarts at 0 if the download itself
   * restarts). When set, the promise resolves with the byte count instead of
   * the bytes — that's how multi-GB downloads stay out of RAM.
   */
  onChunk?: (chunk: Uint8Array, info: { offset: number; loaded: number; total: number | null }) => void;
  /** Throws BodyTooLargeError past this many bytes. */
  maxBytes?: number;
  signal?: AbortSignal;
  onRetry?: (err: unknown, attempt: number, delayMs: number, info: { resumeFrom: number }) => void;
}

export function downloadResumable(url: string, opts?: DownloadResumableOptions): Promise<Uint8Array>;
export function downloadResumable(
  url: string,
  opts: DownloadResumableOptions & { onChunk: (chunk: Uint8Array, info: { offset: number; loaded: number; total: number | null }) => void }
): Promise<number>;

export type StreamSource = Response | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>;

export interface StreamOptions {
  signal?: AbortSignal;
  /**
   * Longest line (or, for readSSE, one event's data) in characters before throwing
   * `code: "LINE_TOO_LONG"` — protects against a server that never sends a newline.
   * Default 16 Mi (16 * 1024 * 1024); pass Infinity to disable.
   */
  maxLineLength?: number;
}

export interface SSEEvent {
  event: string;
  data: string;
  id: string;
  retry: number | undefined;
}

export function readLines(source: StreamSource, opts?: StreamOptions): AsyncGenerator<string, void, undefined>;
export function readNDJSON<T = unknown>(
  source: StreamSource,
  opts?: StreamOptions & { skipInvalid?: boolean }
): AsyncGenerator<T, void, undefined>;
export function readSSE(source: StreamSource, opts?: StreamOptions): AsyncGenerator<SSEEvent, void, undefined>;

export interface StreamSSEOptions {
  /** e.g. a createFetch() instance. Default: globalThis.fetch. */
  fetch?: typeof fetch;
  /** Default "GET". Only GET/HEAD reconnect unless `reconnect: true`. */
  method?: string;
  /** A function is re-evaluated before every (re)connect — handy for refreshing a token. */
  headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>);
  body?: BodyInit | null;
  signal?: AbortSignal;
  /** Resume from this id on the very first connect. */
  lastEventId?: string;
  /** Default: true for GET/HEAD, false otherwise. */
  reconnect?: boolean;
  /** Consecutive no-progress connection failures before giving up. Default 10 (Infinity = never). */
  retries?: number;
  /** Base reconnect delay; the server's `retry:` field overrides it. Default 1000. */
  reconnectDelayMs?: number;
  /** Cap on the exponential backoff. Default 30000. */
  maxDelayMs?: number;
  /** End the stream (no reconnect) after this event, e.g. `e => e.data === "[DONE]"`. */
  stopWhen?: (event: SSEEvent) => boolean;
  onOpen?: (info: { connections: number; lastEventId: string }) => void;
  onReconnect?: (info: {
    reason: "error" | "end" | "status";
    error?: unknown;
    status?: number;
    /** Consecutive reconnects without progress (at least 1). */
    attempt: number;
    delayMs: number;
    lastEventId: string;
  }) => void;
}

/** Auto-reconnecting SSE: resumes with Last-Event-ID, honors `retry:` and Retry-After. */
export function streamSSE(url: string, opts?: StreamSSEOptions): AsyncGenerator<SSEEvent, void, undefined>;
