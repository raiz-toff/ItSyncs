/**
 * FR-018, FR-045 (seed 813, mixed, 144 actions and full length, device A): two live bindings name
 * one path. The user had moved the first file there and then deleted it, and both its move and its
 * delete are still queued. The second file is held there with its local file: the device wrote or
 * moved it there once the path was free, or bound it when the user's later create was
 * acknowledged. A save at the path is a change of the second file. The device took the first file
 * for the holder of the path, because the user's queued move had put it there last, found its
 * newest queued operation to be a delete, took the path for empty and recorded the save as a
 * create of a new file: one file's content then went to two server files.
 *
 * Near misses: with only the deleted file bound there, a save is still a new file; a file the
 * device never held claims no bytes there, so a save is still a new file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Binding } from "@obsidockd/protocol";
import { A_MD, B_MD, binding, C1, C2, F1, fileId, hashOf, Rig, text } from "./harness.js";

const F2 = fileId("F2");

/** F1's move to notes/b.md and its delete there are both queued and unsent. */
function movedThenDeleted(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move", "delete"],
  );
  assert.equal(rig.bindingOf(F1)?.path, B_MD, "F1 is still bound where the user moved it");
  return rig;
}

/** The device now also binds F2 at notes/b.md, as after a pulled move it applied there. */
function alsoBinds(rig: Rig, second: Binding, local: string | null): void {
  rig.store.commit({ putBindings: [second] });
  assert.ok(rig.state.store !== null);
  rig.state = {
    ...rig.state,
    store: { ...rig.state.store, bindings: [...rig.state.store.bindings, second] },
  };
  if (local !== null) rig.vault.seedFile(B_MD, text(local));
}

test("seed 813: a save at a path a deleted file still names is an edit of the file the device holds there", () => {
  const rig = movedThenDeleted();
  alsoBinds(rig, binding({ fileId: F2, path: B_MD }), C1);
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig
      .queue()
      .slice(2)
      .map((q) => [q.kind, q.contentHash, q.target]),
    [["edit", hashOf(C2), { kind: "file", file: F2 }]],
    "an edit of F2, never a create of a new file",
  );
});

test("near miss: with only the deleted file bound there, a save is a new file", () => {
  const rig = movedThenDeleted();
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig
      .queue()
      .slice(2)
      .map((q) => [q.kind, q.contentHash, q.target]),
    [["create", hashOf(C2), { kind: "path", path: B_MD }]],
  );
});

test("near miss: a file the device never held there claims no bytes, so a save is a new file", () => {
  const rig = movedThenDeleted();
  const told = binding({
    fileId: F2,
    path: B_MD,
    needsCurrent: true,
    heldContentSeq: 0n as never,
  });
  alsoBinds(rig, told, null);
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig
      .queue()
      .slice(2)
      .map((q) => [q.kind, q.contentHash, q.target]),
    [["create", hashOf(C2), { kind: "path", path: B_MD }]],
  );
});
