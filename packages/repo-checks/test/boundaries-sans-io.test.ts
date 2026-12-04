import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSansIo } from "#src/boundaries/sans-io.js";
import { CheckError } from "#src/report.js";
import { assertFails, assertPasses, materialise } from "./helpers.js";

const run = (name: string) => checkSansIo(materialise("boundaries", "sans-io", name));

test("clean core, kernel and emitted code pass, including the documented exceptions", () => {
  assertPasses(run("pass"));
});

test("B9 rejects a node: import and a bare built-in in core source", () => {
  assertFails(run("fail-b9-node-import"), ["B9"], "node:fs");
  assertFails(run("fail-b9-bare-builtin"), ["B9"], "path");
});

test("B9 rejects a node: import in kernel source outside cli.ts and the worker entry", () => {
  assertFails(run("fail-b9-kernel-node-import"), ["B9"], "node:path");
});

test("B10 rejects Date, also inside a template substitution", () => {
  assertFails(run("fail-b10-date"), ["B10"], "Date");
  assertFails(run("fail-b10-date-in-template"), ["B10"], "Date");
});

test("B10 rejects Math.random, also through a string", () => {
  assertFails(run("fail-b10-math-random"), ["B10"], "Math.random");
  assertFails(run("fail-b10-math-random-string"), ["B10"], "Math.random");
});

test("B10 rejects Intl, localeCompare, normalize, timers and WeakRef", () => {
  assertFails(run("fail-b10-intl"), ["B10"], "Intl");
  assertFails(run("fail-b10-locale-compare"), ["B10"], "localeCompare");
  assertFails(run("fail-b10-normalize"), ["B10"], "normalize");
  assertFails(run("fail-b10-set-timeout"), ["B10"], "setTimeout");
  assertFails(run("fail-b10-weakref"), ["B10"], "WeakRef");
});

test("B10 rejects a forbidden global reached through globalThis, by dot or by string", () => {
  assertFails(run("fail-b10-globalthis-string"), ["B10"], "globalThis");
  assertFails(run("fail-b10-globalthis-dot"), ["B10"], "fetch");
});

test("B10 applies to kernel source, and only ambient-guard.ts may name the globals", () => {
  assertFails(run("fail-b10-kernel-timer"), ["B10"], "setInterval");
  assertFails(run("fail-b10-kernel-cli-still-checked"), ["B10"], "Date");
});

test("B11 rejects Number(, parseInt( and Number.parseFloat( outside protocol/src/codec/numbers.ts", () => {
  assertFails(run("fail-b11-number-call"), ["B11"], "Number(");
  assertFails(run("fail-b11-parse-int"), ["B11"], "parseInt(");
  assertFails(run("fail-b11-parse-float-member"), ["B11"], "parseFloat(");
  assertFails(run("fail-b11-outside-numbers-file"), ["B11"], "Number(");
});

test("B12 rejects @ts-ignore, @ts-nocheck and declare global in core source", () => {
  assertFails(run("fail-b12-ts-ignore"), ["B12"], "@ts-ignore");
  assertFails(run("fail-b12-ts-nocheck"), ["B12"], "@ts-nocheck");
  assertFails(run("fail-b12-declare-global"), ["B12"], "declare global");
});

test("B13 rejects forbidden identifiers and node: imports in an MIT package's emitted JavaScript", () => {
  assertFails(run("fail-b13-emitted-process"), ["B8"], "emitted JavaScript");
  assertFails(run("fail-b13-emitted-date"), ["B10"], "emitted JavaScript");
  assertFails(run("fail-b13-emitted-node-import"), ["B7"], "emitted JavaScript");
});

test("B13 cannot run without a build, which is exit code 2", () => {
  assert.throws(() => run("cannot-run-no-dist"), CheckError);
});
