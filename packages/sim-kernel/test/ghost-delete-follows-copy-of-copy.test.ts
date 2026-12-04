/**
 * Owner decision G with FR-030 (checker audit A1 finding 2, A2 finding 3; seed 793's shape). Device
 * A adopted conflict copy G at Q and holds F's content at P: two local files of one logical file.
 * The user saves the copy again; that edit of G goes stale and is pushed as a second copy H. A
 * delete the user makes before H is acknowledged follows H only when it removed the copied
 * content, the file at Q. A delete of the original's file at P names F. The audit's tests hold
 * that the delete at P no longer explains a delete of H; these are the cases next to it that the
 * checker must still accept, whatever order the user deleted in and the device sent in.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, FileId, RevisionId, VaultPath } from "@obsidockd/protocol";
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
const Q = path("notes/a-copy.md");
const Q2 = path("notes/a-copy-2.md");
const OUT = path("daily/a.md");
const RG1 = rev("RG1");
const RH1 = rev("RH1");

/** A's C2 ends as copy G at Q; A moves its file there and fetches F's current C3 at P. */
function adopted(w: World): void {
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
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
}

/**
 * The user saves C4 in the copy at Q; A's edit of G is stale. The user then removes local files,
 * in the order given, before A's conflict copy of C4 is acknowledged as H at Q2.
 */
function secondCopy(w: World, removes: readonly ("copy" | "original" | "copy-moved-out")[]): void {
  adopted(w);
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C4,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C4 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O4"),
    kind: "edit",
    file: G,
    path: null,
    base: RG1,
    contentHash: C4,
  });
  w.decide(A, "O4", "edit", "stale", { base: RG1, hash: C4, file: G, path: Q });
  for (const remove of removes) {
    if (remove === "copy") w.ledger.recordUserDelete({ device: A, path: Q, localHash: C4 });
    else if (remove === "original") {
      w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    } else {
      w.ledger.recordUserMove({
        device: A,
        fromPath: Q,
        toPath: OUT,
        leavesSyncedSet: true,
        localHash: C4,
      });
    }
  }
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O7"),
    kind: "conflict-copy",
    file: G,
    path: null,
    base: RG1,
    contentHash: C4,
  });
  w.commit({ op: "O7", rev: "RH1", kind: "conflict-copy", hash: C4, file: H, path: Q2 });
  w.decide(A, "O7", "conflict-copy", "conflict-copy", {
    base: RG1,
    hash: C4,
    file: G,
    path: Q,
    revisions: [RH1],
  });
  w.acknowledge(A, "O7", "conflict-copy", RH1, C4);
}

/** A's delete of `target`, sent and committed. */
function sendDelete(
  w: World,
  id: string,
  target: FileId,
  at: VaultPath,
  base: RevisionId,
  revName: string,
  hash: ContentHash,
): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: target,
    path: at,
    base,
    contentHash: null,
  });
  w.commit({
    op: id,
    rev: revName,
    kind: "delete",
    hash,
    file: target,
    path: at,
    state: "deleted",
  });
  w.decide(A, id, "delete", "committed", {
    base,
    file: target,
    path: at,
    revisions: [rev(revName)],
  });
}

const deleteOfH = (w: World): void => sendDelete(w, "O8", H, Q2, RH1, "RH2", C4);
const deleteOfF = (w: World): void => sendDelete(w, "O9", F, P, rev("R2"), "R3", C3);

/** Every INV-3 finding: G4 at the send, the trace at the commit. */
function inv3(w: World): string[] {
  return [
    ...w.ledger.identity.findings.map((f) => `${f.invariant} ${f.clause}`),
    ...checkInv3(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}`),
  ].filter((f) => f.startsWith("INV-3"));
}

const REPORTED = ["INV-3 G4:unrequested-delete", "INV-3 untraced-delete"];

describe("a delete behind a copy of an adopted copy follows it only when it removed the copied file", () => {
  test("near miss: the user deletes the copy's file at Q before H is acknowledged, and A deletes H", () => {
    const w = new World();
    secondCopy(w, ["copy"]);
    deleteOfH(w);
    assert.deepEqual(inv3(w), []);
  });

  test("near miss: the user moves the copy's file at Q out of the synced set, and A deletes H", () => {
    const w = new World();
    secondCopy(w, ["copy-moved-out"]);
    deleteOfH(w);
    assert.deepEqual(inv3(w), []);
  });

  test("seed 793 shape: the user deletes both files, the copy first; H's delete is sent first", () => {
    const w = new World();
    secondCopy(w, ["copy", "original"]);
    deleteOfH(w);
    deleteOfF(w);
    assert.deepEqual(inv3(w), []);
  });

  test("the user deletes both files, the original first; F's delete is sent first", () => {
    const w = new World();
    secondCopy(w, ["original", "copy"]);
    deleteOfF(w);
    deleteOfH(w);
    assert.deepEqual(inv3(w), []);
  });

  test("the user deletes both files, the copy first; F's delete is sent first", () => {
    const w = new World();
    secondCopy(w, ["copy", "original"]);
    deleteOfF(w);
    deleteOfH(w);
    assert.deepEqual(inv3(w), []);
  });

  test("the user deletes both files, the original first; H's delete is sent first", () => {
    const w = new World();
    secondCopy(w, ["original", "copy"]);
    deleteOfH(w);
    deleteOfF(w);
    assert.deepEqual(inv3(w), []);
  });

  test("still reported: the user deletes only the copy's file, and A deletes F as well", () => {
    const w = new World();
    secondCopy(w, ["copy"]);
    deleteOfH(w);
    deleteOfF(w);
    assert.deepEqual(inv3(w), REPORTED);
  });

  test("still reported: the user deletes only the original's file, and A deletes H as well", () => {
    const w = new World();
    secondCopy(w, ["original"]);
    deleteOfF(w);
    deleteOfH(w);
    assert.deepEqual(inv3(w), REPORTED);
  });
});
