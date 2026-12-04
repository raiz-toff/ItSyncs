/**
 * Local write order (`Binding.localOrder`, data-model 3.2; seeds 8, 16, 596, 203, with 49 and 218 as
 * the near misses).
 *
 * Two live bindings can name one local path, and only one local file is there. Which file's bytes
 * those are decides whose edit a save is and whose pulled move may move the local file. Where no
 * other fact separates two held bindings, the one whose content the device established at the path
 * last holds it: the device wrote it there, or bound the local file it read there to it. A server
 * sequence never decides: in seed 8 the binding acknowledged later holds the bytes, in seed 218
 * the binding with no acknowledgement does, because a cold start had just written them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Binding, QueueItem } from "@obsidockd/protocol";
import { neverHeld } from "#src/core.js";
import { holderAt } from "#src/queue/record.js";
import {
  binding,
  C1,
  C2,
  C3,
  C9,
  entry,
  fileId,
  hashOf,
  page,
  path,
  pos,
  Rig,
  rev,
  seq,
  serveContents,
  syncState,
  text,
} from "./harness.js";

const O = fileId("A0");
const N = fileId("B0");
const X = path("notes/c.md");
const Y = path("notes/a.md");

const older = (over: Partial<Binding> = {}): Binding =>
  binding({
    fileId: O,
    path: X,
    base: rev("RO"),
    baseHash: hashOf(C1),
    lastAck: { revisionId: rev("RO").revision, seq: seq(100) },
    ...over,
  });

const newer = (over: Partial<Binding> = {}): Binding =>
  binding({
    fileId: N,
    path: X,
    base: rev("RN"),
    baseHash: hashOf(C2),
    heldContentSeq: seq(120),
    lastAck: { revisionId: rev("RN").revision, seq: seq(120) },
    ...over,
  });

const targetOf = (item: QueueItem): string | null =>
  item.target.kind === "file" ? item.target.file : null;

/** A store holding exactly these bindings, in this order. */
function storeOf(bindings: readonly Binding[]) {
  const rig = new Rig();
  rig.seed(bindings);
  return rig.snapshot();
}

/**
 * O is held at X with content C1. Its local file goes with no event (as cloud eviction takes one),
 * so the device still has O bound there. A pulled entry then creates N at X: the path is empty, so
 * the device downloads N's content and writes it there. From then on the bytes at X are N's.
 */
function writtenOverOlder(thenMoveOlder = false): Rig {
  const rig = new Rig();
  rig.seed([older()]);
  rig.vault.seedFile(X, text(C1));
  rig.respondTransfer = serveContents(
    new Map([
      ["R110", C2],
      ["R130", C1],
    ]),
    { revision: rev("R130"), path: Y, content: C1 },
  );
  rig.boot();
  rig.vault.evict(X);
  rig.vault.takeEvents();
  const created = entry({ seq: 110, file: N, path: X, content: C2, kind: "create" });
  const moved = entry({
    seq: 130,
    file: O,
    path: Y,
    content: C1,
    kind: "move",
    changes: ["path"],
  });
  rig.input({
    kind: "response",
    response: page(rig.counter(), thenMoveOlder ? [created, moved] : [created]),
  });
  rig.answerPulls(pos(thenMoveOlder ? 130 : 110));
  assert.equal(rig.bindingOf(N)?.path, X);
  return rig;
}

// Failing first: the bytes the device put at the path last are that file's.

test("seed 8: of two held bindings no other fact separates, the one established at the path last holds it", () => {
  const store = storeOf([older(), newer({ localOrder: 1 as never })]);
  assert.equal(holderAt(store, X)?.fileId, N);
  const both = storeOf([older({ localOrder: 1 as never }), newer({ localOrder: 2 as never })]);
  assert.equal(holderAt(both, X)?.fileId, N);
});

test("seed 8: a pulled move of the older binding never moves the file the device wrote there for the newer one", () => {
  const rig = writtenOverOlder(true);
  assert.equal(rig.read(X), C2, "N's local file stays at its path");
  const n = rig.bindingOf(N);
  assert.equal(n?.path, X);
  assert.ok(n !== undefined && !neverHeld(n) && !n.needsCurrent);
  assert.deepEqual(
    rig.queue().filter((item) => targetOf(item) === O),
    [],
    "N's bytes are never recorded as a change of O",
  );
});

