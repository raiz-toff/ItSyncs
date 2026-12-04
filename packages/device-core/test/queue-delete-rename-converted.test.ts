/**
 * A user's rename onto a deleted file's path that the device converted into a create (FR-045,
 * FR-130, FR-136; owner decision AI of 2026-11-24, seed 982).
 *
 * The user deletes the file at A, moves another file from C onto A and saves A; the events wait
 * while the device is busy. The device then writes a server file at C, which empties C of the file
 * the rename moved, so the rename waits on as a create at A (`forgetEventsAt`). It was still a
 * user's rename onto A: the delete of A is a real delete of what was there, and the file the user
 * brought to A is its own. A create at A that never was a rename is still the same file saved
 * again (FR-130).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetEventsAt } from "#src/pull/intents.js";
import type { PendingEvent } from "#src/state.js";
import { C2, C9, entry, fileId, page, path, Rig, text } from "./harness.js";

const G1 = fileId("G1");
const C_MD = path("notes/c.md");
const A_MD = path("notes/a.md");
const Z_MD = path("notes/z.md");

/**
 * F1 holds C1 at notes/a.md. A pull page for another file keeps the device busy while the user does
 * `userSteps` at the vault, whose events wait. The device then writes server file G1 at notes/c.md
 * after those events reached the core (`forgetEventsAt`), and runs on until quiet.
 */
function writtenAtSource(userSteps: (rig: Rig) => void, ownMoveOntoA = false): Rig {
  const rig = Rig.synced().ready();
  rig.input(
    {
      kind: "response",
      response: page(rig.counter(), [entry({ seq: 101, file: fileId("G2"), path: Z_MD })]),
    },
    () => true,
  );
  userSteps(rig);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  assert.ok(rig.state.events.length > 0, "the user's events wait");
  rig.state = forgetEventsAt(rig.state, rig.state.events.length, C_MD, G1);
  if (ownMoveOntoA) {
    const ownMoves = [{ fileId: G1, fromPath: C_MD, toPath: A_MD }];
    rig.state = { ...rig.state, ownMoves };
  }
  rig.run();
  return rig;
}

const kinds = (rig: Rig): string[] => rig.queue().map((q) => q.kind);

test("seed 982: a delete, a rename onto its path converted by a write at the rename's source, and a save: the delete is queued", () => {
  const rig = writtenAtSource((r) => {
    r.vault.userSave(C_MD, text(C2));
    r.vault.userDelete(A_MD);
    r.vault.userRename(C_MD, A_MD);
    r.vault.userSave(A_MD, text(C9));
  });
  const deletes = rig.queue().filter((q) => q.kind === "delete");
  assert.equal(deletes.length, 1, `the delete of F1 is recorded: ${kinds(rig)}`);
  assert.deepEqual(deletes[0]?.target, { kind: "file", file: fileId("F1") });
});

test("near miss: a delete and a plain create at its path, with no rename, is the same file saved again (FR-130)", () => {
  const rig = writtenAtSource((r) => {
    r.vault.userDelete(A_MD);
    r.vault.userSave(A_MD, text(C9));
  });
  assert.equal(kinds(rig).includes("delete"), false, `no delete: ${kinds(rig)}`);
});

test("near miss: the converted create of a rename that was the device's own move's echo is not a user's rename", () => {
  const rig = writtenAtSource((r) => {
    r.vault.userSave(C_MD, text(C2));
    r.vault.userDelete(A_MD);
    r.vault.userRename(C_MD, A_MD);
    r.vault.userSave(A_MD, text(C9));
  }, true);
  assert.equal(kinds(rig).includes("delete"), false, `no delete: ${kinds(rig)}`);
});

test("the converted event keeps the rename's mark, a plain create has none", () => {
  const rig = Rig.synced().ready();
  const events: PendingEvent[] = [
    { kind: "rename", path: C_MD, toPath: A_MD },
    { kind: "create", path: Z_MD },
  ];
  const state = forgetEventsAt({ ...rig.state, events }, 2, C_MD, G1);
  assert.equal(state.events.length, 2);
  assert.deepEqual(state.events[0], { kind: "create", path: A_MD, renamedFrom: C_MD });
  assert.deepEqual(state.events[1], { kind: "create", path: Z_MD });
});
