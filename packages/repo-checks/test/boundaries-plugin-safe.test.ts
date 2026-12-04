import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkspacePackage } from "#src/boundaries/packages.js";
import {
  type AuditContext,
  auditListedFiles,
  checkPluginSafe,
  libSelected,
} from "#src/boundaries/plugin-safe.js";
import { assertFails, assertPasses, materialise } from "./helpers.js";

const run = (name: string) => checkPluginSafe(materialise("boundaries", "plugin-safe", name));

test("a plugin-safe package passes B5 to B8 and B14, including words in comments, strings and templates", () => {
  assertPasses(run("pass"));
});

test("B5 rejects a tsconfig without types: []", () => {
  assertFails(run("fail-b5-missing-types"), ["B5"], "types");
});

test("B5 rejects a lib that includes DOM", () => {
  assertFails(run("fail-b5-dom-lib"), ["B5"], "DOM");
});

test("B5 rejects a tsconfig that sets no lib, because the default includes DOM", () => {
  // The default lib also pulls DOM files into the program, so B6 reports them as well.
  assertFails(run("fail-b5-no-lib"), ["B5", "B6"], "lib must be set");
});

test("B5 rejects a package with no source tsconfig", () => {
  assertFails(run("fail-b5-no-tsconfig"), ["B5"], "missing");
});

test("B6 rejects a program that lists a file outside the allowed packages (real tsc run)", () => {
  assertFails(run("fail-b6-file-outside-package"), ["B6"], "outside the allowed packages");
});

const pkg = (name: string, dir: string, deps: Record<string, string> = {}): WorkspacePackage => ({
  dirName: name,
  dir,
  relDir: `packages/${name}`,
  name: `@fx/${name}`,
  license: "MIT",
  deps: { dependencies: deps, devDependencies: {}, peerDependencies: {}, optionalDependencies: {} },
});

function audit(files: string[]) {
  const lib = pkg("lib", "/r/packages/lib", { "@fx/protocol": "0.0.0", "left-pad": "1.0.0" });
  const ctx: AuditContext = {
    root: "/r",
    pkg: lib,
    packages: [
      lib,
      pkg("protocol", "/r/packages/protocol"),
      { ...pkg("server", "/r/packages/server"), license: "AGPL-3.0-only" },
    ],
    libs: ["ES2023"],
  };
  return auditListedFiles(files, ctx);
}

test("B6 accepts own files, allowed MIT packages, declared dependencies and selected lib files", () => {
  assertPasses(
    audit([
      "/r/packages/lib/src/index.ts",
      "/r/packages/protocol/dist/src/index.d.ts",
      "/r/node_modules/left-pad/index.d.ts",
      "/r/node_modules/@typescript/typescript-linux-x64/lib/lib.es2020.bigint.d.ts",
      "/r/node_modules/@typescript/typescript-linux-x64/lib/lib.decorators.d.ts",
    ]),
  );
});

test("B6 rejects @types/node", () => {
  assertFails(audit(["/r/node_modules/@types/node/index.d.ts"]), ["B6"], "@types/node");
});

test("B6 rejects an AGPL workspace package, an undeclared package and a DOM lib file", () => {
  assertFails(
    audit(["/r/packages/server/dist/src/index.d.ts"]),
    ["B6"],
    "outside the allowed packages",
  );
  assertFails(audit(["/r/node_modules/stranger/index.d.ts"]), ["B6"], "stranger");
  assertFails(
    audit(["/r/node_modules/@typescript/typescript-linux-x64/lib/lib.dom.d.ts"]),
    ["B6"],
    "lib.dom.d.ts",
  );
});

test("lib files are selected by the configured lib", () => {
  assert.equal(libSelected("lib.es5.d.ts", ["ES2023"]), true);
  assert.equal(libSelected("lib.es2023.array.d.ts", ["ES2023"]), true);
  assert.equal(libSelected("lib.es2024.d.ts", ["ES2023"]), false);
  assert.equal(libSelected("lib.dom.d.ts", ["ES2023"]), false);
  assert.equal(libSelected("lib.dom.d.ts", ["ES2023", "DOM"]), true);
  assert.equal(libSelected("lib.webworker.d.ts", ["ES2023"]), false);
  assert.equal(libSelected("lib.es2024.d.ts", ["ESNext"]), true);
});

test("B7 rejects node:fs", () => {
  assertFails(run("fail-b7-node-builtin"), ["B7"], "node:fs");
});

test("B7 rejects a bare Node built-in", () => {
  assertFails(run("fail-b7-bare-builtin"), ["B7"], "path");
});

test("B7 rejects electron", () => {
  assertFails(run("fail-b7-electron"), ["B7"], "electron");
});

test("B7 rejects a package listed only in devDependencies", () => {
  assertFails(run("fail-b7-dev-dependency"), ["B7"], "devDependencies");
});

test("B7 rejects a package that is not listed at all", () => {
  assertFails(run("fail-b7-undeclared"), ["B7"], "not listed");
});

test("B8 rejects process, globalThis and eval inside a template substitution", () => {
  assertFails(run("fail-b8-process"), ["B8"], "process");
  assertFails(run("fail-b8-globalthis"), ["B8"], "globalThis");
  assertFails(run("fail-b8-eval-in-template"), ["B8"], "eval");
});

test("B8 rejects .constructor, also through a string, and a non-literal import(", () => {
  assertFails(run("fail-b8-constructor"), ["B8"], ".constructor");
  assertFails(run("fail-b8-constructor-string"), ["B8"], ".constructor");
  assertFails(run("fail-b8-dynamic-import"), ["B8"], "import(");
});

test("B12 rejects declare of a value in MIT source", () => {
  assertFails(run("fail-b12-declare-value"), ["B12"], "declare const");
});

test("B14 rejects a triple-slash directive", () => {
  assertFails(run("fail-b14-triple-slash"), ["B14"], "triple-slash");
});
