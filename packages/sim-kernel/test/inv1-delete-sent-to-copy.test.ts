/**
 * INV-1, checker audit D finding 1, with owner decision G (seeds 33 and 422 at full length). Device
 * A's stale edit of F is pushed as conflict copy G. The user deletes the local file at P while the
 * copy is not yet acknowledged, so the delete is queued behind the copied operation and follows the
 * copy: once G is acknowledged, A sends it as G's delete, never F's. F stays live on the server at
 * P, and A, holding none of F's content, waits to place it there behind another file's refused
 * move onto P. `deleteNeverSent` must not count that delete as one A owes F.
 *
 * The near misses stay reported: the same set-up where A sends no delete of the copy at all, and
 * one where the delete A sends to the copy follows another user delete, not the one of P. The
 * audit's demonstration test (`audit-dropped-delete-under-occupier`, no copy at all) is unchanged.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { runSeedReport } from "#src/run-seed.js";
import {
  A,
  assertClean,
  assertFinding,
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
const Z = file("Z");
const Z_OLD = path("notes/z-old.md");
const RG1 = rev("RG1");

/**
 * A's C2 of F goes stale (B's C3 is F's head) and is pushed as copy G at Q. The user deletes P on A
 * before the copy is acknowledged when `deleteBeforeAck`, or after it otherwise. `sendCopyDelete`
 * says whether A then sends G's delete. Finally the user renames Z onto P and the server refuses
 * it: A keeps Z's blocked item at P, and F bound at P with nothing held and no local file.
 */
function shape(opts: { deleteBeforeAck: boolean; sendCopyDelete: boolean }): World {
  const w = new World();
  w.commit({ op: "OZ", rev: "RZ", kind: "create", hash: C4, file: Z, path: Z_OLD });
  w.syncDevices();
  w.ledger.recordSeedFile({ device: A, path: Z_OLD, contentHash: C4 });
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
  if (opts.deleteBeforeAck) w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  if (!opts.deleteBeforeAck) w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  if (opts.sendCopyDelete) {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OD"),
      kind: "delete",
      file: G,
      path: null,
      base: RG1,
      contentHash: null,
    });
    w.commit({
      op: "OD",
      rev: "RG2",
      kind: "delete",
      hash: C2,
      file: G,
      path: Q,
      state: "deleted",
    });
    w.decide(A, "OD", "delete", "committed", {
      base: RG1,
      file: G,
      path: Q,
      revisions: [rev("RG2")],
    });
    w.acknowledge(A, "OD", "committed", rev("RG2"), C2);
  }
  w.ledger.recordUserMove({ device: A, fromPath: Z_OLD, toPath: P, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({ device: A, files: [Z], queued: [], kind: "move" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: Z,
    path: P,
    base: rev("RZ"),
    contentHash: null,
  });
  w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
  const a = w.dev(A);
  a.files = [{ path: P, contentHash: C4 }];
  a.bindings = [
    { file: Z, path: P, baseHash: C4 },
    { file: F, path: P, baseHash: C1, unheld: true },
  ];
  a.items.push({ kind: "blocked", path: P, file: Z, contentHash: null, targetPath: null });
  return w;
}

const aboutF = (w: World) =>
  checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && /file F\b/.test(f.message),
  );

describe("INV-1: a user delete that followed a conflict copy was sent (decision G)", () => {
  test("the copy's delete carries the user's delete of P: F waits for the path", () => {
    assertClean(aboutF(shape({ deleteBeforeAck: true, sendCopyDelete: true })));
  });

  test("near miss: no delete of the copy was ever sent, so A still owes the delete", () => {
    const found = aboutF(shape({ deleteBeforeAck: true, sendCopyDelete: false }));
    assertFinding(found, "INV-1", "device:content", /file F/);
  });

  test("near miss: the user deleted P after the copy was acknowledged, so it names F", () => {
    const found = aboutF(shape({ deleteBeforeAck: false, sendCopyDelete: true }));
    assertFinding(found, "INV-1", "device:content", /file F/);
  });

  test("seed 33 (mixed) at full length: A's delete of copy Wp5d… is the user's delete", () => {
    const { result } = runSeedReport({ seed: 33, profile: "mixed" });
    assert.deepEqual(
      result.violations.map((v) => v.message),
      [],
    );
  });
});
