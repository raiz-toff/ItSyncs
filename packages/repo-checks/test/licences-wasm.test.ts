import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { checkLicences } from "#src/licences/index.js";
import { checkWasmFile, detectWasm, loadManifest } from "#src/licences/wasm.js";
import { assertFails, assertPasses, FIXTURES, materialise } from "./helpers.js";

const dir = (...p: string[]) => path.join(FIXTURES, "licences", "wasm", ...p);

test("files with no WASM in them are not detected", () => {
  const files = readdirSync(dir("pass"));
  assert.ok(files.length >= 4);
  for (const f of files) assert.deepEqual(detectWasm(readFileSync(dir("pass", f))), [], f);
});

const expectedReason: Record<string, RegExp> = {
  "raw.wasm": /begins with the WASM magic/,
  "base64-alignment-0.js": /base64/,
  "base64-alignment-1.js": /base64/,
  "base64-alignment-2.js": /base64/,
  "base64-lead-in.js": /base64/,
  "hex-plain.js": /hex or escaped bytes/,
  "hex-spaced.txt": /hex or escaped bytes/,
  "hex-0x-array.js": /hex or escaped bytes/,
  "escapes-x.js": /hex or escaped bytes/,
  "escapes-u.js": /hex or escaped bytes/,
  "escaped-asm.js": /escaped string/,
  "numeric-array.js": /numeric array/,
  "identifier.js": /WebAssembly identifier/,
};

test("every way of hiding a module header is detected, each for its own reason", () => {
  const files = readdirSync(dir("fail"));
  assert.deepEqual([...files].sort(), Object.keys(expectedReason).sort());
  for (const f of files) {
    const reasons = detectWasm(readFileSync(dir("fail", f)));
    assert.ok(
      reasons.some((r) => (expectedReason[f] as RegExp).test(r)),
      `${f}: ${reasons.join("; ")}`,
    );
  }
});

test("base64 of the header is found at all three byte alignments", () => {
  for (const pad of [0, 1, 2]) {
    const reasons = detectWasm(readFileSync(dir("fail", `base64-alignment-${pad}.js`)));
    assert.ok(
      reasons.some((r) => /base64/.test(r)),
      `alignment ${pad}`,
    );
  }
});

function manifestCase(name: string) {
  const root = materialise("licences", "wasm", `manifest-${name}`);
  const content = readFileSync(path.join(root, "pkg", "module.wasm"));
  return checkWasmFile(
    "pkg-x",
    "module.wasm",
    content,
    loadManifest(path.join(root, "licences", "wasm-manifest.json")),
    "pkg-x/module.wasm",
  );
}

test("a module with a complete, matching manifest entry passes", () => {
  assertPasses(manifestCase("pass"));
});

test("a module with no manifest entry fails", () => {
  assertFails(manifestCase("fail-no-entry"), ["wasm"], "no entry");
  assertFails(manifestCase("fail-other-package"), ["wasm"], "no entry");
});

test("a changed hash fails until the entry is reviewed again", () => {
  assertFails(manifestCase("fail-hash-changed"), ["wasm"], "differs from the manifest entry");
});

test("every statically linked component licence must pass the allow-list", () => {
  assertFails(manifestCase("fail-gpl-component"), ["wasm"], "libbar");
  assertFails(manifestCase("fail-no-components"), ["wasm"], "no statically linked components");
});

test("an entry needs the source repository and an exact revision", () => {
  assertFails(manifestCase("fail-no-revision"), ["wasm"], "exact sourceRevision");
  assertFails(manifestCase("fail-no-repository"), ["wasm"], "sourceRepository");
});

test("a workspace package holding WASM glue passes with an entry and fails without one", async () => {
  assertPasses(await checkLicences(materialise("licences", "wasm", "e2e-pass")));
  assertFails(
    await checkLicences(materialise("licences", "wasm", "e2e-fail-unlisted")),
    ["wasm"],
    "no entry",
  );
});
