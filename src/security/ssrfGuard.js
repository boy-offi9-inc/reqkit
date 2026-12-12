// SSRF guard: refuse requests whose target is a private, loopback, link-local
// or cloud-metadata address. Opt-in per `createFetch` instance via
// `ssrfGuard: true` (or an object of options). The guard checks
//
//   1. the URL scheme (only http/https),
//   2. literal IP hosts (loopback, RFC 1918, link-local 169.254/16 incl.
//      cloud-metadata 169.254.169.254, 0.0.0.0, IPv6 loopback / unique-local /
//      link-local, IPv4-mapped IPv6),
//   3. resolved DNS addresses (Node only; where `node:dns` is unavailable the
//      literal checks above still apply), on EVERY hop,
//   4. every redirect hop — with the guard on, redirects are followed by
//      reqkit (`redirect: "manual"`) so a redirect cannot silently hop into an
//      internal network.
//
// The guard is OFF by default: it changes redirect semantics and can break
// legitimate localhost development. Turn it on for servers that fetch
// user-supplied URLs.

const DEFAULT_MAX_REDIRECTS = 5;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
]);

function isPrivateIPv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return false;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // RFC 1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10 (Tailscale etc.)
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function isPrivateIPv6(ip) {
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (lower === "::" || lower === "::1") return true;
  if (lower.startsWith("fe80")) return true; // link-local
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // unique-local
  // IPv4-mapped: ::ffff:a.b.c.d (dotted) or the hex form ::ffff:a00:1 that
  // WHATWG URL canonicalization can produce. Decode both.
  const dotted = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return isPrivateIPv4(dotted[1]);
  const hexGroups = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexGroups) {
    const hi = parseInt(hexGroups[1], 16);
    const lo = parseInt(hexGroups[2], 16);
    return isPrivateIPv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return false;
}

function isPrivateLiteral(host) {
  if (!host) return false;
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (BLOCKED_HOSTNAMES.has(bare)) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(bare)) return isPrivateIPv4(bare);
  if (bare.includes(":")) return isPrivateIPv6(bare);
  return false;
}

function isPublicIPv4Literal(host) {
  return /^\d+\.\d+\.\d+\.\d+$/.test(host) && !isPrivateIPv4(host);
}

async function resolveIps(hostname, lookup) {
  // Node only; any other runtime just gets the literal checks.
  // `lookup` is injectable (tests, custom resolvers); default is node:dns.
  try {
    if (!lookup) {
      const dns = await import("node:dns").then((m) => m.promises ?? m);
      lookup = dns.lookup;
    }
    const results = await lookup(hostname, { all: true, verbatim: true });
    return results.map((r) => r.address);
  } catch (err) {
    if (err && err.code === "ERR_MODULE_NOT_FOUND") return null; // no resolver available
    // Any other resolution failure (ENOTFOUND, EAI_AGAIN, ...) fails closed:
    // the caller sees the underlying error via the guard, never a silent pass.
    err.ssrfHostname = hostname;
    throw err;
  }
}

class SSRFBlockedError extends Error {
  constructor(reason, url) {
    super(`reqkit ssrfGuard: blocked request to ${url} (${reason})`);
    this.name = "SSRFBlockedError";
    this.code = "SSRF_BLOCKED";
    this.reason = reason;
    this.url = url;
  }
}

