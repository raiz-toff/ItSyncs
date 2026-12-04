/**
 * Owner decision G (2026-11-22, FR-030): a delete the user recorded after the copied operation
 * follows the conflict copy. The device retargets the queued delete to the copy file G
 * (`resolveSuccessors`), so the user's own version is deleted and stays in server history, and the
 * other device's version stays at F's path. The ledger (G4), the INV-3 delete trace and INV-11 all
 * trace that delete to the user's delete of F. Anything else is still reported.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, FileId, RevisionId, VaultPath } from "@obsidockd/protocol";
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
const H = file("H");
const Q = path("notes/a-copy.md");
const X = path("notes/x.md");
const RG1 = rev("RG1");
const RG2 = rev("RG2");

interface Options {
  /** When the user deleted F on A, if at all. */
  readonly ask: "behind" | "before" | "after-ack" | "none";
  /** The user saved again after the copied version, and that edit went to the copy first. */
  readonly later?: boolean;
  /** A crashed before it queued the user's delete, so it never took it in (decision F). */
  readonly unobserved?: boolean;
  /** The file A's delete names. */
  readonly target?: "copy" | "original";
}

/** A's delete O5 of a file, committed. */
function sendDelete(
  w: World,
  d: {
    readonly file: FileId;
    readonly at: VaultPath;
    readonly base: RevisionId;
    readonly hash: ContentHash;
    readonly revision: string;
  },
): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O5"),
    kind: "delete",
    file: d.file,
    path: d.at,
    base: d.base,
    contentHash: null,
  });
  w.commit({
    op: "O5",
    rev: d.revision,
    kind: "delete",
    hash: d.hash,
    file: d.file,
    path: d.at,
    state: "deleted",
  });
  w.decide(A, "O5", "delete", "committed", {
    base: d.base,
    file: d.file,
    path: d.at,
    revisions: [rev(d.revision)],
  });
}

/** A's conflict copy O3 of C2, committed as G at Q and acknowledged. */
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

/** A's edit O4 of copy G to C4, committed and acknowledged. */
function editOfCopy(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O4"),
    kind: "edit",
    file: G,
    path: null,
    base: RG1,
    contentHash: C4,
  });
  w.commit({ op: "O4", rev: "RG2", kind: "edit", hash: C4, file: G, path: Q });
  w.decide(A, "O4", "edit", "committed", {
    base: RG1,
    hash: C4,
    file: G,
    path: Q,
    revisions: [RG2],
  });
  w.acknowledge(A, "O4", "committed", RG2, C4);
}

function userSave(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
}

/**
 * A saves C2 over F and sends it as an edit; B's edit to C3 commits first, so A's edit is stale
 * and A's C2 is pushed as a conflict copy, acknowledged as G at Q. A then sends a delete.
 */
function copyThenDelete(options: Options): World {
  const w = new World();
  const { ask, later = false, target = "copy" } = options;
  if (ask === "before") {
    // The user deleted F, and the device fetched F again before the user saved over it.
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  }
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  if (later) userSave(w, P, C4, C2);
  const held: ContentHash = later ? C4 : C2;
  if (ask === "behind") {
    w.ledger.recordUserDelete({ device: A, path: P, localHash: held });
    if (options.unobserved === true) {
      w.ledger.recordDeviceCrash({ device: A });
      w.ledger.judgeUnobserved(A);
    }
  }
  copyOfC2(w);
  if (ask === "after-ack") w.ledger.recordUserDelete({ device: A, path: P, localHash: held });
  if (later) editOfCopy(w);
  if (target === "copy") {
    sendDelete(w, { file: G, at: Q, base: later ? RG2 : RG1, hash: held, revision: "RG3" });
  } else {
    sendDelete(w, { file: F, at: P, base: rev("R2"), hash: C3, revision: "R3" });
  }
  return w;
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

const REPORTED = ["INV-3 G4:unrequested-delete", "INV-3 untraced-delete"];
const NO_DELETE = [...REPORTED, "INV-11 unknown-derivation"];

describe("owner decision G: a delete queued behind a conflict copy follows the copy (FR-030)", () => {
  test("edit then delete: the delete of the copy traces to the user's delete of F", () => {
    const w = copyThenDelete({ ask: "behind" });
    assert.deepEqual(deleteFindings(w), []);
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
  });

  test("edit, edit, delete: the later edit and then the delete both go to the copy", () => {
    const w = copyThenDelete({ ask: "behind", later: true });
    assert.deepEqual(deleteFindings(w), []);
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
  });

  test("a move out of the synced set queued behind the copy is a delete of the copy too (FR-045)", () => {
    const w = new World();
    w.userEdit(A, "O2", C2, R1, C1);
    w.edit(B, "OB", "R2", C3, R1, C1);
    w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
    w.ledger.recordUserMove({
      device: A,
      fromPath: P,
      toPath: path("outside/a.md"),
      leavesSyncedSet: true,
      localHash: C2,
    });
    copyOfC2(w);
    sendDelete(w, { file: G, at: Q, base: RG1, hash: C2, revision: "RG3" });
    assert.deepEqual(deleteFindings(w), []);
  });

  test("create, edit, delete: the delete of the copy a create was answered with traces to the user (FR-143)", () => {
    // A creates X while B's create of X commits first, so A's create is answered with copy G.
    const w = new World();
    userSave(w, X, C2, null);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OA"),
      kind: "create",
      file: null,
      path: X,
      base: null,
      contentHash: C2,
    });
    w.ledger.recordUserSave({
      device: B,
      path: X,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: B, path: X, contentHash: C3 });
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("OB"),
      kind: "create",
      file: null,
      path: X,
      base: null,
      contentHash: C3,
    });
    w.commit({ op: "OB", rev: "RH", kind: "create", hash: C3, file: H, path: X });
    userSave(w, X, C4, C2);
    w.ledger.recordUserDelete({ device: A, path: X, localHash: C4 });
    w.commit({ op: "OA", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
    w.decide(A, "OA", "create", "conflict-copy", { hash: C2, file: G, path: X, revisions: [RG1] });
    w.acknowledge(A, "OA", "conflict-copy", RG1, C2);
    editOfCopy(w);
    sendDelete(w, { file: G, at: Q, base: RG2, hash: C4, revision: "RG3" });
    assert.deepEqual(deleteFindings(w), []);
  });

  test("near miss: a delete of the copy the user never asked for is reported", () => {
    const w = copyThenDelete({ ask: "none" });
    assert.deepEqual(deleteFindings(w), NO_DELETE);
  });

  test("near miss: the delete that follows the copy never deletes the original file F", () => {
    const w = copyThenDelete({ ask: "behind", target: "original" });
    assert.deepEqual(
      deleteFindings(w).filter((f) => f.startsWith("INV-3")),
      REPORTED,
    );
  });

  test("near miss: a delete the user recorded before the copied operation does not follow it", () => {
    const w = copyThenDelete({ ask: "before" });
    assert.deepEqual(deleteFindings(w), NO_DELETE);
  });

  test("near miss: a delete recorded once the copy was acknowledged does not follow it", () => {
    const w = copyThenDelete({ ask: "after-ack" });
    assert.deepEqual(deleteFindings(w), NO_DELETE);
  });

  test("a delete recorded once the copy was acknowledged is still a delete of F", () => {
    const w = copyThenDelete({ ask: "after-ack", target: "original" });
    assert.deepEqual(
      deleteFindings(w).filter((f) => f.startsWith("INV-3")),
      [],
    );
  });

  test("near miss: a delete the device never took in asks for nothing (decision F)", () => {
    const w = copyThenDelete({ ask: "behind", unobserved: true });
    assert.deepEqual(deleteFindings(w), NO_DELETE);
  });
});

