/**
 * Data-model 3.11, rule 30: at start the rows say which local file stands at each path. Several may
 * name one path while one file stands there: a create a reconcile froze whose file the device has
 * replaced since (seed 2760), or a file the user deleted whose delete the server answered as stale, not
 * fetched again yet (seed 2820). The map names the one the device takes to stand there, whatever the
 * store's order, so an event after the start is stamped with that file.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Binding, LocalId, QueueItem } from "@obsidockd/protocol";
import { A_MD, binding, C1, C2, F1, fileId, hashOf, Rig, rev, seq, text } from "./harness.js";

const F2 = fileId("F2");
const L1 = 1 as LocalId;
const L2 = 2 as LocalId;

/** The device starts with these rows and `C2` at notes/a.md, and goes offline. */
function started(bindings: readonly Binding[], queue: readonly QueueItem[] = []): Rig {
  const rig = new Rig();
  rig.seed(bindings);
  rig.store.commit({ putQueue: queue });
  rig.vault.seedFile(A_MD, text(C2));
  rig.boot();
  rig.input({ kind: "connection-lost" });
  return rig;
}

const standing = (rig: Rig) => rig.state.shadow?.seen.at.get(A_MD);

const deletes = (rig: Rig): unknown[] =>
  rig
    .queue()
    .filter((q) => q.kind === "delete")
    .map((q) => (q.target.kind === "file" ? q.target.file : q.target));

const acked = { revisionId: rev("R1").revision, seq: seq(90) };

/** F1 was deleted there and is to be fetched again, and the device has written F2 there since. */
const stale = binding({ fileId: F1, path: A_MD, lastAck: acked, needsCurrent: true, local: L1 });
const written = binding({
  fileId: F2,
  path: A_MD,
  baseHash: hashOf(C2),
  local: L2,
  localOrder: 5 as never,
});

const created = (fields: Partial<QueueItem> = {}): QueueItem => ({
  operationId: "Q1" as never,
  position: 1 as never,
  kind: "create",
  status: "reconciling",
  target: { kind: "path", path: A_MD },
  base: null,
  contentHash: hashOf(C1),
  contentSize: text(C1).length as never,
  deviceVersionHash: null,
  deviceVersionSize: null,
  derivedFromHash: null,
  derivedFromPath: null,
  staleRounds: 0 as never,
  movedOutOfSyncedSet: false,
  fromQueuedOperation: false,
  local: L1,
  ...fields,
});

test("seed 2820: of two bound files at a path the map names the one the device takes to stand there", () => {
  for (const bindings of [
    [stale, written],
    [written, stale],
  ]) {
    const rig = started(bindings);
    assert.equal(standing(rig), L2);
    rig.vault.userDelete(A_MD);
    rig.deliverEvents();
    assert.deepEqual(deletes(rig), [F2], "F1 is not the file the user deleted");
  }
});

test("seed 2760: a file the device wrote where a frozen create's stood is the one the map names", () => {
  const rig = started([written], [created()]);
  assert.equal(standing(rig), L2);
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(deletes(rig), [F2]);
});

test("near miss: a queued create over a file that is this device's own is the one the map names", () => {
  const rig = started([binding({ ...written, lastAck: acked })], [created({ status: "recorded" })]);
  assert.equal(standing(rig), L1);
});

test("near miss: one row at a path is the one the map names", () => {
  assert.equal(standing(started([stale])), L1);
});
