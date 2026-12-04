/**
 * Seed 708 at 138 actions (INV-7 `conflicting-link`), FR-125: a write of a never-held server file
 * crashed, and the user then moved another file the device holds onto the write's path. The bytes
 * the resumed write finds there are that file's, which the device recorded as holding the path
 * after the write began, so they are not recorded as a copy of the file being written and are not overwritten by it.
 * The near misses keep FR-125: bytes with no recorded move onto the path are copied.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import {
  B_MD,
  binding,
  C2,
  C3,
  C9,
  entry,
  fileId,
  hashOf,
  page,
  Rig,
  seq,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const F3 = fileId("F3");

/**
 * A write of the never-held server file F2 to notes/b.md crashes; F3, another file the device
 * holds, is then put at the path by the user (`order` is its recorded local write order, none when
 * the device recorded no move onto a path another file names), and the device restarts.
 */
function resumed(order: number | null, seen?: { at: number; applied: number }): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(
    () =>
      rig.input({
        kind: "response",
        response: page(rig.counter(), [
          entry({ seq: 101, kind: "create", file: F2, path: B_MD, content: C2 }),
        ]),
      }),
    (error: Error) => error.name === "SimulatedVaultCrash",
  );
  rig.crash();
  rig.vault.userSave(B_MD, text(C9));
  const waiting = rig.bindingOf(F2);
  assert.ok(waiting !== undefined, "the write's binding stands");
  rig.store.commit({
    putBindings: [
      ...(seen === undefined
        ? []
        : [{ ...waiting, deleteSeenAt: seq(seen.at), appliedSeq: seq(seen.applied) }]),
      binding({
        fileId: F3,
        path: B_MD,
        baseHash: hashOf(C9),
        heldContentSeq: seq(90),
        appliedSeq: seq(90),
        ...(order === null ? {} : { localOrder: order as never }),
      }),
    ],
  });
  rig.boot();
  rig.deliverEvents();
  return rig;
}

function copies(rig: Rig): QueueItem[] {
  return rig.queue().filter((q) => q.kind === "conflict-copy");
}

test("FR-125, seed 708: bytes of another file the user moved onto the path after the write began are not copied", () => {
  const rig = resumed(1);
  assert.deepEqual(copies(rig), [], "no conflict copy");
  assert.deepEqual(rig.snapshot().intents, [], "the write ends and is not resumed");
  assert.equal(rig.read(B_MD), C9, "the moved file's bytes are not overwritten");
  const waiting = rig.bindingOf(F2);
  assert.equal(waiting?.pending, null);
  assert.equal(waiting?.needsCurrent, true, "the file waits for its current content");
  assert.equal(waiting?.heldContentSeq, 0n, "and stays never held");
  assert.equal(rig.bindingOf(F3)?.path, B_MD, "the moved file keeps the path");
});

test("FR-125 near miss: with no move recorded onto the path the unknown bytes are copied", () => {
  const rig = resumed(null);
  assert.equal(copies(rig).length, 1);
});

test("FR-125 near miss: with no other file at the path the torn bytes are copied", () => {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(
    () =>
      rig.input({
        kind: "response",
        response: page(rig.counter(), [
          entry({ seq: 101, kind: "create", file: F2, path: B_MD, content: C2 }),
        ]),
      }),
    (error: Error) => error.name === "SimulatedVaultCrash",
  );
  rig.crash();
  rig.vault.userSave(B_MD, text(C3));
  rig.boot();
  rig.deliverEvents();
  assert.equal(copies(rig).length, 1);
});

test("FR-125, seed 708: a delete of the file seen while its write waited ends the binding when the write ends", () => {
  const rig = resumed(1, { at: 102, applied: 102 });
  assert.deepEqual(rig.snapshot().intents, [], "the write ends");
  assert.equal(rig.read(B_MD), C9, "the moved file's bytes are not overwritten");
  const ended = rig.bindingOf(F2);
  assert.ok(ended === undefined || ended.tombstone === true, "the binding is not live");
  assert.equal(rig.bindingOf(F3)?.path, B_MD);
  assert.ok(
    !rig.transfers.some((t) => t.kind === "download" && "current" in t.source),
    "the current revision is not requested",
  );
});

test("FR-125 near miss: an entry of the file after the delete (a revival) leaves it deferred, not ended", () => {
  const rig = resumed(1, { at: 102, applied: 103 });
  const waiting = rig.bindingOf(F2);
  assert.equal(waiting?.tombstone, undefined);
  assert.equal(waiting?.needsCurrent, true);
  assert.equal(waiting?.deleteSeenAt, undefined, "the mark ends with the write");
});

test("FR-125 near miss: with no delete seen the file is deferred as before", () => {
  const rig = resumed(1);
  assert.equal(rig.bindingOf(F2)?.needsCurrent, true);
  assert.equal(rig.bindingOf(F2)?.tombstone, undefined);
});
