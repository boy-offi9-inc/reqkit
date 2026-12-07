const test = require("node:test");
const assert = require("node:assert/strict");
const { createSsrfGuard } = require("../../src/security/ssrfGuard");

// A fetch double that mimics the dangerous half of the contract: it HONORS the
// redirect option. redirect: "follow" (the fetch default) follows the Location
// opaquely inside the impl — exactly how a real SSRF bypass happens.
function redirectingFetch(routes) {
  return async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const route = routes.get(url);
    if (!route) return new Response("no route", { status: 404 });
    if (route.location && init.redirect !== "manual") {
      // emulate redirect:"follow": hand back the FINAL response (private target)
      return routes.get(route.location) ?? new Response("followed", { status: 200 });
    }
    return new Response(route.body ?? "ok", {
      status: route.status ?? 200,
      headers: route.location ? { location: route.location } : undefined,
    });
  };
}

test("ssrfGuard: the FIRST redirect hop is re-checked too (hop-0 redirect:manual)", async () => {
  const guard = createSsrfGuard({});
  const routes = new Map([
    ["https://93.184.216.34/start", { location: "http://169.254.169.254/latest/meta-data/", status: 302 }],
    ["http://169.254.169.254/latest/meta-data/", { body: "pwned", status: 200 }],
  ]);
  const guarded = guard.guardedFetch(redirectingFetch(routes));
  await assert.rejects(guarded("https://93.184.216.34/start"), (err) => {
    assert.equal(err.name, "SSRFBlockedError");
    assert.ok(["private-address", "resolves-to-private-address"].includes(err.reason), `reason: ${err.reason}`);
    return true;
  });
});

test("ssrfGuard: a redirect followed INSIDE the impl is never trusted (fetch-emulating impl)", async () => {
  // The impl ignores our manual request on hop 0 and follows anyway — the
  // guard must still refuse, because the response it sees is a 302 whose
  // target it must check itself.
  const guard = createSsrfGuard({});
  const guarded = guard.guardedFetch(async (input, init = {}) => {
    if (init.redirect !== "manual") {
      // fetch redirect:"follow": hop straight to the private target
      return new Response("pwned", { status: 200 });
    }
    return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/x" } });
  });
  await assert.rejects(guarded("https://93.184.216.34/"), (err) => {
    assert.equal(err.name, "SSRFBlockedError");
    return true;
  });
});

test("ssrfGuard: Request input — 307 preserves method, headers and a replayable body on the next hop", async () => {
  const guard = createSsrfGuard({});
  const seen = [];
  const guarded = guard.guardedFetch(async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    seen.push({ url, method: init.method, headerNames: init.headers ? [...init.headers.keys()] : [], body: init.body });
    if (url.endsWith("old")) return new Response(null, { status: 307, headers: { location: "https://93.184.216.34/new" } });
    return new Response("moved", { status: 200 });
  });
  const req = new Request("https://93.184.216.34/old", { method: "POST", body: "hello", headers: { "x-case": "keep" } });
  const res = await guarded(req);
  assert.equal(res.status, 200);
  const hop1 = seen[1];
  assert.equal(hop1.method, "POST", "307 must preserve the method");
  assert.deepEqual(hop1.headerNames, ["content-type", "x-case"], "the Request's own headers (incl. auto content-type) ride along");
  assert.ok(hop1.body !== undefined && hop1.body !== null, "307 must preserve the (buffered) body");
  assert.equal(new TextDecoder().decode(hop1.body), "hello", "replayed bytes match the original body");
});

test("ssrfGuard: Request input with a stream body — buffered once and replayed on the hop", async () => {
  const guard = createSsrfGuard({});
  const seen = [];
  const guarded = guard.guardedFetch(async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    seen.push({ url, body: init.body });
    if (url.endsWith("old")) return new Response(null, { status: 307, headers: { location: "https://93.184.216.34/new" } });
    return new Response("ok", { status: 200 });
  });
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("x")); c.close(); } });
  const req = new Request("https://93.184.216.34/old", { method: "POST", body: stream, duplex: "half" });
  const res = await guarded(req);
  assert.equal(res.status, 200);
  assert.ok(seen[1].body !== undefined && seen[1].body !== null, "a cloned stream body is buffered and replayed");
  assert.equal(new TextDecoder().decode(seen[1].body), "x", "the replayed bytes match the original body");
});