function createSsrfGuard(opts = {}) {
  const {
    allowPrivate = false, // master bypass for dev environments
    allowHosts = [], // exact hostnames to allow even if private (e.g. "localhost" in dev)
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    lookup, // injectable resolver (node:dns by default) — tests use it to simulate rebinding
  } = opts;
  const allowed = new Set(allowHosts.map((h) => String(h).toLowerCase()));

  function assertUrlAllowed(urlStr) {
    let url;
    try {
      url = new URL(urlStr);
    } catch {
      throw new SSRFBlockedError("unparseable-url", urlStr);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new SSRFBlockedError(`scheme-${url.protocol.replace(":", "")}`, urlStr);
    }
    const host = url.hostname.toLowerCase();
    if (allowed.has(host) || allowPrivate) return;
    if (isPrivateLiteral(host)) {
      throw new SSRFBlockedError("private-address", urlStr);
    }
    return { url, host };
  }

  async function assertResolvableAllowed(urlStr) {
    const checked = assertUrlAllowed(urlStr);
    if (!checked || allowPrivate) return;
    const { host } = checked;

    // A public IPv4 literal doesn't need DNS; hostnames and IPv6 do.
    if (!isPublicIPv4Literal(host)) {
      const ips = await resolveIps(host, lookup);
      if (ips && ips.length > 0) {
        for (const ip of ips) {
          if (isPrivateLiteral(ip)) {
            throw new SSRFBlockedError("resolves-to-private-address", urlStr);
          }
        }
      }
    }
  }

// Resolve once, connect to the checked IP. This closes the DNS-rebinding
// TOCTOU: a short-TTL attacker record can point the guard's resolver at a
// public IP and the connection's resolver at a private one — unless the
// connection itself reuses the addresses the guard just vetted. When the
// node transport is available, guardedFetch dials the checked IP directly
// (Host header and TLS SNI still name the original host); when it is not,
// the fetch fallback keeps the old two-resolution behavior and the
// rebinding window with it.
async function loadPinnedTransport() {
  try {
    const [http, https, stream, zlib] = await Promise.all([
      import("node:http"), import("node:https"), import("node:stream"), import("node:zlib"),
    ]);
    const { Readable } = stream;
    // node:http(s) request → fetch Response, streaming the body through
    // Readable.toWeb so backpressure and aborts survive the boundary.
    function toResponse(res, url) {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
      }
      const webBody = res.method === undefined || (res.statusCode === 204 || res.statusCode === 304 || (res.statusCode >= 100 && res.statusCode < 200))
        ? undefined
        : Readable.toWeb(res);
      return new Response(webBody ?? null, { status: res.statusCode, headers });
    }
    function decompress(res, req) {
      const enc = String(res.headers["content-encoding"] || "").toLowerCase();
      if (enc === "gzip" || enc === "deflate" || enc === "br") {
        const mod = enc === "br" ? zlib.createBrotliDecompress : enc === "gzip" ? zlib.createGunzip : zlib.createInflate;
        return res.pipe(mod());
      }
      return res;
    }
    // One HTTP(S) exchange against a host whose DNS we have already vetted.
    // `ips` are the vetted addresses; the socket's lookup is pinned to them,
    // so whatever the system resolver would say at connect time is ignored.
    function requestOnce(urlStr, init, ips) {
      const url = new URL(urlStr);
      const isHttps = url.protocol === "https:";
      const mod = isHttps ? https : http;
      const family = ips[0].includes(":") ? 6 : 4;
      const headers = { ...(init.headers || {}) };
      if (!Object.keys(headers).some((h) => h.toLowerCase() === "host")) headers["host"] = url.host;
      let body = init.body;
      if (body !== undefined && body !== null && !(typeof body === "string") && !(body instanceof Uint8Array) && !Buffer.isBuffer(body)) {
        if (typeof body.arrayBuffer === "function") body = Buffer.from(new Uint8Array(body.arrayBuffer?.() ?? []));
      }
      if (body instanceof ArrayBuffer) body = Buffer.from(new Uint8Array(body));
      return new Promise((resolve, reject) => {
        const req = mod.request(
          {
            host: ips[0],
            family,
            port: url.port || (isHttps ? 443 : 80),
            path: url.pathname + url.search,
            method: init.method || "GET",
            headers,
            servername: isHttps ? url.hostname : undefined,
            // The pin: never consult the system resolver — dial a checked IP.
            lookup: (hostname, opts, cb) => cb(null, ips.map((a) => ({ address: a, family: a.includes(":") ? 6 : 4 }))),
          },
          (res) => {
            const response = toResponse(decompress(res, req), url);
            resolve(response);
          },
        );
        req.on("error", reject);
        // Abort must reach the socket, or a pending connect (e.g. an
        // unroutable vetted IP) outlives the caller and pins the loop.
        if (init.signal) {
          if (init.signal.aborted) req.destroy(new Error("aborted"));
          else init.signal.addEventListener("abort", () => req.destroy(new Error("aborted")), { once: true });
        }
        if (body === undefined || body === null) req.end();
        else if (typeof body === "string" || Buffer.isBuffer(body)) req.end(body);
        else reject(new TypeError("ssrfGuard pinned transport: unsupported body type"));
      });
    }
    return { requestOnce };
  } catch {
    return null; // no node transport (edge runtime) — caller falls back to fetch
  }
}


  function guardedFetch(fetchImpl) {
    // Resolved lazily once per guard instance; null = no node transport.
    let pinnedPromise;
    const pinned = () => (pinnedPromise ??= loadPinnedTransport());
    return async function guarded(input, init) {
      const firstUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      let currentUrl = firstUrl;
      let currentInit = init;
      // A Request input carries method/headers/body fetch would reuse on a
      // redirect. undici exposes Request.body only as a stream, so buffer it
      // once via a clone and replay the bytes on every subsequent hop (307/308
      // semantics; 301/302/303 already switch to GET and drop it below). A
      // body that can't be cloned (already consumed) is dropped, not guessed.
      if (input && typeof input === "object" && typeof input.url === "string" && typeof input.method === "string" && typeof input.clone === "function") {
        let capturedBody;
        if (input.body !== null) {
          try {
            capturedBody = await input.clone().arrayBuffer();
          } catch {
            capturedBody = undefined;
          }
        }
        currentInit = {
          ...(init || {}),
          method: input.method,
          headers: input.headers,
          ...(capturedBody !== undefined ? { body: capturedBody } : {}),
        };
      }
      const hopInit = () => ({ ...currentInit, redirect: "manual" });
      // ONE resolution per hop, shared by the vetting and the dial. The
      // rebinding window is only closed if the addresses the guard vetted
      // are the exact addresses the connection uses — resolving again after
      // the check just moves the TOCTOU hole one step later.
      const resolveAndVet = async (urlStr) => {
        const checked = assertUrlAllowed(urlStr);
        if (!checked || allowPrivate || isPublicIPv4Literal(checked.host)) return null;
        const ips = await resolveIps(checked.host, lookup);
        if (!ips || ips.length === 0) return null;
        for (const ip of ips) {
          if (isPrivateLiteral(ip)) throw new SSRFBlockedError("resolves-to-private-address", urlStr);
        }
        return ips;
      };
      for (let hop = 0; hop <= maxRedirects; hop++) {
        // Every hop, including the first, is forced to redirect: "manual" —
        // leaving the caller's init untouched on hop 0 let fetch follow the
        // redirect itself, bypassing this guard entirely.
        // Preferred path: the pinned node transport — dial the vetted IPs, so
        // a rebinding attacker's later DNS answer is never consulted.
        const ips = await resolveAndVet(currentUrl);
        let response;
        if (ips) {
          const transport = await pinned();
          response = transport
            ? await transport.requestOnce(currentUrl, hopInit(), ips)
            : await fetchImpl(hop === 0 ? input : currentUrl, hopInit());
        } else {
          response = await fetchImpl(hop === 0 ? input : currentUrl, hopInit());
        }
        const status = response.status;
        if (status !== 301 && status !== 302 && status !== 303 && status !== 307 && status !== 308) {
          return response;
        }
        const location = response.headers.get("location");
        // Consume the body of the redirect response so the socket is freed.
        try { await response.arrayBuffer(); } catch { /* ignore */ }
        if (!location) return response;
        if (hop === maxRedirects) {
          throw new SSRFBlockedError("too-many-redirects", currentUrl);
        }
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl).href;
        } catch {
          // Per the fetch spec: an unparseable Location is treated as no
          // redirect. Fails closed either way — no opaque hop happens.
          return response;
        }
        // Per the Fetch spec: 303 always becomes GET; 301/302 turn a POST into
        // GET (other methods are preserved). 307/308 keep method and body.
        const method = (currentInit?.method || "GET").toUpperCase();
        if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
          currentInit = { ...currentInit, method: "GET", body: undefined };
        }
        currentUrl = nextUrl;
        // No DNS here: the next hop is resolved + vetted + dialed from ONE
        // resolution at the top of the loop.
      }
      throw new SSRFBlockedError("too-many-redirects", firstUrl);
    };
  }

  return { assertUrlAllowed, assertResolvableAllowed, guardedFetch, SSRFBlockedError };
}

module.exports = { createSsrfGuard, SSRFBlockedError };
