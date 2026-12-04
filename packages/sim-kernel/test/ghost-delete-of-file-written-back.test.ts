/**
 * FR-045 with owner decision G (seeds 1379, 1842, 1921 and 1002): the user deleted a file behind a
 * conflict copy, so that delete follows the copy, and the device had not sent the copy's delete yet.
 * The device then wrote the original's current content back, and the user deleted that file. The
 * device's delete of the original is the second user delete's; the older one was never about the
 * original and hides nothing.
 *
 * Still reported: a delete of another file, a second delete for one user delete, no second user
 * delete, one of another local file, one of a file the device had not written back (the user's own
 * new file there), one of the copy's content, one the device never took in, and one made after the
 * send.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, FileId, VaultPath } from "@obsidockd/protocol";
import { checkInv3 } from "#src/invariants/journal.js";
import {
  A,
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

const G = file("G");
const H = file("H");
const COPY = path("notes/a-copy.md");
const X = path("notes/x.md");
const RG1 = rev("RG1");
const R2 = rev("R2");

function userDelete(w: World, at: VaultPath, localHash: ContentHash): void {
  w.ledger.recordUserDelete({ device: A, path: at, localHash });
}

function userSave(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

function sendDelete(w: World, id: string, target: FileId): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: target,
    path: target === G ? COPY : P,
    base: target === G ? RG1 : R2,
    contentHash: null,
  });
}

/** A's C2 over F ends as copy G, behind which the user deleted it. */
function deletedBehindCopy(): World {
  const w = new World();
  w.commit({ op: "OH", rev: "RH", kind: "create", hash: C4, file: H, path: X });
  w.ledger.recordDelivery({ device: A, file: H, revision: rev("RH"), path: X });
  w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C4 });
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  userDelete(w, P, C2);
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  return w;
}

/** The same, then A fetches F's current C3 and writes it back at P. */
function writtenBack(): World {
  const w = deletedBehindCopy();
  w.ledger.recordDelivery({ device: A, file: F, revision: R2, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);
const REPORTED = ["G4:unrequested-delete"];

describe("the user deleted the file the device wrote back after a delete that follows a copy", () => {
  test("seed 1379 shape: the delete of the original is the user's, and so is the copy's after it", () => {
    const w = writtenBack();
    userDelete(w, P, C3);
    sendDelete(w, "O5", F);
    sendDelete(w, "O6", G);
    assert.deepEqual(clauses(w), []);
  });

  test("the user saved over the file written back, then deleted it", () => {
    const w = writtenBack();
    userSave(w, P, C4, C3);
    userDelete(w, P, C4);
    sendDelete(w, "O5", F);
    assert.deepEqual(clauses(w), []);
  });

  test("the commit of the original's delete is traced to that user delete (INV-3)", () => {
    const w = writtenBack();
    userDelete(w, P, C3);
    sendDelete(w, "O5", F);
    w.commit({ op: "O5", rev: "R3", kind: "delete", hash: C3, state: "deleted" });
    w.decide(A, "O5", "delete", "committed", { base: R2, revisions: [rev("R3")] });
    assert.deepEqual(checkInv3(w.state, w.ledger), []);
  });

  test("still reported: the same user delete used twice", () => {
    const w = writtenBack();
    userDelete(w, P, C3);
    sendDelete(w, "O5", F);
    sendDelete(w, "O6", F);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: a delete of another file", () => {
    const w = writtenBack();
    userDelete(w, P, C3);
    sendDelete(w, "O5", H);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: no second user delete", () => {
    const w = writtenBack();
    sendDelete(w, "O5", F);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the user's second delete was of another local file", () => {
    const w = writtenBack();
    userDelete(w, X, C4);
    sendDelete(w, "O5", F);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the device had written nothing back before the second delete", () => {
    const w = deletedBehindCopy();
    userSave(w, P, C4, null);
    userDelete(w, P, C4);
    sendDelete(w, "O5", F);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the device never took the second delete in (decision F)", () => {
    const w = writtenBack();
    userDelete(w, P, C3);
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    sendDelete(w, "O5", F);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the second delete was made after the send", () => {
    const w = writtenBack();
    sendDelete(w, "O5", F);
    userDelete(w, P, C3);
    assert.deepEqual(clauses(w), REPORTED);
  });
});
