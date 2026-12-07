const test = require("node:test");
const assert = require("node:assert/strict");

test("CJS and ESM entry points expose exactly the same named exports", async () => {
  const cjs = require("../../src/index.js");
  const esm = await import("../../src/index.mjs");

  const cjsKeys = Object.keys(cjs).sort();
  const esmKeys = Object.keys(esm).filter((k) => k !== "default").sort();

  assert.deepEqual(esmKeys, cjsKeys);
  for (const key of cjsKeys) assert.equal(esm[key], cjs[key], `${key} differs between CJS and ESM`);
  assert.equal(esm.default, cjs);
});


test("every per-module subpath in package.json exports map exists and its ESM bundle loads with the CJS names", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const pkg = require("../../package.json");
  const root = path.join(__dirname, "..", "..");

  const subpaths = Object.keys(pkg.exports).filter((k) => k.startsWith("./") && !["./browser", "./package.json"].includes(k));
  assert.ok(subpaths.length >= 20, `expected the per-module exports map, got ${subpaths.length} subpaths`);

  for (const key of subpaths) {
    const entry = pkg.exports[key];
    // require condition: types file exists, CJS default resolves and exports match the generated types re-exports
    assert.equal(entry.require.types, `./types/subpaths/${key.slice(2)}.d.ts`, `${key} require types path`);
    assert.ok(fs.existsSync(path.join(root, entry.require.types)), `${key} require types missing on disk`);
    assert.ok(fs.existsSync(path.join(root, entry.import.types)), `${key} import types missing on disk`);
    const cjs = require(path.join(root, entry.require.default));
    const generated = fs.readFileSync(path.join(root, entry.require.types), "utf8");
    for (const name of Object.keys(cjs)) {
      assert.match(generated, new RegExp(`export \\{ ${name} \\}`), `${key}: generated types must re-export ${name}`);
    }
    // import condition: the subpath ESM bundle loads and carries the same names
    const esm = await import(path.join(root, entry.import.default));
    assert.deepEqual(Object.keys(esm).filter((k) => k !== "default").sort(), Object.keys(cjs).sort(), `${key} ESM/CJS export mismatch`);
  }
});