test("seed 16: a save at the path is an edit of the file the device wrote there last, not of the older binding", () => {
  const rig = writtenOverOlder();
  rig.vault.userSave(X, text(C9));
  rig.deliverEvents();
  const edits = rig.queue().filter((item) => item.contentHash === hashOf(C9));
  assert.equal(edits.length, 1);
  assert.equal(targetOf(edits[0] as QueueItem), N);
});

test("the local write order survives a restart: the save after it is still the newer file's", () => {
  const rig = writtenOverOlder();
  const stamped = rig.bindingOf(N)?.localOrder;
  assert.ok(stamped !== undefined, "the write recorded its order");
  rig.crash();
  rig.boot();
  rig.answerPulls();
  assert.equal(rig.bindingOf(N)?.localOrder, stamped);
  rig.vault.userSave(X, text(C9));
  rig.deliverEvents();
  const edits = rig.queue().filter((item) => item.contentHash === hashOf(C9));
  assert.equal(edits.length, 1);
  assert.equal(targetOf(edits[0] as QueueItem), N);
});

// Near misses: these hold before and after.

test("seed 49 near miss: a file whose copy is current holds the path before one marked needsCurrent, whatever their order", () => {
  const current = older({ lastAck: null });
  const stale = newer({ needsCurrent: true, heldContentSeq: seq(900), localOrder: 9 as never });
  assert.equal(holderAt(storeOf([current, stale]), X)?.fileId, O);
  assert.equal(holderAt(storeOf([stale, current]), X)?.fileId, O);
});

test("seed 218 near miss: the binding whose bytes the device just wrote holds the path although the other has the later acknowledgement", () => {
  // Q was bound to the local file it read there first; the write of P's content came after.
  const written = older({ lastAck: null, heldContentSeq: seq(100), localOrder: 2 as never });
  const acknowledged = newer({
    heldContentSeq: seq(900),
    lastAck: { revisionId: rev("RN").revision, seq: seq(900) },
    localOrder: 1 as never,
  });
  assert.equal(holderAt(storeOf([written, acknowledged]), X)?.fileId, O);
});

test("near miss: a newer binding never held holds nothing, so the older one holds the path and its move moves the file", () => {
  const unheld = newer({ heldContentSeq: seq(0), lastAck: null, needsCurrent: true });
  assert.equal(holderAt(storeOf([older(), unheld]), X)?.fileId, O);
  assert.equal(holderAt(storeOf([unheld, older()]), X)?.fileId, O);
  const rig = new Rig();
  rig.seed([older(), unheld]);
  rig.vault.seedFile(X, text(C1));
  rig.respondTransfer = serveContents(new Map([["R130", C1]]), {
    revision: rev("R130"),
    path: Y,
    content: C1,
  });
  rig.boot();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 130, file: O, path: Y, content: C1, kind: "move", changes: ["path"] }),
    ]),
  });
  rig.answerPulls(pos(130));
  assert.equal(rig.read(Y), C1, "the older binding's file moved with its entry");
  assert.equal(rig.bindingOf(O)?.path, Y);
});

test("near miss: two held bindings of a store written before the field existed keep the store order", () => {
  // The in-memory store loads bindings in file ID order, so O comes first.
  assert.equal(holderAt(storeOf([older(), newer()]), X)?.fileId, O);
  const rig = new Rig();
  rig.seed([older(), newer()]);
  rig.vault.seedFile(X, text(C1));
  rig.ready();
  rig.vault.userSave(X, text(C3));
  rig.deliverEvents();
  const edits = rig.queue().filter((item) => item.contentHash === hashOf(C3));
  assert.equal(edits.length, 1);
  assert.equal(targetOf(edits[0] as QueueItem), O, "as before the field existed");
});

test("near miss: the in-memory store keeps a binding's local write order through a commit and a crash", () => {
  const rig = new Rig();
  rig.seed([older(), newer({ localOrder: 7 as never })], syncState());
  assert.equal(rig.bindingOf(N)?.localOrder, 7);
  assert.equal(rig.bindingOf(O)?.localOrder, undefined);
  rig.crash();
  assert.equal(rig.bindingOf(N)?.localOrder, 7);
  assert.equal("localOrder" in (rig.bindingOf(O) as Binding), false);
});
