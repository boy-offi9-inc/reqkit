const { HTTPError } = require("../errors/HTTPError");
const { getOrigin } = require("../internal/http");

const MAX_LINK_HEADER_LENGTH = 64 * 1024;

/**
 * Parses an RFC 8288 `Link` header (GitHub, GitLab, WordPress... use it for
 * pagination) into `{ rel: url }`. Pass `base` to resolve relative URLs.
 *
 * ```js
 * parseLinkHeader('<https://api.x/items?page=2>; rel="next", <https://api.x/items?page=9>; rel="last"');
 * // { next: "https://api.x/items?page=2", last: "https://api.x/items?page=9" }
 * ```
 *
 * A link with several rels (`rel="next last"`) is listed under each; the first
 * link wins when a rel appears twice. Commas inside `<...>` are handled. Input
 * is treated as untrusted: headers over 64 KB are ignored and parsing is linear-time.
 *
 * @param {string | null | undefined} header
 * @param {string} [base]
 * @returns {Record<string, string>}
 */
function parseLinkHeader(header, base) {
  const links = {};
  // Link headers are server-controlled; real ones are a few hundred bytes (HTTP stacks cap headers at ~16 KB).
  if (!header || header.length > MAX_LINK_HEADER_LENGTH) return links;

  // <url> followed by any number of `; name` / `; name=token` / `; name="quoted, value"` params
  const linkRe = /<([^<>]*)>((?:\s*;\s*[^=;,<\s]+(?:\s*=\s*(?:"[^"]*"|[^;,<\s]*))?)*)/g;
  let match;
  while ((match = linkRe.exec(header)) !== null) {
    const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,]+))/i.exec(match[2]);
    if (!rel) continue;

    let url = match[1].trim();
    if (base) {
      try {
        url = new URL(url, base).href;
      } catch {
        // leave it as written
      }
    }
    for (const name of (rel[1] ?? rel[2]).toLowerCase().split(/\s+/).filter(Boolean)) {
      if (!(name in links)) links[name] = url;
    }
  }
  return links;
}

function stuckError(message) {
  return Object.assign(new Error(message), { code: "PAGINATE_STUCK" });
}

/**
 * Walks a paginated API page by page. You write `fetchPage(cursor, ctx)` —
 * it returns `{ items, next }`, where `next` is whatever identifies the next
 * page (a cursor token, an offset, a URL...) or `undefined`/`null` on the
 * last page — and you get an async iterator of pages.
 *
 * ```js
 * for await (const { items, index } of paginatePages(async (cursor) => {
 *   const r = await api.json("/users", { query: { cursor, limit: 100 } });
 *   return { items: r.data, next: r.next_cursor };
 * })) { ... }
 * ```
 *
 * A `next` that equals the cursor just used throws `code: "PAGINATE_STUCK"`
 * instead of looping forever.
 *
 * @template T
 * @param {(cursor: any, ctx: { index: number, signal?: AbortSignal }) => Promise<{ items: T[], next?: any }>} fetchPage
 * @param {object} [opts]
 * @param {any} [opts.start] - the cursor for the first page (default undefined)
 * @param {number} [opts.maxPages=Infinity]
 * @param {AbortSignal} [opts.signal]
 * @returns {AsyncGenerator<{ items: T[], index: number, cursor: any }>}
 */
async function* paginatePages(fetchPage, opts = {}) {
  const { start, maxPages = Infinity, signal } = opts;
  let cursor = start;
  let index = 0;
  // Cycle guard: `next === cursor` catches an immediate repeat, but an A->B->A
  // loop would page forever. Structurally-equal object cursors (e.g. a fresh
  // `{ offset: 0 }` every page) must count as the same cursor, so JSON-able
  // objects are keyed by content; anything else by identity. The seen set is
  // capped so a very long legitimate walk can't grow memory without bound.
  const seen = new Map();
  const MAX_SEEN = 10000;
  const cursorKey = (c) => {
    if (c !== null && typeof c === "object") {
      try {
        // Stringify BigInt values too — a cursor like { offset: 0n } used to
        // throw here and fall back to IDENTITY keying, so fresh-but-equal
        // cursors never matched and an A->A' loop paged forever.
        return `json:${JSON.stringify(c, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`;
      } catch { return c; } // circular/otherwise unstringifiable: identity keying
    }
    return c;
  };

  for (;;) {
    if (index >= maxPages) return;
    signal?.throwIfAborted?.();

    const key = cursorKey(cursor);
    const priorIndex = seen.get(key);
    if (priorIndex !== undefined) {
      throw stuckError(`paginate: cursor ${typeof cursor === "string" ? JSON.stringify(cursor.slice(0, 100)) : String(cursor)} was already used at page ${priorIndex} — the pagination is cycling, stopping instead of looping forever`);
    }
    seen.set(key, index);
    if (seen.size > MAX_SEEN) {
      const oldest = seen.keys().next().value;
      seen.delete(oldest);
    }

    const result = await fetchPage(cursor, { index, signal });
    if (!result || !Array.isArray(result.items)) {
      throw new TypeError("paginate: fetchPage must return { items: array, next?: cursor }");
    }
    yield { items: result.items, index, cursor };

    const next = result.next;
    if (next === undefined || next === null) return;
    if (next === cursor) {
      throw stuckError("paginate: `next` equals the cursor just used, so the page didn't advance — stopping to avoid an infinite loop");
    }
    cursor = next;
    index++;
  }
}

