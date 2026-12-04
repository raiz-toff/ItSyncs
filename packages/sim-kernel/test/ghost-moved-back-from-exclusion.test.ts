/**
 * FR-045 (2026-11-22) with owner decisions H and M, in the ledger (seeds 446 at 80 actions and 128).
 * A file in a folder the device's rule excludes is outside the device's synced set, though it still
 * holds a server file's content: a pulled move took it there (decision H), or the rule began over
 * it (decision M). The user moves it to a path no rule covers. "A file moved back into the synced
 * set is a new file with fresh history: the device sends a create for it, which makes a new server
 * file." So from that move on the file is a new logical file in its family, and its create and
 * later edits are that new server file's.
 *
 * Still reported: the same create when no rule ever covered the folder, when the rule had ended
 * before the user's move, when the user moved the file inside the excluded folder only, and when
 * the file never was under the rule.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const X = path("archive/a.md");
const X2 = path("archive/b.md");
const Q = path("notes/q.md");
const G = file("G");

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

/** Another device's move of F into `archive/` commits, is delivered to A, and A applies it. */
function pulledMove(w: World): void {
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: X });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: X });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C1 });
}

function userMove(w: World, from: VaultPath, to: VaultPath): void {
  w.ledger.recordUserMove({ device: A, fromPath: from, toPath: to, leavesSyncedSet: false });
}

/** The device reads the file at `at` and sends it as a create, committed as server file G. */
function createAt(w: World, at: VaultPath, hash: ContentHash = C1): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash, file: G, path: at });
  w.decide(A, "OC", "create", "committed", { file: G, path: at, hash, revisions: [rev("RG")] });
  w.acknowledge(A, "OC", "committed", rev("RG"), hash);
}

/** The user's next save of the file at Q, sent as an edit of G. */
function laterEditOfG(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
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

test("FR-045, decision H: a file the user moves out of an excluded folder is a new file, sent as a create", () => {
  const w = new World();
  w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  userMove(w, X, Q);
  createAt(w, Q);
  laterEditOfG(w);
  assert.deepEqual(clauses(w), []);
  assert.equal(w.ledger.identity.linkOf(G) === w.ledger.identity.linkOf(F), false);
  assert.ok(w.ledger.identity.linkOf(G) !== null, "G is the moved file's own server file");
});

test("FR-045, decision M: the same when the rule began over a file the device held", () => {
  const w = new World();
  w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
  userMove(w, P, X);
  createAt(w, X);
  assert.deepEqual(clauses(w), []);
  assert.equal(w.ledger.identity.linkOf(G) === w.ledger.identity.linkOf(F), false);
});

test("still reported: the same create when no rule ever covered the folder", () => {
  const w = new World();
  pulledMove(w);
  userMove(w, X, Q);
  createAt(w, Q);
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

test("still reported: the rule had ended before the user moved the file", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  w.ledger.endCause(rule);
  userMove(w, X, Q);
  createAt(w, Q);
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

test("still reported: the user moved the file inside the excluded folder only", () => {
  const w = new World();
  w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  userMove(w, X, X2);
  createAt(w, X2);
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

test("still reported: a file that never was under the rule, moved inside the synced set", () => {
  const w = new World();
  w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  userMove(w, P, Q);
  createAt(w, Q);
  assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
});

/*
 * Seed 1270 at full length, device B: the device queued the create where the user had moved the file
 * to, and the user moved the file on before the create was committed. The create keeps its path
 * (FR-020), and the device sends the second move behind it. The rule is judged where the file was
 * when the device queued the create.
 */

const R = path("inbox.md");

function queueAndSend(w: World, at: VaultPath, between: () => void = () => {}): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C1 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C1,
    target: { path: at },
  });
  between();
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: C1,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: C1, file: G, path: at });
  w.decide(A, "OC", "create", "committed", { file: G, path: at, hash: C1, revisions: [rev("RG")] });
  w.acknowledge(A, "OC", "committed", rev("RG"), C1);
}

function moveOfG(w: World, to: VaultPath): void {
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OMV"),
    kind: "move",
    file: G,
    path: to,
    base: rev("RG"),
    contentHash: null,
  });
}

function movedBack(): World {
  const w = new World();
  w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  userMove(w, X, Q);
  return w;
}

test("FR-045, FR-020 (seed 1270): the user moves the file on after the device queued its create", () => {
  const w = movedBack();
  queueAndSend(w, Q, () => userMove(w, Q, R));
  moveOfG(w, R);
  assert.deepEqual(clauses(w), []);
  assert.ok(w.ledger.identity.linkOf(G) !== null);
});

test("still reported: the user moved the file on before the device queued the create at the first path", () => {
  const w = movedBack();
  userMove(w, Q, R);
  queueAndSend(w, Q);
  assert.ok(clauses(w).length > 0, "the file was not there to be taken up");
});

test("still reported: the move on is sent to a path the user moved nothing to", () => {
  const w = movedBack();
  queueAndSend(w, Q, () => userMove(w, Q, R));
  moveOfG(w, path("todo.md"));
  assert.deepEqual(clauses(w), ["G4:no-provenance"]);
});

test("still reported: the device queued the create while the file was still in the excluded folder", () => {
  const w = new World();
  w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  queueAndSend(w, X, () => userMove(w, X, Q));
  assert.ok(clauses(w).includes("G5:unexplained-revision"), JSON.stringify(clauses(w)));
});
