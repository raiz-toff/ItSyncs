/**
 * A pulled folder move whose member's target path another held file occupies (rule 2a, FR-049,
 * owner decision of 2026-11-22; seeds 102 and 415, `no-quiescence`).
 *
 * That member is left out of the local move, as a single file's entry is: its binding stays at its
 * path marked `needsCurrent`, with a blocked item naming the occupied target. The other members
 * move and no group is left waiting.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, PresentedEntry, VaultPath } from "@obsidockd/protocol";
import { binding, C1, C2, fileId, hashOf, page, path, Rig, rev, seq, text } from "./harness.js";

const MEMBERS: readonly (readonly [FileId, VaultPath, VaultPath])[] = [
  [fileId("F1"), path("notes/a.md"), path("archive/a.md")],
  [fileId("F2"), path("notes/b.md"), path("archive/b.md")],
  [fileId("F3"), path("notes/c.md"), path("archive/c.md")],
];
const W = fileId("W");
const F2_TARGET = path("archive/b.md");

function folderEntry(at = 101): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(at),
    file: null,
    revisions: MEMBERS.map(([file, , to]) => ({
      file,
      revision: rev(`M${file}`),
      hash: hashOf(C1),
      size: text(C1).length,
      path: to,
      state: "live" as const,
      changes: ["path" as const],
      role: "current" as const,
    })),
    members: MEMBERS.map(([file, from, to]) => ({
      file,
      revision: rev(`M${file}`),
      fromPath: from,
      toPath: to,
    })),
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

function rigWith(extra: (rig: Rig) => void): Rig {
  const rig = new Rig();
  rig.seed(MEMBERS.map(([file, from]) => binding({ fileId: file, path: from })));
  for (const [, from] of MEMBERS) rig.vault.seedFile(from, text(C1));
  extra(rig);
  rig.boot();
  rig.input({ kind: "response", response: page(rig.counter(), [folderEntry()]) });
  rig.deliverEvents();
  return rig;
}

test("rule 2a (seeds 102, 415): a member whose target another held file occupies stays at its path as rule 2a says, and the other members move", () => {
  const rig = rigWith((r) => {
    r.seed([binding({ fileId: W, path: F2_TARGET, base: rev("RW") })]);
    r.vault.seedFile(F2_TARGET, text(C2));
  });
  assert.equal(rig.read(path("archive/a.md")), C1, "F1 moved");
  assert.equal(rig.read(path("archive/c.md")), C1, "F3 moved");
  assert.equal(rig.read(F2_TARGET), C2, "W's bytes stay where they are");
  assert.equal(rig.read(path("notes/b.md")), C1, "F2 stays at its path");
  const held = rig.bindingOf(fileId("F2"));
  assert.equal(held?.path, path("notes/b.md"));
  assert.equal(held?.needsCurrent, true);
  assert.equal(held?.pending, null);
  assert.deepEqual(
    rig
      .snapshot()
      .blocked.filter((b) => b.fileId === fileId("F2"))
      .map((b) => [b.path, b.reason, b.targetPath]),
    [[path("notes/b.md"), "local-obstacle", F2_TARGET]],
  );
  assert.deepEqual(rig.snapshot().intents, [], "no group is left waiting");
  assert.equal(rig.bindingOf(W)?.path, F2_TARGET);
});

test("near-miss: no target is occupied, so every member moves as before", () => {
  const rig = rigWith(() => {});
  for (const [file, from, to] of MEMBERS) {
    assert.equal(rig.read(from), null);
    assert.equal(rig.read(to), C1);
    assert.equal(rig.bindingOf(file)?.path, to);
  }
  assert.deepEqual(rig.snapshot().blocked, []);
  assert.deepEqual(rig.snapshot().intents, []);
});

test("near-miss: a target that holds only the member's own file bytes is not another file's", () => {
  const rig = rigWith((r) => r.vault.seedFile(F2_TARGET, text(C1)));
  assert.deepEqual(
    rig.snapshot().blocked.filter((b) => b.targetPath !== null),
    [],
    "no rule 2a item is recorded for bytes no other held file owns",
  );
  assert.equal(rig.read(path("archive/a.md")), C1);
  assert.equal(rig.read(path("archive/c.md")), C1);
});
