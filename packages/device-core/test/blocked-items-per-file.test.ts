/**
 * Blocked items are keyed by file and path together (decision AG, 2026-11-24; FR-044).
 *
 * Two files refused onto one local path each keep their own item. Ending one file's item never
 * removes another file's. The way two files come to be refused at one path: a file the server
 * refused at a path keeps its item while the user moves it on, and another file is then moved onto
 * that path and refused there too.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, Operation, OperationResult, VaultPath } from "@obsidockd/protocol";
import { deviceReport } from "#src/core.js";
import { A_MD, B_MD, binding, F1, fileId, path, pos, pushResult, Rig, rev } from "./harness.js";

const F2 = fileId("F2");
const SHARED = path("notes/shared.md");
const MOVED_F1 = path("notes/moved-f1.md");
const FIXED_F1 = path("notes/fixed-f1.md");
const FIXED_F2 = path("notes/fixed-f2.md");

function twoFiles(): Rig {
  return Rig.synced({}, [binding({ fileId: F2, path: B_MD })]).ready();
}

function answer(rig: Rig, results: OperationResult[]): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(101)) });
  rig.answerPulls(pos(101));
}

function lastMove(rig: Rig): Operation {
  const ops = rig.lastOps();
  const op = ops[ops.length - 1];
  assert.ok(op !== undefined && op.kind === "move");
  return op;
}

/** The user moves a file; the server refuses the move for its path. */
function moveRefused(
  rig: Rig,
  from: VaultPath,
  to: VaultPath,
  outcome: "path-collision" | "path-rejected" = "path-collision",
): void {
  rig.vault.userRename(from, to);
  rig.deliverEvents();
  const sent = lastMove(rig);
  answer(rig, [
    outcome === "path-collision"
      ? { operationId: sent.operationId, outcome, collidingPaths: [to] }
      : { operationId: sent.operationId, outcome, reason: "bad" },
  ]);
}

/** The user moves a file to a path the server accepts; the server acknowledges it (the fix). */
function moveFixed(rig: Rig, file: FileId, from: VaultPath, to: VaultPath): void {
  rig.vault.userRename(from, to);
  rig.deliverEvents();
  const sent = lastMove(rig);
  answer(rig, [
    {
      operationId: sent.operationId,
      outcome: "committed",
      revision: rev("RF"),
      position: pos(101),
      file,
      currentPath: to,
    },
  ]);
}

/** The items as [file, path], sorted. */
function items(rig: Rig): string[] {
  return rig
    .snapshot()
    .blocked.map((b) => `${b.fileId}@${b.path}`)
    .sort();
}

const BOTH_AT_SHARED = [`F1@${MOVED_F1}`, `F1@${SHARED}`, `F2@${SHARED}`].sort();

/** F1 is refused at SHARED and moved on and refused again; F2 is then refused at SHARED. */
function bothRefused(): Rig {
  const rig = twoFiles();
  moveRefused(rig, A_MD, SHARED);
  moveRefused(rig, SHARED, MOVED_F1, "path-rejected");
  moveRefused(rig, B_MD, SHARED);
  return rig;
}

test("AG, FR-044: two files refused onto one path each keep their own item, and both are reported", () => {
  const rig = bothRefused();
  assert.deepEqual(items(rig), BOTH_AT_SHARED);
  assert.equal(deviceReport(rig.state).blockedCount, 3);
});

test("AG, FR-044: ending the first file's items leaves the second file's item", () => {
  const rig = bothRefused();
  moveFixed(rig, F1, MOVED_F1, FIXED_F1);
  assert.deepEqual(items(rig), [`F2@${SHARED}`], "only F2's item stands");
  assert.equal(deviceReport(rig.state).blockedCount, 1);
});

test("AG, FR-044: ending the second file's item leaves the first file's items", () => {
  const rig = bothRefused();
  moveFixed(rig, F2, SHARED, FIXED_F2);
  assert.deepEqual(items(rig), [`F1@${MOVED_F1}`, `F1@${SHARED}`].sort());
  assert.equal(deviceReport(rig.state).blockedCount, 2);
});

test("AG, FR-044: the user fixing one file's path ends only that file's items, in either order", () => {
  const rig = bothRefused();
  moveFixed(rig, F2, SHARED, FIXED_F2);
  assert.deepEqual(items(rig), [`F1@${MOVED_F1}`, `F1@${SHARED}`].sort(), "F2's item ends");
  moveFixed(rig, F1, MOVED_F1, FIXED_F1);
  assert.deepEqual(items(rig), [], "then F1's items end");
});

test("AG near miss: one file refused twice at the same path has exactly one item there", () => {
  const rig = twoFiles();
  moveRefused(rig, A_MD, SHARED);
  moveRefused(rig, SHARED, MOVED_F1, "path-rejected");
  moveRefused(rig, MOVED_F1, SHARED);
  assert.deepEqual(items(rig), [`F1@${MOVED_F1}`, `F1@${SHARED}`].sort());
  assert.equal(rig.snapshot().blocked.filter((b) => b.path === SHARED).length, 1);
});
