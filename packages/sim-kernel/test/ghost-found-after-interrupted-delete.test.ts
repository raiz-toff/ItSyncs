/**
 * Decision AU of 2026-11-26 (FR-119, decision F2 extended; seed 483 at 117 actions, device C).
 * The web deletes F. Device A pulls the delete, removes F's local file, and crashes before the
 * commit that ends F's binding is durable. While A is down the user saves a new file at that path.
 * After the restart A still binds the path to F, finds bytes there and takes them for F returning,
 * as for a file deleted and saved again while the app was not running: it records them as an edit
 * of F. The ledger folds the new file into F then, at the commit of that edit.
 *
 * Only on the harness's own records: the machine's removal after a delivered delete the true store
 * holds, no durable transaction that ended the binding, the save made while the device was down,
 * and the first read at the path after the restart. Still a new file, and the edit a conflicting
 * link: the same save after a delete the device durably applied, with the device up (decisions Z,
 * AA, AI), after the restart, after the user's own delete, with no delete delivered, behind an
 * earlier read of other bytes, and for a file the device recorded as a create.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, Seq } from "@obsidockd/protocol";
import { A, C1, C2, C3, E1, F, op, P, path, rev, World } from "./invariant-fixtures.js";

const OTHER = path("notes/other.md");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** The web deletes F and, unless told otherwise, the delete entry reaches A. */
function webDeletes(w: World, deliver = true): void {
  w.commit({ op: "O-del", rev: "RD", kind: "delete", hash: C1, state: "deleted", origin: "web" });
  if (!deliver) return;
  w.ledger.recordEntryDelivered({
    device: A,
    epoch: E1,
    seq: 101n as Seq,
    kind: "delete",
    file: F,
    revision: rev("RD"),
    path: P,
  });
}

function saveAt(w: World, contentHash: ContentHash = C2) {
  return w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** A's scan reads the path and durably queues the bytes as an edit of F, then sends it. */
function readsAndSendsEdit(w: World, contentHash: ContentHash = C2): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: rev("R1"),
    contentHash,
  });
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);
const same = (w: World, logical: Parameters<World["ledger"]["identity"]["canonical"]>[0]) =>
  w.ledger.identity.canonical(logical) === w.ledger.identity.linkOf(F);

describe("decision AU: a file saved while the device was down after a pulled delete a crash interrupted", () => {
  test("seed 483: the bytes found at the bound path continue the bound file, and the edit traces", () => {
    const w = new World();
    webDeletes(w);
    w.ledger.recordLocalRemoval(A, P);
    crash(w);
    const saved = saveAt(w);
    restart(w);
    readsAndSendsEdit(w);
    assert.equal(same(w, saved.logical), true, "the new file is the bound file returning");
    assert.deepEqual(clauses(w), []);
    w.commit({ op: "OE", rev: "RV", kind: "edit", hash: C2 });
    assert.equal(w.ledger.identity.explanationOf(rev("RV")), "device-operation");
    assert.deepEqual(clauses(w), []);
  });

  test("a later save in that same file made before the device reads the path is carried too", () => {
    const w = new World();
    webDeletes(w);
    w.ledger.recordLocalRemoval(A, P);
    crash(w);
    saveAt(w);
    const again = saveAt(w, C3);
    restart(w);
    readsAndSendsEdit(w, C3);
    assert.equal(same(w, again.logical), true);
    assert.deepEqual(clauses(w), []);
  });
});

