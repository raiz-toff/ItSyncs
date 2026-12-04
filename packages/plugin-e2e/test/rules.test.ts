/**
 * The device's rules and the server's are the same, or the two would not agree on what clashes.
 * Both sides take one copy of `@obsidockd/sync-rules`, and each side is held to the golden vectors
 * of the path rules (specs/004-path-rules): a key that is stored must never change.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inFolder, isSkippable } from "@obsidockd/plugin";
import type { RevisionId, VaultPath } from "@obsidockd/protocol";
import { serverRules } from "@obsidockd/server-app";
import {
  ConflictCopyPaths,
  type CopyTime,
  KEY_RULES,
  localOnly,
  VaultPaths,
} from "@obsidockd/sync-rules";

interface Golden {
  readonly rules: { readonly version: number; readonly unicode: string };
  readonly keys: readonly { readonly path: string; readonly key: string }[];
  readonly same: readonly { readonly a: string; readonly b: string; readonly same: boolean }[];
  readonly accepted: readonly string[];
  readonly refused: readonly { readonly path: string; readonly reason: string }[];
  readonly ancestors: readonly {
    readonly ancestor: string;
    readonly descendant: string;
    readonly isAncestor: boolean;
  }[];
  readonly copies: readonly {
    readonly original: string;
    readonly revision: string;
    readonly attempt: number;
    readonly device?: string;
    readonly when?: CopyTime;
    readonly copy: string;
  }[];
}

const golden = JSON.parse(
  readFileSync(
    fileURLToPath(import.meta.resolve("@obsidockd/sync-rules/vectors/path-rules.json")),
    "utf8",
  ),
) as Golden;
const shown = (text: string): string => JSON.stringify(text.slice(0, 60));

test("the server and the plugin take one copy of the rules", () => {
  const here = createRequire(import.meta.url);
  const rulesOf = (name: string): string =>
    createRequire(here.resolve(`${name}/package.json`)).resolve("@obsidockd/sync-rules");
  assert.equal(rulesOf("@obsidockd/server-app"), rulesOf("@obsidockd/plugin"));
  assert.equal(rulesOf("@obsidockd/server-app"), here.resolve("@obsidockd/sync-rules"));
  const server = serverRules();
  assert.ok(server.paths instanceof VaultPaths, "the server's paths are the rules' own class");
  assert.ok(server.conflictCopyPaths instanceof ConflictCopyPaths);
  assert.deepEqual(golden.rules, KEY_RULES, "the vectors are of the rules both sides run");
  assert.ok(golden.keys.length >= 800 && golden.same.length >= 100, "the vectors are all there");
});

test("the server's rules on the golden vectors", () => {
  const { paths, conflictCopyPaths } = serverRules();
  for (const { path, key } of golden.keys) {
    assert.equal(paths.canonicalKey(path as VaultPath), key, `key of ${shown(path)}`);
  }
  for (const { a, b, same } of golden.same) {
    assert.equal(paths.sameKey(a as VaultPath, b as VaultPath), same, `${shown(a)} ${shown(b)}`);
  }
  for (const { ancestor, descendant, isAncestor } of golden.ancestors) {
    assert.equal(paths.isAncestor(ancestor as VaultPath, descendant as VaultPath), isAncestor);
  }
  for (const path of golden.accepted) {
    assert.deepEqual(paths.check(path as VaultPath), { ok: true }, shown(path));
    assert.equal(paths.inSyncedSet(path as VaultPath), true, shown(path));
  }
  for (const { path, reason } of golden.refused) {
    assert.deepEqual(paths.check(path as VaultPath), { ok: false, reason }, shown(path));
    assert.equal(paths.inSyncedSet(path as VaultPath), false);
  }
  // The port hands a copy's name no device and no time yet, so the server gives the plain name.
  const plain = golden.copies.filter((row) => row.device === undefined && row.when === undefined);
  assert.ok(plain.length >= 10, "copies named by the port alone are among the vectors");
  for (const { original, revision, attempt, copy } of plain) {
    assert.equal(
      conflictCopyPaths.candidate(original as VaultPath, revision as RevisionId, attempt),
      copy,
      `copy ${attempt} of ${shown(original)}`,
    );
  }
});

test("the plugin's rules on the golden vectors", () => {
  // The plugin shows its rules through its folder rule: a folder holds every path of its own key,
  // and every path below it.
  const key = new Map(golden.keys.map((row) => [row.path, row.key]));
  for (const { a, b, same } of golden.same) {
    const nested = a.includes("/") || b.includes("/");
    if (nested && !same) continue;
    assert.equal(inFolder(a, b), same, `${shown(a)} ${shown(b)}`);
    assert.equal(inFolder(b, a), same, `${shown(b)} ${shown(a)}`);
  }
  for (const [path, itsKey] of key) {
    assert.equal(inFolder(itsKey, path), true, `${shown(path)} is one file with its key`);
  }
  for (const { ancestor, descendant, isAncestor } of golden.ancestors) {
    if (isAncestor) assert.equal(inFolder(ancestor, descendant), true, shown(ancestor));
    // A path with folders above it is never the same file as a path without.
    else if (descendant.includes("/") && !ancestor.includes("/")) {
      assert.equal(inFolder(ancestor, descendant), false, shown(ancestor));
    }
  }
  for (const { path } of golden.refused) {
    assert.equal(isSkippable(path), false, `${shown(path)} is no path of a vault`);
  }
  // What stays on a device anyway (Office's lock files, Thumbs.db) needs no rule, so it is no
  // folder rule's either.
  const plain = golden.accepted.filter(
    (path) => !path.split("/").some((name) => name.startsWith(".")) && localOnly(path) === null,
  );
  assert.ok(plain.length >= 30);
  for (const path of plain) assert.equal(isSkippable(path), true, shown(path));
});

test("names that got another key under the real rules are one file on both sides", () => {
  const { paths } = serverRules();
  const pairs: readonly (readonly [string, string])[] = [
    ["Straße.md", "STRASSE.md"],
    ["İstanbul.md", "istanbul.md"],
    ["Diyarbakır.md", "DİYARBAKIR.md"],
    ["ΟΔΟΣ.md", "οδος.md"],
    ["ﬁle.md", "FILE.md"],
    ["❤\ufe0f.md", "❤.md"],
    ["पर्\u200dयटन.md", "पर्यटन.md"],
  ];
  for (const [a, b] of pairs) {
    assert.equal(paths.sameKey(a as VaultPath, b as VaultPath), true, `server: ${a} ${b}`);
    assert.equal(inFolder(a, b), true, `plugin: ${a} ${b}`);
  }
});
