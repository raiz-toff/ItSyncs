/**
 * FR-119 and owner decision F with a create queued before the crash (seed 846, device C). The user
 * moves the synced file F from P to M and the device never takes the move in, but it finds the
 * file at M and durably queues it there as a create: the new file with fresh history that FR-119
 * expects at the new path. The device crashes before it sends the create. At the crash the ledger
 * judges the move never taken in, so the file at M becomes a new logical file and F is no longer
 * there, while the queued create still holds the version of F the device read at M. The create is
 * that new logical file's create: its bytes trace, and its new server file links to that file.
 *
 * Still reported: the create when the device took the move in, a create holding a version read at
 * another path, a create at another path, a create of another file's bytes there, and a second
 * create for the same file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import {
  A,
  assertFinding,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const M = path("daily/m.md");
const Z = path("daily/z.md");
const G = file("G");

function move(w: World, from: VaultPath, to: VaultPath): void {
  w.ledger.recordUserMove({ device: A, fromPath: from, toPath: to, leavesSyncedSet: false });
}

function save(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

/** Device A reads `readAt` and durably queues what it read as a create at `at`. */
function queueCreate(
  w: World,
  at: VaultPath,
  hash: ContentHash,
  id = "OC",
  readAt: VaultPath = at,
): void {
  w.ledger.recordVaultRead({ device: A, path: readAt, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: hash,
    target: { path: at },
  });
}

function crashAndRestart(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function sendCreate(w: World, at: VaultPath, hash: ContentHash, id = "OC"): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
}

function commitCreate(w: World, at: VaultPath, hash: ContentHash, id = "OC", as = G): void {
  w.commit({ op: id, rev: `R-${id}`, kind: "create", hash, file: as, path: at });
}

const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);

describe("accepted: a create queued where an unobserved move took the file, sent after the crash", () => {
  test("the create of the moved file's unchanged bytes at the new path", () => {
    const w = new World();
    move(w, P, M);
    queueCreate(w, M, C1);
    crashAndRestart(w);
    sendCreate(w, M, C1);
    assert.deepEqual(clauses(w), [], "the create's bytes trace");
    commitCreate(w, M, C1);
    assert.deepEqual(clauses(w), [], "the new server file is explained");
    const { identity } = w.ledger;
    assert.equal(identity.explanationOf(rev("R-OC")), "device-operation");
    const there = identity.occupant(A, M);
    assert.ok(there !== null, "the user's file is at the new path");
    assert.equal(identity.linkOf(G), identity.canonical(there.logical), "linked to the file there");
    assert.notEqual(identity.linkOf(G), identity.linkOf(F), "one server file per logical file");
  });

  test("the user saved the file at the new path before and after the device queued the create", () => {
    const w = new World();
    move(w, P, M);
    save(w, M, C2, C1);
    queueCreate(w, M, C2);
    save(w, M, C3, C2);
    crashAndRestart(w);
    sendCreate(w, M, C2);
    assert.deepEqual(clauses(w), []);
    commitCreate(w, M, C2);
    assert.deepEqual(clauses(w), []);
    const there = w.ledger.identity.occupant(A, M);
    assert.ok(there !== null);
    assert.equal(w.ledger.identity.linkOf(G), w.ledger.identity.canonical(there.logical));
  });
});

describe("still reported", () => {
  test("the device queued a move of the file: the create is a second server file for it", () => {
    const w = new World();
    move(w, P, M);
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
    queueCreate(w, M, C1);
    crashAndRestart(w);
    sendCreate(w, M, C1);
    commitCreate(w, M, C1);
    assertFinding(w.ledger.identity.findings, "INV-2", "G5:unexplained-revision", /already has/);
  });

  test("a second create for the same moved file", () => {
    const w = new World();
    move(w, P, M);
    queueCreate(w, M, C1);
    queueCreate(w, M, C1, "OC2");
    crashAndRestart(w);
    sendCreate(w, M, C1);
    commitCreate(w, M, C1);
    assert.deepEqual(clauses(w), []);
    sendCreate(w, M, C1, "OC2");
    commitCreate(w, M, C1, "OC2", file("G2"));
    assertFinding(w.ledger.identity.findings, "INV-2", "G5:unexplained-revision", /already has/);
  });

  test("a create at the new path holding the bytes of another file read at another path", () => {
    const w = new World();
    save(w, Z, C4, null);
    move(w, P, M);
    queueCreate(w, M, C4, "OC", Z);
    crashAndRestart(w);
    sendCreate(w, M, C4);
    assertFinding(w.ledger.identity.findings, "INV-7", "G4:no-provenance", /no read/);
  });

  test("a create of the moved file at a path the user never moved it to", () => {
    const w = new World();
    move(w, P, M);
    queueCreate(w, Z, C1, "OC", M);
    crashAndRestart(w);
    sendCreate(w, Z, C1);
    assertFinding(w.ledger.identity.findings, "INV-7", "G4:no-provenance", /no read/);
  });

  test("a different file moved onto the path: its create does not stand for the synced file's move", () => {
    const w = new World();
    save(w, Z, C4, null);
    move(w, Z, M);
    // The create at M carries the bytes of F, read at P, where F still is.
    queueCreate(w, M, C1, "OC", P);
    crashAndRestart(w);
    sendCreate(w, M, C1);
    assertFinding(w.ledger.identity.findings, "INV-7", "G4:no-provenance", /no read/);
  });

  test("a create the device queued at the old path before the move, sent after the crash", () => {
    const w = new World();
    queueCreate(w, P, C1);
    move(w, P, M);
    crashAndRestart(w);
    sendCreate(w, P, C1);
    commitCreate(w, P, C1);
    assert.ok(
      clauses(w).some((c) => c === "G4:no-provenance" || c === "G5:unexplained-revision"),
      `reported: ${clauses(w).join(", ")}`,
    );
  });
});
