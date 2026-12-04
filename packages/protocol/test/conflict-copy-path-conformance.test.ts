import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConflictCopyPathPolicy, RevisionId, VaultPath } from "#src/index.js";
import { revisionIdFromBytes } from "#src/index.js";
import {
  type ConflictCopyPathSubject,
  createHarness,
  failedKitCases,
  RevisionSuffixCopyPath,
  runConflictCopyPathConformance,
  ScriptedPathPolicy,
} from "#src/testing/index.js";

const path = (text: string): VaultPath => text as VaultPath;
const REV: RevisionId = revisionIdFromBytes(new Uint8Array(16).fill(7));
const paths = new ScriptedPathPolicy();

function run(make: () => ConflictCopyPathPolicy) {
  return runConflictCopyPathConformance(
    createHarness<ConflictCopyPathSubject>({
      make: () => ({ policy: make(), paths }),
      reopen: (subject) => subject,
    }),
  );
}

test("RevisionSuffixCopyPath passes the kit", async () => {
  const report = await run(() => new RevisionSuffixCopyPath());
  assert.equal(report.cases.length, 6);
});

test("the revision ID and the attempt number go before the extension", () => {
  const policy = new RevisionSuffixCopyPath();
  assert.equal(policy.candidate(path("a/note.md"), REV, 0), `a/note-${REV}.md`);
  assert.equal(policy.candidate(path("a/note.md"), REV, 3), `a/note-${REV}-3.md`);
  assert.equal(policy.candidate(path("a/note.md"), REV, 8), `note-${REV}-8.md`);
  assert.equal(policy.candidate(path(".hidden"), REV, 0), `.hidden-${REV}`);
  assert.equal(policy.candidate(path("README"), REV, 1), `README-${REV}-1`);
});

test("an attempt outside 0 to 15 is refused", () => {
  const policy = new RevisionSuffixCopyPath();
  for (const attempt of [-1, 16, 1.5]) {
    assert.throws(() => policy.candidate(path("a.md"), REV, attempt), RangeError);
  }
});

test("firstFree skips occupied candidates and leaves a blocked directory", () => {
  const policy = new RevisionSuffixCopyPath();
  const original = path("a/b/note.md");
  const first = policy.candidate(original, REV, 0);
  assert.equal(policy.firstFree(original, REV, [first], paths), policy.candidate(original, REV, 1));
  assert.equal(
    policy.firstFree(original, REV, [path("a/b")], paths),
    policy.candidate(original, REV, 8),
  );
});

test("the all-occupied mode reports every candidate as occupied", () => {
  const policy = new RevisionSuffixCopyPath({ allOccupied: true });
  assert.equal(policy.firstFree(path("a/b/note.md"), REV, [], paths), null);
});

class Faulty extends RevisionSuffixCopyPath {}

/** Each entry breaks one rule, and names a case that must catch it. */
const FAULTS: readonly { name: string; make: () => ConflictCopyPathPolicy; caughtBy: string }[] = [
  {
    name: "never leaves the original directory",
    make: () =>
      new (class extends Faulty {
        override candidate(original: VaultPath, rev: RevisionId, attempt: number): VaultPath {
          const slash = original.lastIndexOf("/");
          const name = super.candidate(path(original.slice(slash + 1)), rev, attempt);
          return path(`${original.slice(0, slash + 1)}${name}`);
        }
      })(),
    caughtBy: "a live file at the original's directory path leaves attempt 8 onward free",
  },
  {
    name: "gives two attempts the same path",
    make: () =>
      new (class extends Faulty {
        override candidate(original: VaultPath, rev: RevisionId, attempt: number): VaultPath {
          return super.candidate(original, rev, attempt === 3 ? 2 : attempt);
        }
      })(),
    caughtBy: "different attempts give different paths",
  },
  {
    name: "climbs one directory too few",
    make: () =>
      new (class extends Faulty {
        override candidate(original: VaultPath, rev: RevisionId, attempt: number): VaultPath {
          if (attempt !== 8) return super.candidate(original, rev, attempt);
          const seven = super.candidate(original, rev, 7);
          return path(seven.replace(`${rev}-7`, `${rev}-8`));
        }
      })(),
    caughtBy: "attempts follow the directory table",
  },
  {
    name: "does not reach the vault root on the last attempt",
    make: () =>
      new (class extends Faulty {
        override candidate(original: VaultPath, rev: RevisionId, attempt: number): VaultPath {
          if (attempt !== 15) return super.candidate(original, rev, attempt);
          const fourteen = super.candidate(original, rev, 14);
          return path(fourteen.replace(`${rev}-14`, `${rev}-15`));
        }
      })(),
    caughtBy: "attempts follow the directory table",
  },
  {
    name: "offers a candidate that escapes the vault",
    make: () =>
      new (class extends Faulty {
        override candidate(original: VaultPath, rev: RevisionId, attempt: number): VaultPath {
          const candidate = super.candidate(original, rev, attempt);
          return attempt === 15 ? path(`../${candidate}`) : candidate;
        }
      })(),
    caughtBy: "every candidate passes the path check and is inside the synced set",
  },
  {
    name: "offers the original path",
    make: () =>
      new (class extends Faulty {
        override candidate(original: VaultPath, rev: RevisionId, attempt: number): VaultPath {
          return attempt === 0 ? original : super.candidate(original, rev, attempt);
        }
      })(),
    caughtBy: "no candidate is the original path",
  },
  {
    name: "depends on how often it was called",
    make: () => {
      let calls = 0;
      return new (class extends Faulty {
        override candidate(original: VaultPath, rev: RevisionId, attempt: number): VaultPath {
          calls++;
          return path(`${super.candidate(original, rev, attempt)}${calls > 16 ? "x" : ""}`);
        }
      })();
    },
    caughtBy: "candidates are deterministic for the same arguments",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches a policy that ${fault.name}`, async () => {
    const failed = await failedKitCases(() => run(fault.make));
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
