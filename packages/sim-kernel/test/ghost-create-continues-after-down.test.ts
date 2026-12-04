/**
 * Owner decision BD of 2026-11-29: in both cases below the device keeps its behaviour (bytes found
 * where the device did not leave them are a new file, decisions B and AA) and the checker explains
 * the second server file that follows (G5).
 *
 * Seed 13 at 153 actions (device C). The device's create is answered with a conflict copy, the
 * device moves its local file to the copy's path and crashes in that step. While it is down the user
 * saves the file at the copy's path, a save the ledger assigns to the same logical file. After the
 * restart the device sends a create for what it finds there, and the server commits a second file.
 * Explained when the harness shows: the device's own local move of the file to the path; a crash of
 * that device after the move and before any restart; a save at the path over that file made while
 * the device was down; and a create that carries that save and is sent at the path. Still reported:
 * a save made after the restart, no crash between the move and the save, a create at another path,
 * and a save made before the move.
 *
 * Seed 431 at 92 actions (device C). The user deletes file F's local file while the device is down
 * (a delete it never takes in), another device's edit revives F's server file, and the device never
 * writes F's content to its vault. While it is down the user saves a new file at the same path, which
 * the ledger takes to continue F's logical file, and the restarted device sends a create. Explained
 * when that save is the first version at the path since the delete, a response delivered F's delete
 * and then the entry that revived it, and no write of any revision of F reached the device's vault
 * since (the ledger's record of the device's vault writes), with the create sent at the path. Still reported: a write of that file's content after the delete and a
 * create at another path. A delete the device took in makes the save a file of its own, never F's.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, FileId, Seq, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, C4, E1, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

/** The path a conflict copy is made at (seed 13). */
const X = path("notes/copy.md");
/** Another path (seed 431's `notes/b.md`). */
const Y = path("notes/b.md");
const G = file("G");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** A response gives the device F's delete and then the entry that revives it, as in seed 431. */
function deliveredDeleteThenRevival(w: World): void {
  w.commit({ op: "OD", rev: "RD", kind: "delete", hash: C1, state: "deleted", origin: "web" });
  w.ledger.recordEntryDelivered({
    device: A,
    epoch: E1,
    seq: 101n as Seq,
    kind: "delete",
    file: F,
    revision: rev("RD"),
    path: P,
  });
  w.commit({ op: "OV", rev: "RV", kind: "revival", hash: C4, origin: "web" });
  w.ledger.recordEntryDelivered({
    device: A,
    epoch: E1,
    seq: 102n as Seq,
    kind: "revival",
    file: F,
    revision: rev("RV"),
    path: P,
  });
}

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

function save(w: World, at: VaultPath, contentHash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

/** The device's scan reads the path, durably queues the bytes as a create there and sends it. */
function sendsCreate(w: World, at: VaultPath, hash: ContentHash): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: hash,
    target: { path: at },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
}

/** The server commits the create as a second file G. */
function commitsCreate(w: World, at: VaultPath, hash: ContentHash, made: FileId = G): void {
  w.commit({ op: "OC", rev: "RG", kind: "create", hash, file: made, path: at });
  w.decide(A, "OC", "create", "committed", { file: made, path: at, hash, revisions: [rev("RG")] });
}

const REPORTED = ["G5:unexplained-revision"];

describe("decision BD, seed 13: a save made while the device was down, over the file its own move put there", () => {
  /** The device moves its file to X and crashes in that step. */
  function movedThenCrashed(w: World, held: ContentHash = C1): void {
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: held });
    crash(w);
  }

  test("the create of that save at that path continues the logical file", () => {
    const w = new World();
    movedThenCrashed(w);
    save(w, X, C2, C1);
    restart(w);
    sendsCreate(w, X, C2);
    commitsCreate(w, X, C2);
    assert.deepEqual(clauses(w), []);
    assert.ok(w.ledger.identity.explanationOf(rev("RG")) !== null, "the create is explained");
    assert.ok(w.ledger.identity.familyOf(w.ledger.identity.linkOf(F) ?? ("" as never)).has(G));
  });

  test("a later save of the file there, over the first, is carried the same way", () => {
    const w = new World();
    movedThenCrashed(w);
    save(w, X, C2, C1);
    save(w, X, C3, C2);
    restart(w);
    sendsCreate(w, X, C3);
    commitsCreate(w, X, C3);
    assert.deepEqual(clauses(w), []);
  });

  test("still reported: the save was made after the device restarted", () => {
    const w = new World();
    movedThenCrashed(w);
    restart(w);
    save(w, X, C2, C1);
    sendsCreate(w, X, C2);
    commitsCreate(w, X, C2);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: no crash between the move and the save", () => {
    const w = new World();
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C1 });
    save(w, X, C2, C1);
    crash(w);
    restart(w);
    sendsCreate(w, X, C2);
    commitsCreate(w, X, C2);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the crash came before the move", () => {
    const w = new World();
    crash(w);
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C1 });
    save(w, X, C2, C1);
    restart(w);
    sendsCreate(w, X, C2);
    commitsCreate(w, X, C2);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the create is at another path than the save", () => {
    const w = new World();
    movedThenCrashed(w);
    save(w, X, C2, C1);
    restart(w);
    w.ledger.recordUserMove({ device: A, fromPath: X, toPath: Y, leavesSyncedSet: false });
    sendsCreate(w, Y, C2);
    commitsCreate(w, Y, C2);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the save was made before the move", () => {
    const w = new World();
    save(w, P, C2, C1);
    movedThenCrashed(w, C2);
    restart(w);
    sendsCreate(w, X, C2);
    commitsCreate(w, X, C2);
    assert.ok(clauses(w).includes("G5:unexplained-revision"), clauses(w).join());
  });
});

