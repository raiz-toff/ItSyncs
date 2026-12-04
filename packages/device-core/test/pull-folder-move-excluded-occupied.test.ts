/**
 * Seed 4896 (device C, 136 actions): a pulled folder move takes the members into a folder the rules
 * exclude (decision H), and at one member's target stands a file of the user's that the device never
 * records, because the path is outside the synced set. The member waited in a group for a create
 * that never comes, so the device never settled. It stays at its path as a single file's entry does
 * (rule 2a, FR-049): marked needsCurrent, with a blocked item naming the occupied target.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, PresentedEntry, VaultPath } from "@obsidockd/protocol";
import { binding, C1, C2, fileId, hashOf, page, path, Rig, rev, seq, text } from "./harness.js";

const F1 = fileId("F1");
const F2 = fileId("F2");
const TARGET = path("archive/b.md");
const MEMBERS: readonly (readonly [FileId, VaultPath, VaultPath])[] = [
  [F1, path("notes/a.md"), path("archive/a.md")],
  [F2, path("notes/b.md"), TARGET],
];

function folderEntry(): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(101),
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

function rigWith(excluded: string[], atTarget: string): Rig {
  const rig = new Rig({ capabilities: { rules: { excludedFolders: excluded.map(path) } } });
  rig.seed(MEMBERS.map(([file, from]) => binding({ fileId: file, path: from })));
  for (const [, from] of MEMBERS) rig.vault.seedFile(from, text(C1));
  rig.vault.seedFile(TARGET, text(atTarget));
  rig.boot();
  rig.input({ kind: "response", response: page(rig.counter(), [folderEntry()]) });
  rig.deliverEvents();
  return rig;
}

const items = (rig: Rig) =>
  rig
    .snapshot()
    .blocked.filter((b) => b.fileId === F2)
    .map((b) => [b.path, b.reason, b.targetPath]);

test("seed 4896: a member whose target under an exclusion holds the user's file waits for no group", () => {
  const rig = rigWith(["archive"], C2);
  assert.deepEqual(rig.snapshot().intents, [], "no group is left waiting");
  assert.equal(rig.read(path("archive/a.md")), C1, "the other member moved");
  assert.equal(rig.read(TARGET), C2, "the user's file stays");
  assert.equal(rig.read(path("notes/b.md")), C1, "the member stays at its path");
  const held = rig.bindingOf(F2);
  assert.deepEqual([held?.path, held?.needsCurrent, held?.pending], [MEMBERS[1]?.[1], true, null]);
  assert.deepEqual(items(rig), [[path("notes/b.md"), "local-obstacle", TARGET]]);
  assert.deepEqual(rig.queue(), []);
});

test("near miss: a user's file at a synced target is recorded, and the member waits for its answer", () => {
  const rig = rigWith([], C2);
  assert.equal(rig.snapshot().intents.length, 1, "the group waits");
  assert.deepEqual(items(rig), []);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
  );
});
