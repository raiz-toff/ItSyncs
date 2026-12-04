import type { VaultPath } from "../../ids.js";
import type { PathPolicy } from "../../ports/index.js";
import { type ConformanceHarness, type KitReport, runKit } from "./harness.js";

/**
 * The vector file a path policy runs against. A real implementation must pass the shared golden
 * vectors owned by `path-canonicalization`, so the kit has no default set.
 */
export interface PathPolicyVectors {
  readonly name: string;
  readonly accepted: readonly string[];
  /** Paths that escape the vault, always rejected and never in the synced set. */
  readonly escapes: readonly string[];
  readonly keys: readonly { readonly path: string; readonly key: string }[];
  readonly sameKey: readonly { readonly a: string; readonly b: string; readonly same: boolean }[];
  readonly ancestors: readonly {
    readonly ancestor: string;
    readonly descendant: string;
    readonly isAncestor: boolean;
  }[];
  readonly inSyncedSet: readonly { readonly path: string; readonly inSet: boolean }[];
}

/** For a double that lower-cases ASCII alone, so every vector is ASCII. */
export const ASCII_PATH_VECTORS: PathPolicyVectors = {
  name: "ascii",
  accepted: [
    "a.md",
    "notes/a.md",
    "notes/sub",
    "Notes/Sub Folder/B-1_c.MD",
    ".hidden/file",
    "a.b/c.d.md",
  ],
  escapes: ["../a.md", "..", "notes/../../a.md", "notes/..", "/etc/passwd", "..\\a.md"],
  keys: [
    { path: "a.md", key: "a.md" },
    { path: "Notes/A.MD", key: "notes/a.md" },
    { path: "NOTES/Sub/File-1_X.Md", key: "notes/sub/file-1_x.md" },
    { path: "0123 ~!@#.TXT", key: "0123 ~!@#.txt" },
  ],
  sameKey: [
    { a: "a.md", b: "A.MD", same: true },
    { a: "Notes/a.md", b: "notes/A.md", same: true },
    { a: "a.md", b: "b.md", same: false },
    { a: "a/b.md", b: "a-b.md", same: false },
    { a: "a.md", b: "a.md ", same: false },
  ],
  ancestors: [
    { ancestor: "notes", descendant: "notes/a.md", isAncestor: true },
    { ancestor: "notes", descendant: "notes/sub/a.md", isAncestor: true },
    { ancestor: "NOTES", descendant: "notes/a.md", isAncestor: true },
    { ancestor: "Notes/SUB", descendant: "nOTES/sub/Deep/a.md", isAncestor: true },
    { ancestor: "notes/sub", descendant: "notes/subs/a.md", isAncestor: false },
    { ancestor: "sub", descendant: "notes/sub/a.md", isAncestor: false },
    { ancestor: "notes", descendant: "notesextra/a.md", isAncestor: false },
    { ancestor: "notes/a.md", descendant: "notes", isAncestor: false },
    { ancestor: "notes", descendant: "notes", isAncestor: false },
    { ancestor: "notes", descendant: "NOTES", isAncestor: false },
  ],
  inSyncedSet: [
    { path: "a.md", inSet: true },
    { path: "notes/a.md", inSet: true },
    { path: "../a.md", inSet: false },
  ],
};

function pool(vectors: PathPolicyVectors): VaultPath[] {
  const paths = new Set<string>([...vectors.accepted, ...vectors.escapes]);
  for (const vector of vectors.keys) paths.add(vector.path);
  for (const vector of vectors.sameKey) paths.add(vector.a).add(vector.b);
  for (const vector of vectors.ancestors) paths.add(vector.ancestor).add(vector.descendant);
  for (const vector of vectors.inSyncedSet) paths.add(vector.path);
  return [...paths] as VaultPath[];
}

function answers(policy: PathPolicy, paths: readonly VaultPath[]): unknown[] {
  return paths.map((path) => ({
    check: policy.check(path).ok,
    key: policy.canonicalKey(path),
    inSet: policy.inSyncedSet(path),
    pairs: paths.map((other) => [policy.sameKey(path, other), policy.isAncestor(path, other)]),
  }));
}

