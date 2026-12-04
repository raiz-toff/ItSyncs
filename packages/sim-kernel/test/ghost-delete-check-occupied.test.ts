/**
 * Owner decision F (2026-11-22, "keep it safe") on a running device. The user deletes F at P and
 * saves a brand-new file at P before the device's delete check runs, for example while its job lane
 * is held and the vault events wait in its in-memory list (FR-136). The check then finds a file at
 * P, so the device queues no delete (FR-130), and it records the new file's save as an edit of F,
 * the file it still binds at P. That is the user-visible result of the same-path case of decision F,
 * so the checker accepts it the same way: the delete was never taken in, and the new file continues
 * F, so the edit traces.
 *
 * Still reported: a device whose delete check found P empty and queued no delete (a dropped
 * delete), a delete the device queued and then lost, the loss of F's unacknowledged versions the
 * device had read before the delete, and an edit whose bytes or target belong to another file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, FileId, VaultPath } from "@obsidockd/protocol";
import { checkRunInvariants } from "#src/invariants/index.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/q.md");
const G = file("G");

/** The user deletes F at P on running device A, then saves a new file at P. */
function deleteThenSaveNew(w: World, hash: ContentHash = C2): void {
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** Device A's delete check asks the vault double for the hash at P. */
function deleteCheck(w: World, found: ContentHash | null): void {
  w.ledger.recordVaultHash({ device: A, path: P, contentHash: found });
}

/** Device A reads `at` and durably queues what it read as an edit of `target`. */
function queueEdit(
  w: World,
  at: VaultPath,
  hash: ContentHash,
  target: FileId = F,
  id = "OE",
): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: hash,
    target: { file: target },
  });
}

/** Device A sends the queued edit of `target`. */
function sendEdit(w: World, hash: ContentHash, target: FileId = F, id = "OE"): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "edit",
    file: target,
    path: P,
    base: R1,
    contentHash: hash,
  });
}

/** The edit of F commits and A gets its acknowledgement. */
function commitEdit(w: World, hash: ContentHash, id = "OE"): void {
  w.commit({ op: id, rev: "R2", kind: "edit", hash });
  w.decide(A, id, "edit", "committed", { base: R1, hash, revisions: [rev("R2")] });
  w.acknowledge(A, id, "committed", rev("R2"), hash);
  w.syncDevices();
}

/**
 * Before the delete, the user saved C4 over F and A queued it. Its push is stale, so A sends it as
 * a conflict copy, which commits as server file G at Q; then the new file's edit, queued for F, is
 * sent to the copy, which A now binds where F was (the conflict-copy flow, Table O).
 */
function editOfFThenCopy(w: World, found: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C4,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  queueEdit(w, P, C4, F, "OF");
  deleteThenSaveNew(w);
  deleteCheck(w, found);
  queueEdit(w, P, C2);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C4,
  });
  w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C4, file: G, path: Q });
  w.acknowledge(A, "OC", "conflict-copy", rev("RG"), C4);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: Q,
    base: rev("RG"),
    contentHash: C2,
  });
}

describe("accepted: the delete check found a file at the path (FR-130)", () => {
  test("a new file saved where the deleted file was, before the delete check ran, may be sent as an edit of it", () => {
    const w = new World();
    deleteThenSaveNew(w);
    deleteCheck(w, C2);
    queueEdit(w, P, C2);
    sendEdit(w, C2);
    assert.deepEqual(w.ledger.identity.findings, [], "the edit of F traces to the new file");
    commitEdit(w, C2);
    assertClean(checkRunInvariants(w.state, w.ledger));
    const delete_ = w.ledger.log.deletes.at(-1);
    assert.ok(delete_ !== undefined && w.ledger.isUnobserved(delete_), "never taken in");
  });

  test("the new file's edit may go to the conflict copy of the deleted file's earlier edit", () => {
    const w = new World();
    editOfFThenCopy(w, C2);
    assert.deepEqual(w.ledger.identity.findings, [], "the edit of the copy traces to the new file");
  });

  test("a later save of the new file is still an edit of the deleted file", () => {
    const w = new World();
    deleteThenSaveNew(w);
    deleteCheck(w, C2);
    queueEdit(w, P, C2);
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    queueEdit(w, P, C3, F, "OE2");
    sendEdit(w, C2);
    commitEdit(w, C2);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE2"),
      kind: "edit",
      file: F,
      path: P,
      base: rev("R2"),
      contentHash: C3,
    });
    w.commit({ op: "OE2", rev: "R3", kind: "edit", hash: C3 });
    w.decide(A, "OE2", "edit", "committed", { base: rev("R2"), hash: C3, revisions: [rev("R3")] });
    w.acknowledge(A, "OE2", "committed", rev("R3"), C3);
    w.syncDevices();
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("a version of F the device never read before the delete is superseded by the delete, as before", () => {
    const w = new World();
    // The user saves F again while the device's lane is held, then deletes it: no read returned it.
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C4,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C4 });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    deleteCheck(w, C2);
    queueEdit(w, P, C2);
    sendEdit(w, C2);
    commitEdit(w, C2);
    assertClean(checkRunInvariants(w.state, w.ledger));
  });
});

describe("still reported", () => {
  test("the new file's edit sent to the deleted file's conflict copy, after a dropped delete", () => {
    const w = new World();
    editOfFThenCopy(w, null);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("a dropped delete: the check found the path empty and the device queued no delete", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    deleteCheck(w, null);
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    // A later check at P, after the new file came, does not hide the empty one.
    deleteCheck(w, C2);
    queueEdit(w, P, C2);
    sendEdit(w, C2);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("a delete the device never checked at all is still taken in", () => {
    const w = new World();
    deleteThenSaveNew(w);
    queueEdit(w, P, C2);
    sendEdit(w, C2);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("a delete the device queued and then lost", () => {
    const w = new World();
    deleteThenSaveNew(w);
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
    deleteCheck(w, C2);
    queueEdit(w, P, C2);
    sendEdit(w, C2);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("a version of F the device read and queued before the delete, then lost, is still lost", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C4,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    queueEdit(w, P, C4, F, "OF");
    // The queue item for C4 is gone from A's true state and nothing acknowledged it.
    deleteThenSaveNew(w);
    deleteCheck(w, C2);
    queueEdit(w, P, C2);
    sendEdit(w, C2);
    assert.deepEqual(w.ledger.identity.findings, [], "the new file's edit itself traces");
    commitEdit(w, C2);
    assertFinding(
      checkRunInvariants(w.state, w.ledger),
      "INV-7",
      "unacknowledged-lost",
      /sha256:c4/,
    );
  });

  test("an edit of F carrying bytes of a file at another path", () => {
    const w = new World();
    deleteThenSaveNew(w);
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    deleteCheck(w, C2);
    queueEdit(w, Q, C3);
    sendEdit(w, C3);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("the new file's bytes sent as an edit of a different server file", () => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: Q });
    for (const device of [A, B]) w.ledger.recordSeedFile({ device, path: Q, contentHash: C3 });
    w.syncDevices();
    deleteThenSaveNew(w);
    deleteCheck(w, C2);
    queueEdit(w, P, C2, G);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: G,
      path: Q,
      base: rev("RG"),
      contentHash: C2,
    });
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });
});
