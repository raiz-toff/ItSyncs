import { type RevisionId, revisionIdFromBytes, type VaultPath } from "../../ids.js";
import type { ConflictCopyPathPolicy, PathPolicy } from "../../ports/index.js";
import { type ConformanceHarness, type KitReport, runKit } from "./harness.js";

export interface ConflictCopyPathSubject {
  readonly policy: ConflictCopyPathPolicy;
  readonly paths: PathPolicy;
}

/**
 * FR-133: free when no live file has the candidate's canonical key and no live file's path is an
 * ancestor or descendant of it.
 */
export function isCopyPathFree(
  candidate: VaultPath,
  livePaths: readonly VaultPath[],
  paths: PathPolicy,
): boolean {
  return livePaths.every(
    (live) =>
      !paths.sameKey(live, candidate) &&
      !paths.isAncestor(live, candidate) &&
      !paths.isAncestor(candidate, live),
  );
}

const ATTEMPTS = 16;
const REVISION: RevisionId = revisionIdFromBytes(Uint8Array.from({ length: 16 }, (_, i) => i + 1));

const ORIGINALS = [
  "note.md",
  "archive.tar.gz",
  "README",
  ".hidden",
  "a/note.md",
  "a/b/note.md",
  "a/b/c/d/e/f/g/h/i/j/k/note.md",
] as unknown as readonly VaultPath[];

const NESTED = ORIGINALS.filter((path) => path.includes("/"));

function directoryOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function allCandidates(policy: ConflictCopyPathPolicy, original: VaultPath): VaultPath[] {
  return Array.from({ length: ATTEMPTS }, (_, attempt) =>
    policy.candidate(original, REVISION, attempt),
  );
}

/** Rules of table-h-interfaces section 2 and FR-133. */
export function runConflictCopyPathConformance(
  harness: ConformanceHarness<ConflictCopyPathSubject>,
): Promise<KitReport> {
  const { assert } = harness;
  return runKit(harness, "ConflictCopyPathPolicy", {
    "candidates are deterministic for the same arguments": async () => {
      const { policy } = await harness.make();
      const { policy: other } = await harness.make();
      for (const original of ORIGINALS) {
        const first = allCandidates(policy, original);
        assert.deepEqual(allCandidates(policy, original), first, `repeat for ${original}`);
        assert.deepEqual(allCandidates(other, original), first, `new instance for ${original}`);
      }
    },
    "different attempts give different paths": async () => {
      const { policy, paths } = await harness.make();
      for (const original of ORIGINALS) {
        const keys = allCandidates(policy, original).map((path) => paths.canonicalKey(path));
        assert.equal(new Set(keys).size, ATTEMPTS, `16 distinct candidates for ${original}`);
      }
    },
    "no candidate is the original path": async () => {
      const { policy, paths } = await harness.make();
      for (const original of ORIGINALS) {
        for (const candidate of allCandidates(policy, original)) {
          assert.equal(paths.sameKey(candidate, original), false, `${candidate} differs`);
        }
      }
    },
    "every candidate passes the path check and is inside the synced set": async () => {
      const { policy, paths } = await harness.make();
      for (const original of ORIGINALS) {
        for (const candidate of allCandidates(policy, original)) {
          assert.ok(paths.check(candidate).ok, `${candidate} passes the check`);
          assert.ok(paths.inSyncedSet(candidate), `${candidate} is in the synced set`);
        }
      }
    },
    "attempts follow the directory table": async () => {
      const { policy } = await harness.make();
      for (const original of ORIGINALS) {
        const candidates = allCandidates(policy, original);
        let expected = directoryOf(original);
        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
          if (attempt >= 8) expected = directoryOf(expected);
          if (attempt === 15) expected = "";
          const actual = directoryOf(candidates[attempt] as VaultPath);
          assert.equal(actual, expected, `directory of attempt ${attempt} for ${original}`);
        }
      }
    },
    "a live file at the original's directory path leaves attempt 8 onward free": async () => {
      const { policy, paths } = await harness.make();
      for (const original of NESTED) {
        const live = [directoryOf(original) as VaultPath];
        const candidates = allCandidates(policy, original);
        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
          const free = isCopyPathFree(candidates[attempt] as VaultPath, live, paths);
          assert.equal(free, attempt >= 8, `attempt ${attempt} for ${original}`);
        }
      }
    },
  });
}
