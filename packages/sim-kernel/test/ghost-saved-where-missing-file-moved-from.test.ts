/**
 * Owner decision AA after a pulled move (FR-119; seed 152 at 230 actions, device C). While device A
 * is down the user deletes the local file of F at P, and the server moves F to Q. After the restart
 * A reports F missing at P, then pulls the move, and its missing item goes with the binding to Q.
 * The user then saves a new file at P. The device binds nothing at P any more, so it records the
 * save as a new file and sends a create, which starts a new server file. The ledger used to say
 * the save continued F, because F's delete was never taken in, and reported the create as a second
 * server file for F.
 *
 * Still reported: the same create when the user deleted nothing, when the move was never delivered
 * to the device, when the device was since given F back at P, and when the device's item is one
 * the server holds. Reported from now on: the new file's bytes sent as an edit of F.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, Seq, VaultPath } from "@obsidockd/protocol";
import {
  A,
  assertFinding,
  C1,
  C2,
  E1,
  F,
  file,
  op,
  P,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("archive/q.md");
const G = file("G");

function down(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

/** The API moves F to `to`; `seq` orders the journal entry. */
function serverMove(w: World, id: string, to: VaultPath, seq: bigint): void {
  w.commit({
    op: id,
    rev: `R-${id}`,
    kind: "move",
    hash: C1,
    path: to,
    origin: "api",
    seq: seq as Seq,
  });
}

/** A pull page gives device A the journal entry of that move. */
function pulled(w: World, id: string, to: VaultPath, seq: bigint): void {
  w.ledger.recordEntryDelivered({
    device: A,
    epoch: E1,
    seq: seq as Seq,
    kind: "move",
    file: F,
    revision: rev(`R-${id}`),
    path: to,
  });
}

function saveNew(w: World, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** Device A reads P, durably queues what it read as a create there, sends it, and it commits as G. */
function createAtP(w: World, hash: ContentHash): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: hash,
    target: { path: P },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: P,
    base: null,
    contentHash: hash,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash, file: G, path: P });
}

/** While A is down the user deletes F's local file and the server moves F to Q; A restarts. */
function deletedAndMovedWhileDown(w: World): void {
  down(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  serverMove(w, "OM", Q, 200n);
  restart(w);
  w.ledger.noteMissingItem(A, F, P);
}

const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);

describe("accepted: a save where a missing file was, after a pulled move took the file elsewhere", () => {
  test("the save is a new file and its create starts a new server file", () => {
    const w = new World();
    deletedAndMovedWhileDown(w);
    pulled(w, "OM", Q, 200n);
    w.ledger.noteMissingItem(A, F, Q);
    saveNew(w, C2);
    createAtP(w, C2);
    assert.deepEqual(clauses(w), []);
    const { identity } = w.ledger;
    assert.equal(identity.explanationOf(rev("RG")), "device-operation");
    assert.notEqual(identity.linkOf(G), identity.linkOf(F), "one server file per logical file");
  });
});

describe("reported from now on", () => {
  test("the new file's bytes sent as an edit of the moved file, which the device binds elsewhere", () => {
    const w = new World();
    deletedAndMovedWhileDown(w);
    pulled(w, "OM", Q, 200n);
    w.ledger.noteMissingItem(A, F, Q);
    saveNew(w, C2);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: F,
      path: Q,
      base: rev("R-OM"),
      contentHash: C2,
    });
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });
});

describe("still reported", () => {
  test("a second create of F's own bytes at its old path, with no user delete behind it", () => {
    const w = new World();
    down(w);
    serverMove(w, "OM", Q, 200n);
    restart(w);
    pulled(w, "OM", Q, 200n);
    createAtP(w, C1);
    assertFinding(w.ledger.identity.findings, "INV-2", "G5:unexplained-revision", /already has/);
  });

  test("the device's item names the other path, but no pull ever gave it the move", () => {
    const w = new World();
    deletedAndMovedWhileDown(w);
    w.ledger.noteMissingItem(A, F, Q);
    saveNew(w, C2);
    createAtP(w, C2);
    assertFinding(w.ledger.identity.findings, "INV-2", "G5:unexplained-revision", /already has/);
  });

  test("the device was since given the file back at its old path", () => {
    const w = new World();
    deletedAndMovedWhileDown(w);
    pulled(w, "OM", Q, 200n);
    serverMove(w, "OB", P, 201n);
    pulled(w, "OB", P, 201n);
    w.ledger.noteMissingItem(A, F, Q);
    saveNew(w, C2);
    createAtP(w, C2);
    assertFinding(w.ledger.identity.findings, "INV-2", "G5:unexplained-revision", /already has/);
  });

  test("the server moved the file to a third path, not the one the device's item names", () => {
    const w = new World();
    deletedAndMovedWhileDown(w);
    pulled(w, "OM", Q, 200n);
    w.ledger.noteMissingItem(A, F, path("todo.md"));
    saveNew(w, C2);
    createAtP(w, C2);
    assertFinding(w.ledger.identity.findings, "INV-2", "G5:unexplained-revision", /already has/);
  });

  test("the device ended its missing item: it reports nothing missing", () => {
    const w = new World();
    deletedAndMovedWhileDown(w);
    pulled(w, "OM", Q, 200n);
    w.ledger.noteMissingItem(A, F, null);
    saveNew(w, C2);
    createAtP(w, C2);
    assertFinding(w.ledger.identity.findings, "INV-2", "G5:unexplained-revision", /already has/);
  });

  test("a create at the old path whose bytes no read returned", () => {
    const w = new World();
    deletedAndMovedWhileDown(w);
    pulled(w, "OM", Q, 200n);
    w.ledger.noteMissingItem(A, F, Q);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OC"),
      kind: "create",
      file: null,
      path: P,
      base: null,
      contentHash: C2,
    });
    assertFinding(w.ledger.identity.findings, "INV-7", "G4:no-provenance", /no read/);
  });
});
