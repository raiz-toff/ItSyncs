/**
 * A user's delete whose check finds the bytes of the file the device wrote there (FR-045, FR-136;
 * seed 599).
 *
 * Server file W is bound at a path. The user moves their file T onto that path and deletes it; both
 * events wait while the device is busy. The device then writes W's bytes at the empty path and
 * marks the waiting delete as not W's (`PendingEvent.spares`). The move is recorded as T's, which
 * leaves W with no local file by owner decision Q. The delete check then finds W's own bytes at the
 * path: the delete was of T, the other file the user had there.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetEventsAt } from "#src/pull/intents.js";
import {
  binding,
  C1,
  C2,
  C3,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  rev,
  seq,
  text,
} from "./harness.js";

const W = fileId("W1");
const OLD_MD = path("notes/a.md");
const C_MD = path("archive/c.md");
const Z_MD = path("notes/z.md");

/**
 * F1 (T) holds C1 at notes/a.md and W holds C3 at archive/c.md, written by the device. The user
 * moves T onto archive/c.md and deletes it, and the device wrote W after those events reached the
 * core. `after` runs once the device is quiet.
 */
function movedThenDeleted(withDelete: boolean, wBytes = C3): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: OLD_MD }),
    binding({
      fileId: W,
      path: C_MD,
      base: rev("RW1"),
      baseHash: hashOf(C3),
      heldContentSeq: seq(5),
      appliedSeq: seq(5),
      lastAck: null,
    }),
  ]);
  rig.vault.seedFile(OLD_MD, text(C1));
  rig.ready();
  // The scan found no local file for W; the device wrote one later, so no missing item stands.
  const { store } = rig.state;
  assert.ok(store !== null);
  rig.store.commit({ removeMissing: [W] });
  rig.state = {
    ...rig.state,
    store: { ...store, missing: store.missing.filter((m) => m.fileId !== W) },
  };
  rig.input(
    {
      kind: "response",
      response: page(rig.counter(), [entry({ seq: 101, file: fileId("G2"), path: Z_MD })]),
    },
    () => true,
  );
  rig.vault.userRename(OLD_MD, C_MD);
  if (withDelete) rig.vault.userDelete(C_MD);
  rig.vault.seedFile(C_MD, text(wBytes));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.state = forgetEventsAt(rig.state, rig.state.events.length, C_MD, W);
  rig.run();
  return rig;
}

const kinds = (rig: Rig): string[] => rig.queue().map((q) => q.kind);

test("seed 599: a delete that found the bytes of the file the device wrote is the delete of the file the user moved there", () => {
  const rig = movedThenDeleted(true);
  const deletes = rig.queue().filter((q) => q.kind === "delete");
  assert.equal(deletes.length, 1, `T's delete is recorded: ${kinds(rig)}`);
  assert.deepEqual(deletes[0]?.target, { kind: "file", file: F1 });
  assert.equal(rig.bindingOf(W)?.path, C_MD, "W stays bound where the device wrote it");
});

test("seed 599: the echo of the device's own write is W's content, never an edit of T", () => {
  const rig = movedThenDeleted(true);
  rig.step({ kind: "vault-event", event: { kind: "modify", path: C_MD, modifiedMs: 5 } as never });
  rig.run();
  assert.deepEqual(kinds(rig), ["move", "delete"], "nothing else is recorded");
  assert.equal(rig.read(C_MD), C3);
});

test("near miss: a user's save of other bytes over the file the device wrote is a change of that file", () => {
  const rig = movedThenDeleted(true);
  rig.vault.userSave(C_MD, text(C2));
  rig.deliverEvents();
  const edits = rig.queue().filter((q) => q.kind === "edit");
  assert.deepEqual(
    edits.map((q) => q.target),
    [{ kind: "file", file: W }],
    "the file there is W's, the one the device wrote",
  );
});

test("near miss: a delete that found other bytes than the file the device wrote is not a delete", () => {
  const rig = movedThenDeleted(true, C2);
  assert.equal(kinds(rig).includes("delete"), false, `no delete: ${kinds(rig)}`);
});

test("near miss: with no delete event nothing is deleted", () => {
  const rig = movedThenDeleted(false);
  assert.equal(kinds(rig).includes("delete"), false, `no delete: ${kinds(rig)}`);
});