describe("decision BD, seed 431: the first save at a path since a delete the device never took in", () => {
  /** The user deletes F's file while the device is down; the server's delete and revival follow. */
  function deletedWhileDown(w: World): void {
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    restart(w);
    deliveredDeleteThenRevival(w);
    crash(w);
  }

  test("the create of that save at that path continues the logical file", () => {
    const w = new World();
    deletedWhileDown(w);
    save(w, P, C2, null);
    restart(w);
    sendsCreate(w, P, C2);
    commitsCreate(w, P, C2);
    assert.deepEqual(clauses(w), []);
    assert.ok(w.ledger.identity.explanationOf(rev("RG")) !== null, "the create is explained");
    assert.ok(w.ledger.identity.familyOf(w.ledger.identity.linkOf(F) ?? ("" as never)).has(G));
  });

  test("a write of other content at another path does not stop it", () => {
    const w = new World();
    deletedWhileDown(w);
    w.ledger.recordLocalWrite({ device: A, path: Y, contentHash: C3 });
    save(w, P, C2, null);
    restart(w);
    sendsCreate(w, P, C2);
    commitsCreate(w, P, C2);
    assert.deepEqual(clauses(w), []);
  });

  test("still reported: bytes of a revision of the file were written to the vault after the delete", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    restart(w);
    deliveredDeleteThenRevival(w);
    w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C4, path: Y });
    w.ledger.recordLocalWrite({ device: A, path: Y, contentHash: C4 });
    crash(w);
    save(w, P, C2, null);
    restart(w);
    sendsCreate(w, P, C2);
    commitsCreate(w, P, C2);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the earlier content of the file was written back after the delete", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    restart(w);
    deliveredDeleteThenRevival(w);
    w.ledger.recordLocalWrite({ device: A, path: Y, contentHash: C1 });
    crash(w);
    save(w, P, C2, null);
    restart(w);
    sendsCreate(w, P, C2);
    commitsCreate(w, P, C2);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("a revision of the file delivered and written elsewhere makes the save a file of its own", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    restart(w);
    deliveredDeleteThenRevival(w);
    w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C4, path: Y });
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("RE"), path: Y });
    w.ledger.recordLocalWrite({ device: A, path: Y, contentHash: C4 });
    crash(w);
    save(w, P, C2, null);
    restart(w);
    sendsCreate(w, P, C2);
    commitsCreate(w, P, C2);
    const family = w.ledger.identity.familyOf(w.ledger.identity.linkOf(F) ?? ("" as never));
    assert.ok(!family.has(G), "G is not in F's family");
  });

  test("still reported: no delete and revival of the file was ever delivered to the device", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    restart(w);
    crash(w);
    save(w, P, C2, null);
    restart(w);
    sendsCreate(w, P, C2);
    commitsCreate(w, P, C2);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the create is at another path than the save", () => {
    const w = new World();
    deletedWhileDown(w);
    save(w, P, C2, null);
    restart(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Y, leavesSyncedSet: false });
    sendsCreate(w, Y, C2);
    commitsCreate(w, Y, C2);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("a delete the device took in makes the save a file of its own, not F's", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C4 });
    save(w, P, C2, null);
    sendsCreate(w, P, C2);
    commitsCreate(w, P, C2);
    const family = w.ledger.identity.familyOf(w.ledger.identity.linkOf(F) ?? ("" as never));
    assert.ok(!family.has(G), "G is not in F's family");
  });
});