describe("near misses: still a new file, and an edit of the deleted file with its bytes is reported", () => {
  test("the device durably applied the delete: the binding ended before the crash", () => {
    const w = new World();
    webDeletes(w);
    w.ledger.recordLocalRemoval(A, P);
    w.ledger.noteBindingEnded(A, F);
    crash(w);
    const saved = saveAt(w);
    restart(w);
    readsAndSendsEdit(w);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("the binding ended after the restart, before the edit was queued", () => {
    const w = new World();
    webDeletes(w);
    w.ledger.recordLocalRemoval(A, P);
    crash(w);
    const saved = saveAt(w);
    restart(w);
    w.ledger.noteBindingEnded(A, F);
    readsAndSendsEdit(w);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("decisions Z, AA and AI: the same save made while the device runs", () => {
    const w = new World();
    webDeletes(w);
    w.ledger.recordLocalRemoval(A, P);
    const saved = saveAt(w);
    crash(w);
    restart(w);
    readsAndSendsEdit(w);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("the save made after the restart: the device was up again", () => {
    const w = new World();
    webDeletes(w);
    w.ledger.recordLocalRemoval(A, P);
    crash(w);
    restart(w);
    const saved = saveAt(w);
    readsAndSendsEdit(w);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("no crash at all between the removal and the save", () => {
    const w = new World();
    crash(w);
    restart(w);
    webDeletes(w);
    w.ledger.recordLocalRemoval(A, P);
    const saved = saveAt(w);
    readsAndSendsEdit(w);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("decision AI: the user's own delete the device took in emptied the path", () => {
    const w = new World();
    webDeletes(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
    crash(w);
    const saved = saveAt(w);
    restart(w);
    readsAndSendsEdit(w);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("no delete of the file was delivered: the device's removal alone explains nothing", () => {
    const w = new World();
    webDeletes(w, false);
    w.ledger.recordLocalRemoval(A, P);
    crash(w);
    const saved = saveAt(w);
    restart(w);
    readsAndSendsEdit(w);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("the delivered entry names a revision the true store does not hold as a delete", () => {
    const w = new World();
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: E1,
      seq: 101n as Seq,
      kind: "delete",
      file: F,
      revision: rev("R1"),
      path: P,
    });
    w.ledger.recordLocalRemoval(A, P);
    crash(w);
    const saved = saveAt(w);
    restart(w);
    readsAndSendsEdit(w);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("the edit carries a save made after the device had read the path", () => {
    const w = new World();
    webDeletes(w);
    w.ledger.recordLocalRemoval(A, P);
    crash(w);
    const saved = saveAt(w);
    restart(w);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    saveAt(w, C3);
    readsAndSendsEdit(w, C3);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("decision AA: a file the device recorded as a create is its own file", () => {
    const w = new World();
    webDeletes(w);
    w.ledger.recordLocalRemoval(A, P);
    crash(w);
    const saved = saveAt(w);
    restart(w);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: P },
    });
    readsAndSendsEdit(w);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("another file of the user's stood at the path in between", () => {
    const w = new World();
    webDeletes(w);
    w.ledger.recordLocalRemoval(A, P);
    crash(w);
    w.ledger.recordUserSave({
      device: A,
      path: OTHER,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordUserMove({ device: A, fromPath: OTHER, toPath: P, leavesSyncedSet: false });
    restart(w);
    readsAndSendsEdit(w, C3);
    assert.equal(w.ledger.identity.pathOf(w.ledger.identity.linkOf(F) as never, A), P);
    assert.deepEqual(clauses(w), []);
  });

  test("decision AH: an edit of a queued create is never judged by this rule", () => {
    const w = new World();
    const first = w.ledger.recordUserSave({
      device: A,
      path: OTHER,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: OTHER, contentHash: C3 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C3,
      target: { path: OTHER },
    });
    w.ledger.recordLocalRemoval(A, OTHER);
    crash(w);
    const saved = w.ledger.recordUserSave({
      device: A,
      path: OTHER,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    restart(w);
    w.ledger.recordVaultRead({ device: A, path: OTHER, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: C2,
      target: { queued: op("OC") },
    });
    assert.notEqual(
      w.ledger.identity.canonical(saved.logical),
      w.ledger.identity.canonical(first.logical),
    );
    assert.equal(w.ledger.log.editsRecorded.at(-1)?.version, null);
  });
});
