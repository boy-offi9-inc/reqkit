#!/usr/bin/env node
// CI size gate: fail when a generated bundle grows past its budget.
//
// No size-limit dependency — the bundles are built by scripts/build-esm.js and
// we measure exactly what ships: raw bytes and gzip. Budgets are set with
// headroom over the current measurement; growing past one means either trim
// first (see the numbers `npm run size` prints) or raise the budget IN THE
// SAME COMMIT, with the new measurement cited in the commit message.
//
//   npm run size

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const root = path.join(__dirname, "..");

// gzip KiB budgets (checked against a FRESH build — CI builds right before this runs).
const BUDGETS = {
  "dist/reqkit.mjs": 55, // was 53; round-3 hunt fixes (abort forwarding, auth memo key, breaker fail-closed) measured 54.9
  "dist/retry.mjs": 8, // was 7; listener hygiene + snapshot cap/contract fixes measured 7.4
  "dist/create-fetch.mjs": 40, // was 38; body-phase abort + no-cache per call + progress fixes measured 39.2
  "dist/progress.mjs": 5, // was 4; multipart FormData serializer measured 4.5
  "dist/stream-sse.mjs": 10,
  "dist/paginate.mjs": 6,
  "dist/timeout.mjs": 2,
};

let failures = 0;
for (const [file, budgetKiB] of Object.entries(BUDGETS)) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) {
    console.error(`MISSING ${file} — run npm run build first`);
    failures++;
    continue;
  }
  const buf = fs.readFileSync(full);
  const gzipKiB = zlib.gzipSync(buf).length / 1024;
  const status = gzipKiB <= budgetKiB ? "ok  " : "OVER";
  console.log(`${status} ${file.padEnd(22)} gzip ${gzipKiB.toFixed(1)} kB / budget ${budgetKiB} kB (raw ${(buf.length / 1024).toFixed(1)} kB)`);
  if (gzipKiB > budgetKiB) failures++;
}

if (failures > 0) {
  console.error(`\n${failures} bundle(s) over budget — trim before shipping, or raise the budget in scripts/check-size.js in the same commit and cite the new measurement.`);
  process.exit(1);
}
console.log("\nall bundles within budget");
