import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { checkLicences } from "#src/licences/index.js";
import { ALLOWED_LICENCES, evaluateLicence } from "#src/licences/spdx.js";
import { CheckError } from "#src/report.js";
import { assertFails, assertPasses, makeTarball, materialise, tempDir } from "./helpers.js";

const run = (name: string) => checkLicences(materialise("licences", "spdx", name));

test("the allow-list is exactly the seven identifiers in the contract", () => {
  assert.deepEqual(
    [...ALLOWED_LICENCES],
    ["MIT", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Apache-2.0", "0BSD", "Unlicense"],
  );
});

const accepted = [
  "MIT",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "Apache-2.0",
  "0BSD",
  "Unlicense",
  "MIT OR Apache-2.0",
  "MIT OR GPL-3.0-only",
  "(MIT OR GPL-3.0-only)",
  "Apache-2.0 AND ISC",
  "(MIT AND (ISC OR GPL-2.0-only))",
  "GPL-3.0-only OR MIT",
  "MIT or Apache-2.0",
];
const rejected: [string | undefined | null | number, RegExp][] = [
  ["GPL-3.0-only", /copyleft/],
  ["AGPL-3.0-only", /copyleft/],
  ["LGPL-2.1", /copyleft/],
  ["MPL-2.0", /copyleft/],
  ["GPL-2.0-or-later", /copyleft/],
  ["CC-BY-4.0", /not on the allow-list/],
  ["BlueOak-1.0.0", /not on the allow-list/],
  ["mit", /not on the allow-list/],
  ["MIT+", /not on the allow-list/],
  ["Apache-2.0 WITH LLVM-exception", /exceptions/],
  ["MIT WITH Classpath-exception-2.0", /exceptions/],
  ["MIT AND GPL-3.0-only", /copyleft/],
  ["GPL-3.0-only OR MPL-2.0", /neither side/],
  ["MIT AND", /not a valid SPDX/],
  ["(MIT", /not a valid SPDX/],
  ["MIT OR", /not a valid SPDX/],
  ["MIT MIT", /not a valid SPDX/],
  ["", /missing or empty/],
  ["   ", /missing or empty/],
  [undefined, /missing or empty/],
  [null, /missing or empty/],
  [42, /missing or empty/],
  ["UNLICENSED", /UNLICENSED/],
  ["unlicensed", /UNLICENSED/],
  ["SEE LICENSE IN LICENSE.md", /SEE LICENSE/],
  ["SEE LICENCE IN LICENSE.md", /SEE LICEN/],
];

test("allowed identifiers and expressions pass", () => {
  for (const expr of accepted) assert.equal(evaluateLicence(expr).ok, true, expr);
});

test("everything else fails for the stated reason", () => {
  for (const [expr, reason] of rejected) {
    const r = evaluateLicence(expr);
    assert.equal(r.ok, false, String(expr));
    assert.match(r.reason, reason, String(expr));
  }
});

test("a scope with allowed licences passes, and a copyleft package outside the scope is ignored", async () => {
  assertPasses(await run("pass"));
});

test("a missing optional dependency is skipped", async () => {
  assertPasses(await run("pass-optional-dependency-absent"));
});

test("a copyleft package reached transitively fails", async () => {
  assertFails(await run("fail-transitive-copyleft"), ["licences"], "copyleft licence GPL-3.0-only");
});

test("a direct AGPL dependency fails", async () => {
  assertFails(await run("fail-direct-agpl"), ["licences"], "AGPL-3.0-only");
});

test("an OR whose sides both fail, an unlisted licence and a WITH exception fail", async () => {
  assertFails(await run("fail-lgpl-or-both-bad"), ["licences"], "neither side passes");
  assertFails(await run("fail-other-licence"), ["licences"], "CC-BY-4.0");
  assertFails(await run("fail-blue-oak"), ["licences"], "BlueOak-1.0.0");
  assertFails(await run("fail-with-exception"), ["licences"], "exceptions are not allowed");
});

test("an AND with one failing side fails", async () => {
  assertFails(await run("fail-and-one-bad"), ["licences"], "GPL-2.0-only");
});

test("a missing licence, UNLICENSED and SEE LICENSE IN fail", async () => {
  assertFails(await run("fail-missing-licence"), ["licences"], "missing or empty");
  assertFails(await run("fail-unlicensed"), ["licences"], "UNLICENSED");
  assertFails(await run("fail-see-license"), ["licences"], "SEE LICENSE");
});

test("a lockfile licence that differs from the installed package.json fails", async () => {
  assertFails(
    await run("fail-lock-differs-from-installed"),
    ["licences"],
    "differs from the installed",
  );
});

// A package that is in scope but not installed is fetched by its lockfile integrity hash.
function uninstalled(
  licence: string,
  tamper = false,
): { root: string; fetched: string[]; fetch: (u: string) => Promise<Uint8Array> } {
  const root = tempDir();
  const w = (rel: string, text: string): void => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  };
  const tarball = makeTarball({
    "package/package.json": JSON.stringify({ name: "far", version: "1.0.0", license: licence }),
    "package/index.js": "module.exports = 1;\n",
  });
  const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  w("package.json", JSON.stringify({ name: "fixture", private: true, workspaces: ["packages/*"] }));
  w(
    "packages/plugin/package.json",
    JSON.stringify({
      name: "@fx/plugin",
      version: "1.0.0",
      license: "MIT",
      dependencies: { far: "1.0.0" },
    }),
  );
  w(
    "package-lock.json",
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { workspaces: ["packages/*"] },
        "packages/plugin": {
          name: "@fx/plugin",
          version: "1.0.0",
          license: "MIT",
          dependencies: { far: "1.0.0" },
        },
        "node_modules/far": {
          version: "1.0.0",
          license: licence,
          resolved: "https://registry.example.test/far.tgz",
          integrity,
        },
      },
    }),
  );
  w("licences/wasm-manifest.json", '{ "entries": [] }');
  const fetched: string[] = [];
  return {
    root,
    fetched,
    fetch: async (url) => {
      fetched.push(url);
      return tamper ? makeTarball({ "package/package.json": "{}" }) : tarball;
    },
  };
}

test("a package that is not installed is fetched by its integrity hash and passes", async () => {
  const u = uninstalled("ISC");
  assertPasses(await checkLicences(u.root, { fetchTarball: u.fetch }));
  assert.deepEqual(u.fetched, ["https://registry.example.test/far.tgz"]);
});

test("a fetched package with a copyleft licence fails", async () => {
  const u = uninstalled("GPL-3.0-only");
  assertFails(await checkLicences(u.root, { fetchTarball: u.fetch }), ["licences"], "copyleft");
});

test("a fetched tarball that does not match the integrity hash fails", async () => {
  const u = uninstalled("ISC", true);
  assertFails(await checkLicences(u.root, { fetchTarball: u.fetch }), ["licences"], "integrity");
});

test("a fetch error means the check cannot run", async () => {
  const u = uninstalled("ISC");
  await assert.rejects(
    checkLicences(u.root, {
      fetchTarball: async () => {
        throw new CheckError("offline");
      },
    }),
    CheckError,
  );
});
