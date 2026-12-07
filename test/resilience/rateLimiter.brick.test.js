const test = require("node:test");
const assert = require("node:assert/strict");
const { createRateLimiter } = require("../../src/resilience/rateLimiter");
const { parseResetMs } = require("../../src/internal/http");

test("rateLimiter: an absurd Retry-After cannot brick the limiter", async () => {
  const rl = createRateLimiter({ requests: 10, perMs: 1000 });
  rl.update({ status: 429, headers: new Headers({ "retry-after": "999999999999" }) });
  assert.ok(rl.blockedForMs <= 60000, `blocked for ${rl.blockedForMs}ms — old code: ~31 years`);
  rl.reset();
  const t0 = Date.now();
  await rl.acquire();
  assert.ok(Date.now() - t0 < 100, "acquire completes once the block is cleared");
});

test("parseResetMs: only plain decimal headers count as reset values", () => {
  assert.equal(parseResetMs("0x10"), null, "hex is not a wait time");
  assert.equal(parseResetMs("1e3"), null, "scientific notation is not a wait time");
  assert.equal(parseResetMs("30"), 30000);
  assert.equal(parseResetMs("30.5"), 30500);
  assert.equal(parseResetMs(""), null);
  assert.equal(parseResetMs("-5"), null);
});