/**
 * FR-030 (seed 578, high-sequence, 8 actions): once A's conflict copy is acknowledged as G, A moves
 * its local file to the copy's path Q and fetches F's current version at P. The user then deletes
 * the file at Q, which is G on A, so A's delete of G is the user's. The INV-3 trace, G4 and INV-11
 * all accept it. A delete of the file at P, or of another file the user kept at Q, is still not a
 * delete of G.
 */
describe("a user delete of the adopted copy at its path, after the copy was acknowledged (FR-030)", () => {
  /** A's C2 ends as copy G at Q; A moves its file there and fetches F's current C3 at P. */
  function adopted(w: World): void {
    w.userEdit(A, "O2", C2, R1, C1);
    w.edit(B, "OB", "R2", C3, R1, C1);
    w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
    copyOfC2(w);
    w.ledger.recordLocalMove({
      device: A,
      fromPath: P,
      toPath: Q,
      contentHash: C2,
    });
    w.ledger.recordDelivery({
      device: A,
      file: F,
      revision: rev("R2"),
      path: P,
    });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  }

  test("seed 578 shape: the user deletes the copy at Q, and A deletes G", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    sendDelete(w, { file: G, at: Q, base: RG1, hash: C2, revision: "RG3" });
    assert.deepEqual(deleteFindings(w), []);
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
  });

  // Seed 269: the user renamed the adopted copy and deleted it before A had sent the move, which
  // the server then refused as stale. The file deleted at X is still the copy.
  test("the user renames the copy to X and deletes it there, and A deletes G", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: X, leavesSyncedSet: false });
    w.ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
    sendDelete(w, { file: G, at: Q, base: RG1, hash: C2, revision: "RG3" });
    assert.deepEqual(deleteFindings(w), []);
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
  });

  test("near miss: the user renames F's file from P to X and deletes it there, and A deletes G", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: false });
    w.ledger.recordUserDelete({ device: A, path: X, localHash: C3 });
    sendDelete(w, { file: G, at: Q, base: RG1, hash: C2, revision: "RG3" });
    assert.deepEqual(
      deleteFindings(w).filter((f) => f.startsWith("INV-3")),
      REPORTED,
    );
  });

  test("near miss: the user renames the copy to X, and deletes nothing there", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: X, leavesSyncedSet: false });
    sendDelete(w, { file: G, at: Q, base: RG1, hash: C2, revision: "RG3" });
    assert.deepEqual(
      deleteFindings(w).filter((f) => f.startsWith("INV-3")),
      REPORTED,
    );
  });

  test("near miss: the user deletes F's file at P, and A deletes G instead", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    sendDelete(w, { file: G, at: Q, base: RG1, hash: C2, revision: "RG3" });
    assert.deepEqual(
      deleteFindings(w).filter((f) => f.startsWith("INV-3")),
      REPORTED,
    );
  });

  test("near miss: one delete of the copy explains one delete of G only", () => {
    const w = new World();
    adopted(w);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    sendDelete(w, { file: G, at: Q, base: RG1, hash: C2, revision: "RG3" });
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

  test("near miss: the file the user deletes at Q is one of its own, not the copy", () => {
    const w = new World();
    w.userEdit(A, "O2", C2, R1, C1);
    w.edit(B, "OB", "R2", C3, R1, C1);
    w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
    userSave(w, Q, C4, null);
    copyOfC2(w);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C4 });
    sendDelete(w, { file: G, at: Q, base: RG1, hash: C2, revision: "RG3" });
    assert.deepEqual(
      deleteFindings(w).filter((f) => f.startsWith("INV-3")),
      REPORTED,
    );
  });
});
