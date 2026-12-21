const test = require("node:test");
const assert = require("node:assert/strict");
const { paginate, paginateLinks } = require("../../src/pagination/paginate");

test("paginate: an A<->B cursor cycle throws instead of looping forever", async () => {
  let page = 0;
  const pages = ["B", "A"]; // start "A" -> next "B" -> next "A" -> ...
  await assert.rejects(
    (async () => {
      for await (const _ of paginate(async () => ({ items: [page], next: pages[page++ % 2] }), { start: "A" })) {
        /* consume */
      }
    })(),
    (err) => {
      assert.equal(err.code, "PAGINATE_STUCK");
      assert.match(err.message, /cycling/);
      return true;
    }
  );
});

test("paginateLinks: origins: [] blocks cross-origin Links instead of disabling the check", async () => {
  let n = 0;
  const request = async () => {
    n++;
    if (n === 1) {
      return new Response(JSON.stringify({ items: [1] }), {
        status: 200,
        headers: { link: '<https://evil.test/steal>; rel="next"' },
      });
    }
    return new Response(JSON.stringify({ items: [2] }), { status: 200 });
  };
  request.baseUrl = "https://api.test";
  await assert.rejects(
    (async () => {
      for await (const _ of paginateLinks(request, "https://api.test/list", { origins: [] })) { /* consume */ }
    })(),
    (err) => {
      assert.equal(err.code, "PAGINATE_CROSS_ORIGIN");
      return true;
    }
  );
});

test("paginateLinks: origins: [] still allows the starting origin", async () => {
  let n = 0;
  const request = async () => {
    n++;
    if (n === 1) {
      return new Response(JSON.stringify({ items: [1] }), {
        status: 200,
        headers: { link: '<https://api.test/page2>; rel="next"' },
      });
    }
    return new Response(JSON.stringify({ items: [2] }), { status: 200 });
  };
  const pages = [];
  for await (const items of paginateLinks(request, "https://api.test/list", { origins: [] })) pages.push(items);
  assert.deepEqual(pages, [1, 2]);
});

test("paginateLinks: opts.signal and init.signal combine instead of clobbering", async () => {
  const { EventEmitter } = require("node:events");
  const { AbortController } = globalThis;
  const initAc = new AbortController();
  const optsAc = new AbortController();
  const seen = [];
  const it = paginateLinks(
    async (url, init) => {
      seen.push(init.signal);
      // abort via the INIT signal: must cancel the request even though opts.signal exists
      initAc.abort();
      await new Promise((r) => setTimeout(r, 20));
      if (init.signal.aborted) { const e = new Error("aborted"); e.name = "AbortError"; throw e; }
      return { ok: true, status: 200, json: async () => ({ items: [1], headers: null }), headers: new Headers(), bodyUsed: true };
    },
    "http://x/list",
    { init: { signal: initAc.signal }, signal: optsAc.signal, getItems: (j) => j.items || [] },
  );
  await assert.rejects((async () => { for await (const _ of it) {} }), (e) => e.name === "AbortError" || e.name === "TimeoutError");
  assert.equal(seen.length, 1);
  assert.ok(seen[0] instanceof AbortSignal);
});

test("paginateLinks: signal merge falls back when AbortSignal.any is missing (Node <18.17 / jsdom)", async () => {
  const realAny = AbortSignal.any;
  // @ts-ignore
  delete AbortSignal.any;
  try {
    const ac = new AbortController();
    let aborted = false;
    const it = paginateLinks(
      async (url, init) => {
        ac.abort(new Error("stopped"));
        await new Promise((r) => setTimeout(r, 10));
        aborted = init.signal.aborted;
        if (init.signal.aborted) { const e = new Error("stopped"); e.name = "AbortError"; throw e; }
        return { ok: true, status: 200, json: async () => ({ items: [1] }), headers: new Headers() };
      },
      "http://x/list",
      { init: { signal: ac.signal }, signal: new AbortController().signal, getItems: (j) => j.items || [] },
    );
    await assert.rejects((async () => { for await (const _ of it) {} }));
    assert.equal(aborted, true);
  } finally {
    AbortSignal.any = realAny;
  }
});

test("paginateLinks: fallback combiner does not leak listeners across pages", async () => {
  const realAny = AbortSignal.any;
  // @ts-ignore
  delete AbortSignal.any;
  try {
    const ac = new AbortController();
    let pages = 0;
    const counts = [];
    const track = () => {
      const evts = (ac.signal.eventListeners ? null : null);
      // count via public API: internal listenerCount
      counts.push(require("node:events").getEventListeners ? null : null);
    };
    const it = paginateLinks(
      async (url, init) => {
        pages++;
        // probe the underlying EventEmitter listener count
        const listeners = ac.signal.aborted ? 0 : countAbortListeners(ac.signal);
        if (listeners !== null) counts.push(listeners);
        return { ok: true, status: 200, json: async () => ({ items: [1] }), headers: new Headers({ link: `<http://x/list?page=${pages + 1}>; rel="next"` }) };
      },
      "http://x/list",
      { init: { signal: ac.signal }, signal: new AbortController().signal, getItems: (j) => j.items || [] },
    );
    function countAbortListeners(sig) {
      // AbortSignal listeners live on a hidden EventTarget; use getEventListeners when available (Node)
      const { getEventListeners } = require("node:events");
      try { return getEventListeners(sig, "abort").length; } catch { return null; }
    }
    for await (const _ of it) { if (pages >= 3) break; }
    // after the fallback fix, listener count must not grow with pages
    const perPage = counts.filter((c) => c !== null);
    assert.ok(perPage.length >= 3, "expected at least 3 pages, got " + perPage.length);
    assert.equal(Math.max(...perPage), Math.min(...perPage), "listener count grew: " + perPage.join(","));
  } finally {
    AbortSignal.any = realAny;
  }
});
