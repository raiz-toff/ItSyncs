/**
 * Near misses of `audit-replayed-move.test.ts` (checker audit F2, finding 2; rule G9 for a user
 * move): a user move explains a device's move only while no other operation has carried out that
 * move or a later move of the same file.
 *
 * Accepted: the user really moved the file back; a move the server refused is sent again under a
 * new operation (FR-033 sends the members of a refused folder move again that way).
 * Still reported: a move sent again under a new operation once the server has it; an older rename
 * sent after a newer one was carried out, also when the older one was refused.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RevisionId, VaultPath } from "@obsidockd/protocol";
import { checkRunInvariants } from "#src/invariants/index.js";
import { A, C1, F, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const S = path("later/a.md");
const Z = path("elsewhere/a.md");

function sendMove(w: World, id: string, base: RevisionId, to: VaultPath): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "move",
    file: F,
    path: to,
    base,
    contentHash: null,
  });
}

/** The server commits the move `id` of F to `to` and tells A. */
function commitMove(w: World, id: string, name: string, base: RevisionId, to: VaultPath): void {
  w.commit({ op: id, rev: name, kind: "move", hash: C1, path: to });
  w.decide(A, id, "move", "committed", { base, path: to, revisions: [rev(name)] });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev(name), path: to });
  // The fixture's commit leaves the plain file at the old path; the server moved it.
  w.state.server.plainFiles = [{ path: to, kind: "file", contentHash: C1 }];
}

function deviceMove(w: World, id: string, name: string, base: RevisionId, to: VaultPath): void {
  sendMove(w, id, base, to);
  commitMove(w, id, name, base, to);
}

const userMove = (w: World, fromPath: VaultPath, toPath: VaultPath): void => {
  w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false });
};

const clauses = (w: World): string[] =>
  checkRunInvariants(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}`);

describe("G4/G9: one user move explains one carried-out move of the device", () => {
  test("accepted: the user moved the file back, and the device sends that third move", () => {
    const w = new World();
    userMove(w, P, Q);
    deviceMove(w, "M1", "R2", R1, Q);
    userMove(w, Q, S);
    deviceMove(w, "M2", "R3", rev("R2"), S);
    userMove(w, S, Q);
    deviceMove(w, "M3", "R4", rev("R3"), Q);
    w.syncDevices();
    assert.deepEqual(clauses(w), []);
  });

  test("accepted: three renames made before the device sent any of them, sent in order", () => {
    const w = new World();
    userMove(w, P, Q);
    userMove(w, Q, S);
    userMove(w, S, Q);
    deviceMove(w, "M1", "R2", R1, Q);
    deviceMove(w, "M2", "R3", rev("R2"), S);
    deviceMove(w, "M3", "R4", rev("R3"), Q);
    w.syncDevices();
    assert.deepEqual(clauses(w), []);
  });

  test("accepted: a move the server refused is sent again under a new operation", () => {
    const w = new World();
    userMove(w, P, Q);
    sendMove(w, "M1", R1, Q);
    w.decide(A, "M1", "move", "path-rejected", { base: R1, path: Q });
    deviceMove(w, "M1b", "R2", R1, Q);
    w.syncDevices();
    assert.deepEqual(
      clauses(w).filter((clause) => clause.startsWith("INV-7")),
      [],
    );
  });

  test("still reported: the move sent again under a new operation once the server has it", () => {
    const w = new World();
    userMove(w, P, Q);
    deviceMove(w, "M1", "R2", R1, Q);
    // Another device's move took the file on; the harness seeds it. A follows it locally.
    w.commit({ op: "seed-move", rev: "R3", kind: "move", hash: C1, path: Z });
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R3"), path: Z });
    w.ledger.recordLocalMove({ device: A, fromPath: Q, toPath: Z, contentHash: C1 });
    // No user action on A. The device moves the file back to Q under a new operation.
    deviceMove(w, "M1b", "R4", rev("R3"), Q);
    w.ledger.recordLocalMove({ device: A, fromPath: Z, toPath: Q, contentHash: C1 });
    w.syncDevices();
    assert.ok(clauses(w).includes("INV-7 G4:no-provenance"), JSON.stringify(clauses(w)));
  });

  test("still reported: a refused older rename sent after the newer one was carried out", () => {
    const w = new World();
    userMove(w, P, Q);
    sendMove(w, "M1", R1, Q);
    w.decide(A, "M1", "move", "path-rejected", { base: R1, path: Q });
    userMove(w, Q, S);
    deviceMove(w, "M2", "R2", R1, S);
    // No user action. The device sends the first rename again under a new operation.
    deviceMove(w, "M1b", "R3", rev("R2"), Q);
    w.ledger.recordLocalMove({ device: A, fromPath: S, toPath: Q, contentHash: C1 });
    w.syncDevices();
    assert.ok(clauses(w).includes("INV-7 G4:no-provenance"), JSON.stringify(clauses(w)));
  });
});
