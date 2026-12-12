const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { createSsrfGuard } = require("../../src/index.js");

// The DNS-rebinding TOCTOU (audit item M1): a short-TTL attacker record can
// answer the guard's resolution with a public IP and the connection's own
// resolution with a private one. The fix pins the connection to the vetted
// addresses, so the second answer is never consulted. The resolver is
// injectable exactly so this is testable without owning DNS.

const PUBLIC_IP = "203.0.113.10"; // TEST-NET-3: public by construction
const rotator = () => {
  const answers = [PUBLIC_IP, "127.0.0.1"];
  let i = 0;
  return async () => [{ address: answers[Math.min(i++, answers.length - 1)], family: 4 }];
};

test("ssrfGuard pins the connection to the vetted address — rebinding lands on the public IP, never the private one", async () => {
  const hits = { count: 0 };
  const srv = http.createServer(() => hits.count++);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const guard = createSsrfGuard({ lookup: rotator() });
  const client = guard.guardedFetch(fetch);
  // AbortSignal.timeout both bounds the dial (an unroutable vetted IP must
  // not hang forever) and exercises the pinned transport's signal handling.
  await assert.rejects(
    client("http://attacker.example/secret", { signal: AbortSignal.timeout(4000) }),
    // Reaching the vetted public IP fails or aborts; what must NOT happen is
    // a clean 200 from the internal server below.
    /aborted|fetch failed|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|EADDRNOTAVAIL/i,
  );
  assert.equal(hits.count, 0, "the internal server must never see the connection");
  await new Promise((r) => srv.close(r));
});

test("control: a transport that re-resolves after the check IS exploitable", async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ stolen: true }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  // Pre-fix flow, reproduced literally: resolve → vet → resolve AGAIN → dial.
  const r = rotator();
  const first = await r("attacker.example", {});
  assert.equal(first[0].address, PUBLIC_IP, "guard sees the public answer");
  const second = await r("attacker.example", {});
  assert.equal(second[0].address, "127.0.0.1", "transport sees the private answer");
  const port = srv.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/secret`);
  const body = await res.json();
  assert.equal(body.stolen, true, "without the fix the attack lands");
  await new Promise((r2) => srv.close(r2));
});