/**
 * Like `paginatePages`, but yields the items one by one. `maxItems` stops
 * early (mid-page) — and since nothing is fetched until you ask for it,
 * `break`-ing out of the loop never fetches a page you didn't need.
 *
 * ```js
 * for await (const user of paginate(fetchUsersPage, { maxItems: 250 })) { ... }
 * ```
 *
 * @template T
 * @param {(cursor: any, ctx: { index: number, signal?: AbortSignal }) => Promise<{ items: T[], next?: any }>} fetchPage
 * @param {object} [opts] - same as paginatePages, plus `maxItems`
 * @param {number} [opts.maxItems=Infinity]
 * @returns {AsyncGenerator<T>}
 */
async function* paginate(fetchPage, opts = {}) {
  const { maxItems = Infinity } = opts;
  if (maxItems <= 0) return;

  let count = 0;
  for await (const page of paginatePages(fetchPage, opts)) {
    for (const item of page.items) {
      yield item;
      if (++count >= maxItems) return;
    }
  }
}

function defaultGetItems(data) {
  if (Array.isArray(data)) return data;
  for (const key of ["items", "data", "results", "records"]) {
    if (data && Array.isArray(data[key])) return data[key];
  }
  throw new TypeError("paginateLinks: couldn't find the items array in the response — pass `getItems(data)`");
}

/**
 * Follows `Link: <...>; rel="next"` headers (GitHub-style) and yields the
 * items of every page. `request` is anything fetch-like — a `createFetch`
 * instance or plain `fetch` (a non-2xx response throws `HTTPError`).
 *
 * ```js
 * for await (const repo of paginateLinks(api, "/orgs/acme/repos?per_page=100")) { ... }
 * ```
 *
 * @param {(url: string, init?: object) => Promise<Response>} request
 * @param {string} url - the first page
 * @param {object} [opts]
 * @param {(data: any, response: Response) => any[]} [opts.getItems] - default: the body if it's an array, else its `items` / `data` / `results` / `records`
 * @param {number} [opts.maxPages=Infinity]
 * @param {number} [opts.maxItems=Infinity]
 * @param {AbortSignal} [opts.signal]
 * @param {object} [opts.init] - extra options passed to every `request`
 * @param {string[]} [opts.origins] - origins a `Link` may point to. Default: the origin of `url`
 *   (or of the `createFetch` instance's `baseUrl`). A `Link` to anywhere else throws
 *   `code: "PAGINATE_CROSS_ORIGIN"` — a server could otherwise steer your requests (and any
 *   credentials in `init`) to a third party. The check is skipped only when no origin can be determined.
 */

// Fallback combiner for runtimes without AbortSignal.any (Node <18.17, jsdom):
// one parent controller, each input signal's abort forwarded to it. Returns a
// dispose() — without it every page wires fresh listeners onto the same
// long-lived signals and a long crawl accumulates them (Node warns at 11).
function combineSignals(signals) {
  const controller = new AbortController();
  const forwards = [];
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason);
      return { signal: controller.signal, dispose: () => {} };
    }
    const forward = () => controller.abort(s.reason);
    s.addEventListener("abort", forward, { once: true });
    forwards.push([s, forward]);
  }
  return {
    signal: controller.signal,
    dispose: () => {
      for (const [s, forward] of forwards) s.removeEventListener("abort", forward);
    },
  };
}

async function* paginateLinks(request, url, opts = {}) {
  const { getItems = defaultGetItems, init = {}, signal } = opts;

  const allowed = new Set();
  // An explicit `origins` list is authoritative, INCLUDING an empty one —
  // `origins: []` means "no origins beyond the first page's own", not "skip
  // the check" (that would let a server steer credentialed requests anywhere).
  const originsProvided = opts.origins !== undefined;
  if (originsProvided) {
    // The first page's own origin stays allowed unless explicitly excluded —
    // an empty list means "nothing beyond where I started", not "skip the check".
    const selfOrigin = getOrigin(url) || getOrigin(request && request.baseUrl);
    if (selfOrigin) allowed.add(selfOrigin);
    for (const o of opts.origins) {
      const origin = getOrigin(o);
      if (origin) allowed.add(origin);
    }
  } else {
    const origin = getOrigin(url) || getOrigin(request && request.baseUrl) || getOrigin(globalThis.location && globalThis.location.href);
    if (origin) allowed.add(origin);
  }

  async function fetchPage(pageUrl) {
    // opts.signal must NOT clobber init.signal — combine them instead so
    // either one aborting stops pagination. AbortSignal.any needs Node
    // >=18.17 / non-jsdom runtimes; wire a manual combiner when missing.
    const signals = [init.signal, signal].filter(Boolean);
    let mergedSignal;
    let dispose = () => {};
    if (signals.length > 1) {
      const combined =
        typeof AbortSignal.any === "function"
          ? { signal: AbortSignal.any(signals), dispose: () => {} }
          : combineSignals(signals);
      mergedSignal = combined.signal;
      dispose = combined.dispose;
    } else {
      mergedSignal = signals[0];
    }
    let res;
    try {
      res = await request(pageUrl, { ...init, signal: mergedSignal });
    } finally {
      dispose();
    }
    if (!res.ok) throw new HTTPError(res, { method: init.method || "GET", url: pageUrl });
    const items = getItems(await res.json(), res);
    const next = parseLinkHeader(res.headers.get("link"), pageUrl).next;
    if (next && (allowed.size > 0 || originsProvided)) {
      const nextOrigin = getOrigin(next);
      if (nextOrigin !== null && !allowed.has(nextOrigin)) {
        throw Object.assign(
          new Error(`paginateLinks: refusing to follow a Link to another origin (${nextOrigin}). Pass { origins: [...] } if that's intended.`),
          { code: "PAGINATE_CROSS_ORIGIN" }
        );
      }
    }
    return { items, next };
  }

  yield* paginate(fetchPage, { ...opts, start: url });
}

module.exports = { paginate, paginatePages, paginateLinks, parseLinkHeader };
