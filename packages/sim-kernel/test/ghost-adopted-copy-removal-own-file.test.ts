/**
 * FR-030 (checker audit A1 finding 1, A2 finding 2). After a conflict, device A holds two local
 * files of one logical file: notes/a.md (server file F) and notes/a-copy.md (its adopted conflict
 * copy, server file G). The ledger keeps both under F's logical file. The user's removal of the
 * adopted copy asks for a delete of G alone (`GhostLedger.removedOtherAdoptedCopy`); the audit's
 * tests hold that it no longer explains a delete of F. These are the cases next to it that the
 * checker must still accept: the user removes the original's own local file and A deletes F, the
 * user removes both and each delete names its own file, and a later move out of the synced set
 * from the path the copy once stood at, made after the copy's local file was already gone.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, FileId, RevisionId, VaultPath } from "@obsidockd/protocol";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");
const OUT = path("daily/a.md");
const OUT2 = path("daily/b.md");
const RG1 = rev("RG1");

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

/** Every INV-3 finding: G4 at the send, the trace at the commit. */
function inv3(w: World): string[] {
  return [
    ...w.ledger.identity.findings.map((f) => `${f.invariant} ${f.clause}`),
    ...checkInv3(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}`),
  ].filter((f) => f.startsWith("INV-3"));
}

describe("the user's removal of an adopted conflict copy asks for the copy's file alone (FR-030)", () => {
  test("near miss: the user deletes the original's file at P, and A's delete of F is accepted", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    sendDelete(w, "O5", F, P, rev("R2"), "R3", C3);
    assert.deepEqual(inv3(w), []);
  });

  test("near miss: the user moves the original's file at P out of the synced set, and A deletes F", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserMove({
      device: A,
      fromPath: P,
      toPath: OUT,
      leavesSyncedSet: true,
      localHash: C3,
    });
    sendDelete(w, "O5", F, P, rev("R2"), "R3", C3);
    assert.deepEqual(inv3(w), []);
  });

  test("the user deletes the copy and then the original: each delete names its own file, F's sent first", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    sendDelete(w, "O5", F, P, rev("R2"), "R3", C3);
    sendDelete(w, "O6", G, Q, RG1, "RG2", C2);
    assert.deepEqual(inv3(w), []);
  });

  test("the same with G's delete sent first", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    sendDelete(w, "O6", G, Q, RG1, "RG2", C2);
    sendDelete(w, "O5", F, P, rev("R2"), "R3", C3);
    assert.deepEqual(inv3(w), []);
  });

  test("still reported: the user removes only the copy, and A deletes both files", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    sendDelete(w, "O6", G, Q, RG1, "RG2", C2);
    sendDelete(w, "O5", F, P, rev("R2"), "R3", C3);
    assert.deepEqual(inv3(w), ["INV-3 G4:unrequested-delete", "INV-3 untraced-delete"]);
  });

  test("near miss: once the copy's file is gone, a move out from the path it stood at is the original's", () => {
    const w = new World();
    adopted(w);
    // The user moves the copy out, and A deletes G.
    w.ledger.recordUserMove({
      device: A,
      fromPath: Q,
      toPath: OUT,
      leavesSyncedSet: true,
      localHash: C2,
    });
    sendDelete(w, "O6", G, Q, RG1, "RG2", C2);
    // Then the user renames the original onto the freed path and moves it out too: A deletes F.
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordUserMove({
      device: A,
      fromPath: Q,
      toPath: OUT2,
      leavesSyncedSet: true,
      localHash: C3,
    });
    sendDelete(w, "O5", F, P, rev("R2"), "R3", C3);
    assert.deepEqual(inv3(w), []);
  });
});
