/**
 * FR-130 and owner decision F on a running device, with two files in a row (seed 62 at 138 actions,
 * device C). While the device's vault events wait, for example inside a running reconcile, the
 * user deletes F at P, saves a new file there, deletes that one too and saves another. Every
 * delete check then finds the last file at P, so the device queues no delete, and it records the
 * last file's save as an edit of F, the file it still binds at P. The device took in none of the
 * deletes and never saw the file in between, so the last file continues F, as it does after one
 * delete (`ghost-delete-check-occupied.test.ts`) and as it does for a device that was down
 * (`ghost-unobserved-unseen-life.test.ts`).
 *
 * Still reported: the same edit when a delete check found P empty, when the device read the file
 * in between or queued a delete, when a file was renamed onto P (decision AI: a delete followed by
 * a user rename onto the path is a real delete), and bytes of a file at another path or of the
 * file in between.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { checkRunInvariants } from "#src/invariants/index.js";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  C2,
  C3,
  C4,
  F,
  h,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/q.md");
const C5 = h("c5");

function saveNew(w: World, hash: ContentHash, at: VaultPath = P): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function userDelete(w: World, hash: ContentHash): void {
  w.ledger.recordUserDelete({ device: A, path: P, localHash: hash });
}

/** Device A's delete check asks the vault double for the hash at P. */
function deleteCheck(w: World, found: ContentHash | null): void {
  w.ledger.recordVaultHash({ device: A, path: P, contentHash: found });
}

/** Device A reads `at`, durably queues what it read as an edit of F and sends it. */
function editOfF(w: World, hash: ContentHash, at: VaultPath | null = P): void {
  if (at !== null) w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: hash,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: hash,
  });
}

function commitEdit(w: World, hash: ContentHash): void {
  w.commit({ op: "OE", rev: "R2", kind: "edit", hash });
  w.decide(A, "OE", "edit", "committed", { base: R1, hash, revisions: [rev("R2")] });
  w.acknowledge(A, "OE", "committed", rev("R2"), hash);
  w.syncDevices();
}

const CONFLICTING = /another logical/;

describe("accepted: every delete check found the last of several files saved at the path (FR-130)", () => {
  test("F deleted, a file saved and deleted, another saved: the last may be sent as an edit of F", () => {
    const w = new World();
    userDelete(w, C1);
    saveNew(w, C2);
    userDelete(w, C2);
    saveNew(w, C3);
    deleteCheck(w, C3);
    deleteCheck(w, C3);
    editOfF(w, C3);
    assert.deepEqual(w.ledger.identity.findings, [], "the edit of F traces to the last file");
    commitEdit(w, C3);
    assertClean(checkRunInvariants(w.state, w.ledger));
    for (const d of w.ledger.log.deletes) assert.ok(w.ledger.isUnobserved(d), "never taken in");
  });

  test("three files in a row", () => {
    const w = new World();
    userDelete(w, C1);
    saveNew(w, C2);
    userDelete(w, C2);
    saveNew(w, C4);
    userDelete(w, C4);
    saveNew(w, C3);
    deleteCheck(w, C3);
    editOfF(w, C3);
    assert.deepEqual(w.ledger.identity.findings, []);
    commitEdit(w, C3);
    assertClean(checkRunInvariants(w.state, w.ledger));
  });
});

describe("still reported", () => {
  test("a delete check that found the path empty between the two files", () => {
    const w = new World();
    userDelete(w, C1);
    saveNew(w, C2);
    userDelete(w, C2);
    deleteCheck(w, null);
    saveNew(w, C3);
    deleteCheck(w, C3);
    editOfF(w, C3);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", CONFLICTING);
  });

  test("no delete check at all", () => {
    const w = new World();
    userDelete(w, C1);
    saveNew(w, C2);
    userDelete(w, C2);
    saveNew(w, C3);
    editOfF(w, C3);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", CONFLICTING);
  });

  test("the device read the file in between: it knew that file, and no delete is judged", () => {
    const w = new World();
    userDelete(w, C1);
    saveNew(w, C2);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    userDelete(w, C2);
    saveNew(w, C3);
    deleteCheck(w, C3);
    editOfF(w, C3);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", CONFLICTING);
    assert.ok(
      w.ledger.log.deletes.every((d) => !w.ledger.isUnobserved(d)),
      "no delete is judged never taken in when the fold fails",
    );
  });

  test("the device queued a delete of F after the user's delete", () => {
    const w = new World();
    userDelete(w, C1);
    saveNew(w, C2);
    userDelete(w, C2);
    saveNew(w, C3);
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
    deleteCheck(w, C3);
    editOfF(w, C3);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", CONFLICTING);
  });

  test("the file in between was renamed onto the path, not saved there (decision AI)", () => {
    const w = new World();
    saveNew(w, C2, Q);
    userDelete(w, C1);
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
    userDelete(w, C2);
    saveNew(w, C3);
    deleteCheck(w, C3);
    editOfF(w, C3);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", CONFLICTING);
  });

  test("the last file is one the device queued as its own create and the user renamed onto the path", () => {
    const w = new World();
    saveNew(w, C3, Q);
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C3 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OQ"),
      contentHash: C3,
      target: { path: Q },
    });
    userDelete(w, C1);
    saveNew(w, C2);
    userDelete(w, C2);
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
    deleteCheck(w, C3);
    editOfF(w, C3);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", CONFLICTING);
  });

  test("bytes of a file at another path sent as an edit of F", () => {
    const w = new World();
    userDelete(w, C1);
    saveNew(w, C2);
    userDelete(w, C2);
    saveNew(w, C3);
    saveNew(w, C5, Q);
    deleteCheck(w, C3);
    editOfF(w, C5, Q);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", CONFLICTING);
  });

  test("the bytes of the file in between, which is gone, sent as an edit of F", () => {
    const w = new World();
    userDelete(w, C1);
    saveNew(w, C2);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    userDelete(w, C2);
    saveNew(w, C3);
    deleteCheck(w, C3);
    editOfF(w, C2, null);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", CONFLICTING);
  });
});