/** Rules of table-h-interfaces section 1, run against one vector file. */
export function runPathPolicyConformance(
  harness: ConformanceHarness<PathPolicy>,
  vectors: PathPolicyVectors,
): Promise<KitReport> {
  const { assert } = harness;
  const paths = pool(vectors);
  return runKit(harness, `PathPolicy (${vectors.name} vectors)`, {
    "every method is pure and deterministic": async () => {
      const policy = await harness.make();
      const first = answers(policy, paths);
      assert.deepEqual(answers(policy, paths), first, "a second pass gives the same answers");
      const other = await harness.make();
      assert.deepEqual(answers(other, paths), first, "another instance gives the same answers");
    },
    "accepted paths pass the check": async () => {
      const policy = await harness.make();
      for (const path of vectors.accepted) {
        assert.ok(policy.check(path as VaultPath).ok, `${path} is accepted`);
      }
    },
    "a path that escapes the vault is always rejected": async () => {
      const policy = await harness.make();
      for (const path of vectors.escapes) {
        const result = policy.check(path as VaultPath);
        assert.equal(result.ok, false, `${path} is rejected`);
        if (!result.ok) assert.ok(result.reason.length > 0, `${path} names a reason`);
        assert.equal(policy.inSyncedSet(path as VaultPath), false, `${path} is not synced`);
      }
    },
    "canonical keys match the vectors": async () => {
      const policy = await harness.make();
      for (const { path, key } of vectors.keys) {
        assert.equal(policy.canonicalKey(path as VaultPath), key, `key of ${path}`);
      }
    },
    "sameKey equals comparing canonical keys": async () => {
      const policy = await harness.make();
      for (const { a, b, same } of vectors.sameKey) {
        assert.equal(policy.sameKey(a as VaultPath, b as VaultPath), same, `${a} and ${b}`);
      }
      for (const a of paths) {
        for (const b of paths) {
          const keysMatch = policy.canonicalKey(a) === policy.canonicalKey(b);
          assert.equal(policy.sameKey(a, b), keysMatch, `sameKey(${a}, ${b})`);
        }
      }
    },
    "isAncestor matches the vectors and is false for equal paths": async () => {
      const policy = await harness.make();
      for (const { ancestor, descendant, isAncestor } of vectors.ancestors) {
        const actual = policy.isAncestor(ancestor as VaultPath, descendant as VaultPath);
        assert.equal(actual, isAncestor, `isAncestor(${ancestor}, ${descendant})`);
      }
      for (const path of paths) assert.equal(policy.isAncestor(path, path), false, path);
    },
    "isAncestor goes by the keys of the folders above a path": async () => {
      const policy = await harness.make();
      for (const descendant of paths) {
        const folders = new Set<string>();
        for (let at = descendant.indexOf("/"); at >= 0; at = descendant.indexOf("/", at + 1)) {
          folders.add(policy.canonicalKey(descendant.slice(0, at) as VaultPath));
        }
        for (const ancestor of paths) {
          const above = folders.has(policy.canonicalKey(ancestor));
          assert.equal(
            policy.isAncestor(ancestor, descendant),
            above,
            `isAncestor(${ancestor}, ${descendant})`,
          );
        }
      }
    },
    "isAncestor is transitive": async () => {
      const policy = await harness.make();
      for (const a of paths) {
        for (const b of paths) {
          if (!policy.isAncestor(a, b)) continue;
          for (const c of paths) {
            if (!policy.isAncestor(b, c)) continue;
            assert.ok(policy.isAncestor(a, c), `${a} is an ancestor of ${c} through ${b}`);
          }
        }
      }
      assert.ok(true, "the pool was walked");
    },
    "the synced set matches the vectors": async () => {
      const policy = await harness.make();
      for (const { path, inSet } of vectors.inSyncedSet) {
        assert.equal(policy.inSyncedSet(path as VaultPath), inSet, `inSyncedSet(${path})`);
      }
    },
  });
}
