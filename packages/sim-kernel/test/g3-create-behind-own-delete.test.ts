/**
 * G3, a local file holding a delivered file's bytes at its path (seed 3004, device C). The user's new
 * file at X is queued as a create; the user deletes it, so a delete waits behind that create, and
 * puts a file with the same bytes back at X: a new file, queued as a create of its own behind the
 * delete. When the first create's result arrives, the device binds no path to the file it is about to
 * delete, so the file at X stays the new one, and its create commits as a second server file once the
 * first is deleted.
 *
 * Near misses: with no delete queued, or with the local file not queued as a create of its own, the
 * local file is taken for the delivered one by its bytes, as before.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkInv11 } from "#src/invariants/device.js";
import { A, C2, file, op, path, rev, World } from "./invariant-fixtures.js";

const X = path("notes/x.md");
const G = file("G");
const H = file("H");

function save(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C2 });
}

function queueCreate(w: World, name: string): void {
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(name),
    contentHash: C2,
    target: { path: X },
  });
}

function sendCreate(w: World, name: string, revName: string, target: typeof G): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(name),
    kind: "create",
    file: null,
    path: X,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: name, rev: revName, kind: "create", hash: C2, file: target, path: X });
}

/** The file at X was created, deleted and put back; the first create commits as G. */
function putBack(options: { deleted: boolean; queued: boolean }): World {
  const w = new World();
  save(w);
  queueCreate(w, "OC");
  w.ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
  if (options.deleted) {
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: "delete",
    });
  }
  save(w);
  if (options.queued) queueCreate(w, "OD");
  sendCreate(w, "OC", "RG", G);
  w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: X });
  return w;
}

/** Whether the ledger takes A's local file at X for server file G. */
function takenForG(w: World): boolean {
  const held = w.ledger.identity.occupant(A, X);
  assert.ok(held !== null);
  return w.ledger.identity.canonical(held.logical) === w.ledger.identity.linkOf(G);
}

test("a file queued as new behind the device's own delete is not the delivered file", () => {
  const w = putBack({ deleted: true, queued: true });
  assert.equal(takenForG(w), false);
  // The delete goes, then the new file's create, as a second server file.
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OX"),
    kind: "delete",
    file: G,
    path: X,
    base: rev("RG"),
    contentHash: null,
  });
  w.commit({ op: "OX", rev: "RX", kind: "delete", hash: C2, file: G, path: X, state: "deleted" });
  w.decide(A, "OX", "delete", "committed", {
    base: rev("RG"),
    file: G,
    path: X,
    revisions: [rev("RX")],
  });
  sendCreate(w, "OD", "RH", H);
  assert.equal(w.ledger.identity.explanationOf(rev("RH")), "device-operation");
  assert.deepEqual(checkInv11(w.state, w.ledger), []);
  assert.notEqual(w.ledger.identity.linkOf(H), w.ledger.identity.linkOf(G));
});

test("near miss: with no delete queued the local file is the delivered one by its bytes", () => {
  assert.equal(takenForG(putBack({ deleted: false, queued: true })), true);
});

test("near miss: a local file not queued as a create is the delivered one by its bytes", () => {
  assert.equal(takenForG(putBack({ deleted: true, queued: false })), true);
});

test("near miss: a delete queued after the local file's own create changes nothing", () => {
  const w = new World();
  save(w);
  queueCreate(w, "OC");
  w.ledger.recordPathOperationQueued({ device: A, files: [], queued: [op("OC")], kind: "delete" });
  sendCreate(w, "OC", "RG", G);
  w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: X });
  assert.equal(takenForG(w), true);
});
