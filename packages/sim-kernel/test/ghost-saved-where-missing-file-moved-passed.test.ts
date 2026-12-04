/**
 * Owner decision AA after a pulled move, with another file in between (FR-119; seed 3750, device C,
 * with seed 152). F's local file left P while device A was down; A reports F missing, pulls the
 * server's move of F to Q, and its missing item goes to Q. While A is down again a file it never
 * knew is moved onto P and deleted there, and the user then starts a new file at P. A binds nothing
 * at P any more, so it sends that file as a create. The ledger judged only at the next start that
 * the file in between passed through P unseen, and then said the new file continues F. F so stood
 * at P on that device, and the file the startup scan took for F returning at Q (decision F2, seed
 * 502) was not folded: its edit was reported as a conflicting link.
 *
 * As before: without the pulled move the new file continues F, and a file in between that the device
 * had taken in at P is the one it continues. Reported from now on: the new file's bytes as an edit of F.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, Seq, VaultPath } from "@obsidockd/protocol";
import type { LogicalFileId } from "../src/index.js";
import {
  A,
  assertFinding,
  C1,
  C2,
  C3,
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
const NEW = path("notes/new.md");
const G = file("G");

function down(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function save(w: World, at: VaultPath, contentHash: ContentHash): LogicalFileId {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash,
    derivedFromHash: null,
    priorLocalHash: null,
  }).logical;
}

const move = (w: World, fromPath: VaultPath, toPath: VaultPath) =>
  w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false });

/** The user deletes F's local file while A is down; A restarts and reports F missing at P. */
function missingAtP(w: World): void {
  down(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  restart(w);
  w.ledger.noteMissingItem(A, F, P);
}

/** The API moves F to Q; `pulled`: A is given the entry. A's missing item is at Q either way. */
function serverMovesToQ(w: World, pulled = true): void {
  const seq = 200n as Seq;
  w.commit({ op: "OM", rev: "R-OM", kind: "move", hash: C1, path: Q, origin: "api", seq });
  if (pulled) {
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: E1,
      seq,
      kind: "move",
      file: F,
      revision: rev("R-OM"),
      path: Q,
    });
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R-OM"), path: Q });
  }
  w.ledger.noteMissingItem(A, F, Q);
}

/** A is down: a file it never knew comes to P and is deleted there, then the user starts one. */
function anotherPassedThenStarted(w: World): LogicalFileId {
  down(w);
  save(w, NEW, C3);
  move(w, NEW, P);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  const started = save(w, P, C2);
  restart(w);
  return started;
}

function createAtP(w: World): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: P },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: C2, file: G, path: P });
}

function sendEditOfF(w: World, contentHash: ContentHash): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: Q,
    base: rev("R-OM"),
    contentHash,
  });
}

const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);
const isF = (w: World, logical: LogicalFileId) =>
  w.ledger.identity.canonical(logical) === w.ledger.identity.linkOf(F);

describe("a file started where a missing file was, after a pulled move and another file in between", () => {
  test("it is a new file, and its create starts a new server file", () => {
    const w = new World();
    missingAtP(w);
    serverMovesToQ(w);
    const started = anotherPassedThenStarted(w);
    assert.equal(isF(w, started), false, "the device binds nothing at P any more");
    createAtP(w);
    assert.deepEqual(clauses(w), []);
    assert.notEqual(w.ledger.identity.linkOf(G), w.ledger.identity.linkOf(F));
  });

  test("seed 3750: a file put at Q while the device was down is then the missing file returning", () => {
    const w = new World();
    missingAtP(w);
    serverMovesToQ(w);
    anotherPassedThenStarted(w);
    createAtP(w);
    down(w);
    const there = save(w, Q, C3);
    restart(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
    w.ledger.noteMissingItem(A, F, null);
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C3 });
    sendEditOfF(w, C3);
    assert.equal(isF(w, there), true);
    assert.deepEqual(clauses(w), []);
  });
});

describe("reported from now on", () => {
  test("the started file's bytes sent as an edit of the moved file", () => {
    const w = new World();
    missingAtP(w);
    serverMovesToQ(w);
    anotherPassedThenStarted(w);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    sendEditOfF(w, C2);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });
});

describe("near misses", () => {
  test("as before (seeds 883, 335): no move was pulled, so the started file continues F", () => {
    const w = new World();
    down(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    const started = anotherPassedThenStarted(w);
    assert.equal(isF(w, started), true);
  });

  test("as before: the device's item names Q, but no pull ever gave it the move", () => {
    const w = new World();
    missingAtP(w);
    serverMovesToQ(w, false);
    assert.equal(isF(w, anotherPassedThenStarted(w)), true);
  });

  test("as before: the device ended its missing item and reports nothing missing", () => {
    const w = new World();
    missingAtP(w);
    serverMovesToQ(w);
    w.ledger.noteMissingItem(A, F, null);
    assert.equal(isF(w, anotherPassedThenStarted(w)), true);
  });

  test("as before: another file the device took in at P is the one the started file continues", () => {
    const w = new World();
    missingAtP(w);
    serverMovesToQ(w);
    const other = save(w, P, C2);
    createAtP(w);
    down(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    const started = save(w, P, C3);
    restart(w);
    const { identity } = w.ledger;
    assert.equal(identity.canonical(started), identity.canonical(other));
    assert.equal(isF(w, started), false);
  });

  test("still reported: the same file at Q, put there while the device runs (decision AA)", () => {
    const w = new World();
    missingAtP(w);
    serverMovesToQ(w);
    anotherPassedThenStarted(w);
    createAtP(w);
    save(w, Q, C3);
    down(w);
    restart(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C3 });
    sendEditOfF(w, C3);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });
});
