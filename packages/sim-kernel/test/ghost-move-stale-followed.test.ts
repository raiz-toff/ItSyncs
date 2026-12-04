/**
 * Seed 246 at 172 actions (device C). The user renames a held file while another party's move of
 * its server file is still to be applied. The device sends the user's move, the server answers
 * `move-stale` naming the server's path, and the device moves its local file there (SP-096,
 * FR-041, Table O). That path is in a folder the device excludes, so the file leaves the synced
 * set (owner decision H) and nothing is written. When the folder is included again the device
 * records the local file as the user's own new file and sends a create, which the server answers
 * `already-present` (owner decision I, data-model 3.5 "Releasing an `excluded` record").
 *
 * The server never had the file at the path the user renamed it to, so the ledger took the
 * device's move for a machine's own and kept the file at the old path. It now follows the move
 * when the device's own move of that server file was answered `move-stale` naming the target.
 *
 * Still reported: the same create when the device sent no move, when the answer names another
 * path, when the answer was not `move-stale`, when the stale move was another device's, when the
 * user moved the file on again, when the path was delivered only to another device, when the
 * answer came after the machine's move, when the create names another path, and when it carries
 * bytes no read returned there.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

/** Where the server has F after another party's move, inside the folder A excludes. */
const X = path("archive/a.md");
/** Where the user moved the local file on A. */
const Q = path("notes/q.md");
const Q2 = path("notes/q2.md");
const Y = path("archive/y.md");
const Z = path("notes/z.md");
const G = file("G");

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

function rule(w: World) {
  return w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
}

/** Another party's move of F commits on the server. */
function serverMove(w: World): void {
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: X });
}

function delivered(w: World, device: DeviceId = A): void {
  w.ledger.recordDelivery({ device, file: F, revision: rev("RM"), path: X });
}

function userMove(w: World, from: VaultPath = P, to: VaultPath = Q, device: DeviceId = A): void {
  w.ledger.recordUserMove({ device, fromPath: from, toPath: to, leavesSyncedSet: false });
}

/** The device durably queues the user's move of F and sends it. */
function moveSent(w: World, device: DeviceId = A, id = "OV"): void {
  w.ledger.recordPathOperationQueued({
    device,
    files: [F],
    queued: [],
    kind: "move",
    toPaths: [Q],
  });
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "move",
    file: F,
    path: Q,
    base: rev("R1"),
    contentHash: null,
  });
}

function stale(w: World, named: VaultPath = X, device: DeviceId = A, id = "OV"): void {
  w.decide(device, id, "move", "move-stale", { file: F, path: named, base: rev("R1") });
}

/** The device moves its local file to the path the answer names. */
function follows(w: World, from: VaultPath = Q): void {
  w.ledger.recordLocalMove({ device: A, fromPath: from, toPath: X, contentHash: C1 });
}

/** The device reads the local file and sends it as a create. */
function createSent(w: World, at: VaultPath = X, hash: ContentHash = C1): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C1 });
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

function alreadyPresent(w: World): void {
  w.decide(A, "OC", "create", "already-present", { file: F, path: X, hash: C1 });
  w.acknowledge(A, "OC", "already-present", rev("RM"), C1);
}

function assertReported(w: World): void {
  assert.ok(clauses(w).includes("G4:no-provenance"), `got ${JSON.stringify(clauses(w))}`);
}

