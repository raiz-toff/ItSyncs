import assert from "node:assert/strict";
import { test } from "node:test";
import { revisionIdFromBytes, type VaultPath } from "@obsidockd/protocol";
import {
  isCopyPathFree,
  RevisionSuffixCopyPath,
  ScriptedPathPolicy,
} from "@obsidockd/protocol/testing";
import { SwitchableCopyPath } from "#src/models/switchable-copy-path.js";

const REV = revisionIdFromBytes(new Uint8Array(16).fill(7));
const PATHS = new ScriptedPathPolicy();
const ATTEMPTS = Array.from({ length: 16 }, (_, attempt) => attempt);
const path = (value: string) => value as VaultPath;

function candidates(policy: SwitchableCopyPath, original: VaultPath): VaultPath[] {
  return ATTEMPTS.map((attempt) => policy.candidate(original, REV, attempt));
}

test("free, it proposes exactly the revision-suffix candidates", () => {
  const policy = new SwitchableCopyPath();
  const double = new RevisionSuffixCopyPath();
  for (const original of [path("notes/a.md"), path("a/b/c.md"), path("top.md")]) {
    assert.deepEqual(
      candidates(policy, original),
      ATTEMPTS.map((attempt) => double.candidate(original, REV, attempt)),
    );
  }
});

test("occupied, no candidate is free while the file in conflict lives at the original", () => {
  const policy = new SwitchableCopyPath(true);
  for (const original of [path("notes/a.md"), path("a/b/c.md"), path("top.md")]) {
    const proposed = candidates(policy, original);
    assert.ok(proposed.every((candidate) => !isCopyPathFree(candidate, [original], PATHS)));
    // The first 8 stay in the original directory, and the last is at the vault root.
    assert.ok(proposed.slice(0, 8).every((candidate) => candidate === original));
    assert.ok(!proposed[15]?.includes("/"));
  }
});

test("occupied candidates are free with no live file there, so only the conflict blocks them", () => {
  const policy = new SwitchableCopyPath(true);
  assert.ok(candidates(policy, path("notes/a.md")).every((c) => isCopyPathFree(c, [], PATHS)));
});

test("a switch turns it occupied and free again, and the attempt stays checked", () => {
  const policy = new SwitchableCopyPath();
  policy.setOccupied(true);
  assert.equal(policy.occupied, true);
  assert.equal(policy.candidate(path("notes/a.md"), REV, 9), path("notes"));
  policy.setOccupied(false);
  assert.equal(
    policy.candidate(path("notes/a.md"), REV, 9),
    new RevisionSuffixCopyPath().candidate(path("notes/a.md"), REV, 9),
  );
  assert.throws(() => policy.candidate(path("notes/a.md"), REV, 16), RangeError);
});
