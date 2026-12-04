/**
 * FR-045 with FR-030 (seed 246, recovery, 91 actions, device C): once a conflict copy is
 * acknowledged as G, the device's local file stands at the copy's path Q while the ledger keeps it
 * under the original's logical file. When the user moves that file out of the synced set, the
 * device sends a delete of G (FR-045). The ledger holds the user's move under the original's
 * logical file, so the delete of G is the user's: the INV-3 trace, G4 and INV-11 accept it, and one
 * move explains one delete. A move from another path, one that stays inside the synced set, a
 * second delete, and a move the device made itself are still reported.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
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
const Q = path("notes/a-copy.md");
const X = path("notes/x.md");
const OUT = path("daily/a.md");
const RG1 = rev("RG1");

/** A's delete O5 of G at Q, committed. */
function deleteOfCopy(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O5"),
    kind: "delete",
    file: G,
    path: Q,
    base: RG1,
    contentHash: null,
  });
  w.commit({ op: "O5", rev: "RG3", kind: "delete", hash: C2, file: G, path: Q, state: "deleted" });
  w.decide(A, "O5", "delete", "committed", {
    base: RG1,
    file: G,
    path: Q,
    revisions: [rev("RG3")],
  });
}

/** A's C2 ends as copy G at Q; A moves its file there and fetches F's current C3 at P. */
function adopted(w: World): void {
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  copyOfC2(w);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
}

function copyOfC2(w: World): void {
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
}

function userSave(w: World, at: VaultPath, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
}

/** Every finding about A's delete O5: G4, the INV-3 trace and INV-11. */
function deleteFindings(w: World): string[] {
  const g4 = w.ledger.identity.findings
    .filter((f) => f.clause === "G4:unrequested-delete")
    .map((f) => `${f.invariant} ${f.clause}`);
  const inv3 = checkInv3(w.state, w.ledger)
    .filter((f) => f.clause === "untraced-delete")
    .map((f) => `${f.invariant} ${f.clause}`);
  const inv11 = checkInv11(w.state, w.ledger)
    .filter((f) => f.message.includes("O5"))
    .map((f) => `${f.invariant} ${f.clause}`);
  return [...g4, ...inv3, ...inv11];
}

const REPORTED = [
  "INV-3 G4:unrequested-delete",
  "INV-3 untraced-delete",
  "INV-11 unknown-derivation",
];

describe("a user move of the adopted copy out of the synced set, then A deletes G (FR-045, FR-030)", () => {
  test("seed 246 shape: the user moves the copy's file from Q into an excluded folder", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserMove({
      device: A,
      fromPath: Q,
      toPath: OUT,
      leavesSyncedSet: true,
      localHash: C2,
    });
    deleteOfCopy(w);
    assert.deepEqual(deleteFindings(w), []);
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
  });

  test("near miss: the user moves out the file at P, which is not where the copy stood", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserMove({
      device: A,
      fromPath: P,
      toPath: OUT,
      leavesSyncedSet: true,
      localHash: C3,
    });
    deleteOfCopy(w);
    assert.deepEqual(deleteFindings(w), REPORTED);
  });

  test("near miss: the user moves out an unrelated file of its own from another path", () => {
    const w = new World();
    adopted(w);
    userSave(w, X, C4);
    w.ledger.recordUserMove({
      device: A,
      fromPath: X,
      toPath: OUT,
      leavesSyncedSet: true,
      localHash: C4,
    });
    deleteOfCopy(w);
    assert.deepEqual(deleteFindings(w), REPORTED);
  });

  test("near miss: the user moves the copy's file to another path that stays in the synced set", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: X, leavesSyncedSet: false });
    deleteOfCopy(w);
    assert.deepEqual(deleteFindings(w), REPORTED);
  });

  test("near miss: the move out was made by the device, not the user", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordLocalMove({ device: A, fromPath: Q, toPath: OUT, contentHash: C2 });
    deleteOfCopy(w);
    assert.deepEqual(deleteFindings(w), REPORTED);
  });

  test("near miss: the move out was recorded after the delete was sent", () => {
    const w = new World();
    adopted(w);
    deleteOfCopy(w);
    w.ledger.recordUserMove({
      device: A,
      fromPath: Q,
      toPath: OUT,
      leavesSyncedSet: true,
      localHash: C2,
    });
    assert.deepEqual(deleteFindings(w), REPORTED);
  });

  test("near miss: one move out explains one delete of G only", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserMove({
      device: A,
      fromPath: Q,
      toPath: OUT,
      leavesSyncedSet: true,
      localHash: C2,
    });
    deleteOfCopy(w);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O6"),
      kind: "delete",
      file: G,
      path: Q,
      base: RG1,
      contentHash: null,
    });
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      ["G4:unrequested-delete"],
    );
  });
});

/**
 * Seed 271: the copy at Q and the original's file at P both leave the synced set with their folder,
 * and each one's delete is queued. Found again once the rules include the folder, each is a new file.
 */
describe("a folder move out of the synced set takes the original and its adopted copy (FR-045, FR-030)", () => {
  const OUT_COPY = path("daily/a-copy.md");

  function bothMovedOut(w: World, order: readonly ("copy" | "own")[]): void {
    adopted(w);
    for (const which of order) {
      w.ledger.recordUserMove({
        device: A,
        fromPath: which === "copy" ? Q : P,
        toPath: which === "copy" ? OUT_COPY : OUT,
        leavesSyncedSet: true,
        localHash: which === "copy" ? C2 : C3,
      });
    }
  }

  function queueDeletes(w: World, files: readonly (typeof F)[]): void {
    for (const named of files) {
      w.ledger.recordPathOperationQueued({
        device: A,
        files: [named],
        queued: [],
        kind: "delete",
      });
    }
  }

  function createAt(w: World, id: string, at: VaultPath, hash: ContentHash): string[] {
    w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op(id),
      kind: "create",
      file: null,
      path: at,
      base: null,
      contentHash: hash,
    });
    w.commit({ op: id, rev: `R${id}`, kind: "create", hash, file: file(`N${id}`), path: at });
    return w.ledger.identity.findings.map((f) => f.clause);
  }

  for (const order of [
    ["copy", "own"],
    ["own", "copy"],
  ] as const) {
    for (const deletes of [
      [F, G],
      [G, F],
    ]) {
      test(`moved ${order.join(" then ")}, deletes of ${deletes.join(" then ")}`, () => {
        const w = new World();
        bothMovedOut(w, order);
        queueDeletes(w, deletes);
        assert.deepEqual(createAt(w, "O7", OUT_COPY, C2), []);
        assert.deepEqual(createAt(w, "O8", OUT, C3), []);
      });
    }
  }

  test("near miss: no delete of the copy is queued, so a create of it is reported", () => {
    const w = new World();
    bothMovedOut(w, ["copy", "own"]);
    queueDeletes(w, [F]);
    assert.ok(createAt(w, "O7", OUT_COPY, C2).length > 0);
  });

  test("near miss: the copy stayed inside the synced set, so a create of it there is reported", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserMove({
      device: A,
      fromPath: P,
      toPath: OUT,
      leavesSyncedSet: true,
      localHash: C3,
    });
    queueDeletes(w, [F, G]);
    assert.ok(createAt(w, "O7", Q, C2).length > 0);
  });

  test("near miss: other bytes at the copy's place are reported", () => {
    const w = new World();
    bothMovedOut(w, ["copy", "own"]);
    queueDeletes(w, [F, G]);
    assert.ok(createAt(w, "O7", OUT_COPY, C4).length > 0);
  });
});