describe("seed 246: a machine's move that follows a move-stale answer", () => {
  test("keeps the file's path, so the create after the folder is included again is clean", () => {
    const w = new World();
    const excluded = rule(w);
    serverMove(w);
    delivered(w);
    userMove(w);
    moveSent(w);
    stale(w);
    follows(w);
    const logical = w.ledger.identity.linkOf(F);
    assert.ok(logical !== null);
    assert.equal(w.ledger.identity.pathOf(logical, A), X);
    w.ledger.endCause(excluded);
    createSent(w);
    alreadyPresent(w);
    assert.deepEqual(clauses(w), []);
  });

  test("the sibling: the server file moved on before the rule ended, and the create commits a second file (decision I)", () => {
    const w = new World();
    const excluded = rule(w);
    serverMove(w);
    delivered(w);
    userMove(w);
    moveSent(w);
    stale(w);
    follows(w);
    w.commit({ op: "OW", rev: "RW", kind: "move", hash: C1, path: Y });
    w.ledger.endCause(excluded);
    createSent(w);
    w.commit({ op: "OC", rev: "RG", kind: "create", hash: C1, file: G, path: X });
    w.decide(A, "OC", "create", "committed", {
      file: G,
      path: X,
      hash: C1,
      revisions: [rev("RG")],
    });
    w.acknowledge(A, "OC", "committed", rev("RG"), C1);
    assert.deepEqual(clauses(w), []);
  });

  test("still reported: the device sent no move for the file", () => {
    const w = new World();
    const excluded = rule(w);
    serverMove(w);
    delivered(w);
    userMove(w);
    follows(w);
    w.ledger.endCause(excluded);
    createSent(w);
    assertReported(w);
  });

  test("still reported: the answer names another path than the one the file was moved to", () => {
    const w = new World();
    const excluded = rule(w);
    serverMove(w);
    delivered(w);
    userMove(w);
    moveSent(w);
    stale(w, Y);
    follows(w);
    w.ledger.endCause(excluded);
    createSent(w);
    assertReported(w);
  });

  test("still reported: the answer to the device's move was not move-stale", () => {
    const w = new World();
    const excluded = rule(w);
    serverMove(w);
    delivered(w);
    userMove(w);
    moveSent(w);
    w.decide(A, "OV", "move", "already-present", { file: F, path: X, base: rev("R1") });
    follows(w);
    w.ledger.endCause(excluded);
    createSent(w);
    assertReported(w);
  });

  test("still reported: the stale move was another device's", () => {
    const w = new World();
    const excluded = rule(w);
    serverMove(w);
    delivered(w);
    userMove(w);
    userMove(w, P, Q, B);
    moveSent(w, B, "OVB");
    stale(w, X, B, "OVB");
    follows(w);
    w.ledger.endCause(excluded);
    createSent(w);
    assertReported(w);
  });

  test("still reported: the user moved the file on again after the move was sent", () => {
    const w = new World();
    const excluded = rule(w);
    serverMove(w);
    delivered(w);
    userMove(w);
    moveSent(w);
    stale(w);
    userMove(w, Q, Q2);
    follows(w, Q2);
    w.ledger.endCause(excluded);
    createSent(w);
    assertReported(w);
  });

  test("still reported: the path was delivered for the file only to another device", () => {
    const w = new World();
    const excluded = rule(w);
    serverMove(w);
    delivered(w, B);
    userMove(w);
    moveSent(w);
    stale(w);
    follows(w);
    w.ledger.endCause(excluded);
    createSent(w);
    assertReported(w);
  });

  test("still reported: the move-stale answer came only after the machine's move", () => {
    const w = new World();
    const excluded = rule(w);
    serverMove(w);
    delivered(w);
    userMove(w);
    moveSent(w);
    follows(w);
    stale(w);
    w.ledger.endCause(excluded);
    createSent(w);
    assertReported(w);
  });

  test("still reported: the create names another path than the one the file was moved to", () => {
    const w = new World();
    const excluded = rule(w);
    serverMove(w);
    delivered(w);
    userMove(w);
    moveSent(w);
    stale(w);
    follows(w);
    w.ledger.endCause(excluded);
    createSent(w, Z);
    assertReported(w);
  });

  test("still reported: the create carries bytes no read returned there", () => {
    const w = new World();
    const excluded = rule(w);
    serverMove(w);
    delivered(w);
    userMove(w);
    moveSent(w);
    stale(w);
    follows(w);
    w.ledger.endCause(excluded);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OC"),
      kind: "create",
      file: null,
      path: X,
      base: null,
      contentHash: C2,
    });
    assertReported(w);
  });
});
