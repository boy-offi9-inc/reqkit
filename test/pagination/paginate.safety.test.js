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
