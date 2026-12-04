/**
 * INV-11 `base-content`, the origin walk through a stand-in version (seed 538 at 207 actions,
 * device A; seeds 88, 572, 569). When a create or an offer is accepted as new server file G, the
 * ledger puts a version of the bytes the local file holds in place of the user's save
 * (`#linkContinuation`, `standsFor`). The stand-in is no save of its own. When the user saves again
 * over it, that save replaced the stand-in, so the unsent save the stand-in stands for is what it
 * replaced, and the walk goes on through it to what the server held.
 *
 * Still reported: the walk does not chain across a save the server already held, nor across a
 * version a different file was moved onto the path as.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, RevisionId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, C1, C2, C3, C4, file, h, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const AWAY = path("archive/a.md");
const R = path("notes/r.md");
const C5 = h("c5");

function save(w: World, at: typeof P, hash: ContentHash, from: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

function sendEdit(w: World, name: string, at: typeof P, base: RevisionId, hash: ContentHash): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(name),
    kind: "edit",
    file: G,
    path: P,
    base,
    contentHash: hash,
  });
}

/**
 * Another device moved F away on the server. A offers its local file (C2) at P; the user saves C3 in
 * it and moves it to R; the offer commits as new server file G at P with C2, and the ledger puts a
 * stand-in holding C3 at R. The user then saves C4 there. `sendBase` is the base the edit of C4 names.
 */
function savedOverStandIn(base: RevisionId, extra?: (w: World) => void): World {
  const w = new World();
  save(w, P, C2, C1);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: AWAY });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
    fromQueuedOperation: false,
  });
  save(w, P, C3, C2);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: R, leavesSyncedSet: false });
  w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: P });
  assert.ok(w.ledger.identity.explanationOf(rev("RG")) !== null, "the offer's file is explained");
  extra?.(w);
  save(w, R, C4, C3);
  sendEdit(w, "OE", R, base, C4);
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C4, file: G, path: P });
  w.decide(A, "OE", "edit", "committed", { base, hash: C4, file: G, revisions: [rev("RE")] });
  return w;
}

function clauses(w: World): string[] {
  return checkInv11(w.state, w.ledger).map((finding) => finding.clause);
}

test("a save over a stand-in is derived from what the unsent save it stands for was derived from", () => {
  const w = savedOverStandIn(rev("RG"));
  assert.deepEqual(clauses(w), []);
});

test("near miss: that edit on a base holding other content than the walk reaches is reported", () => {
  const w = savedOverStandIn(rev("RX"), (x) =>
    x.commit({ op: "OX", rev: "RX", kind: "edit", hash: C5, file: G, path: P, origin: "web" }),
  );
  assert.deepEqual(clauses(w), ["base-content"]);
});

test("near miss: when the unsent save the stand-in stands for reached the server, the walk stops there", () => {
  // The device sent the bytes of the stand-in (C3) as an edit of G, and the server holds them.
  const w = new World();
  save(w, P, C2, C1);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: AWAY });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
    fromQueuedOperation: false,
  });
  save(w, P, C3, C2);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: R, leavesSyncedSet: false });
  w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: P });
  sendEdit(w, "OE1", R, rev("RG"), C3);
  w.commit({ op: "OE1", rev: "RE1", kind: "edit", hash: C3, file: G, path: P });
  w.decide(A, "OE1", "edit", "committed", {
    base: rev("RG"),
    hash: C3,
    file: G,
    revisions: [rev("RE1")],
  });
  save(w, R, C4, C3);
  sendEdit(w, "OE2", R, rev("RE1"), C4);
  w.commit({ op: "OE2", rev: "RE2", kind: "edit", hash: C4, file: G, path: P });
  w.decide(A, "OE2", "edit", "committed", {
    base: rev("RE1"),
    hash: C4,
    file: G,
    revisions: [rev("RE2")],
  });
  assert.deepEqual(clauses(w), []);
});

test("near miss: a save over a file moved onto a vacated path does not chain across it", () => {
  // The path P is emptied by an unobserved delete, B's file is moved onto it, and the user saves C4
  // over that file. The moved file is no save and no stand-in, so the walk stops at it: the edit is
  // read as derived from what the device last saw of F (C1), and a base holding other content is
  // reported.
  const Q = path("notes/b.md");
  const FB = file("FB");
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: Q });
  for (const device of [A, w.dev("B").device]) {
    w.ledger.recordSeedFile({ device, path: Q, contentHash: C3 });
  }
  w.syncDevices();
  w.edit("B", "OBX", "R2", C5, rev("R1"), C1);
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  save(w, P, C4, C3);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C4 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: file("F"),
    path: P,
    base: rev("R2"),
    contentHash: C4,
  });
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C4 });
  w.decide(A, "OE", "edit", "committed", { base: rev("R2"), hash: C4, revisions: [rev("RE")] });
  assert.deepEqual(clauses(w), ["base-content"]);
});
