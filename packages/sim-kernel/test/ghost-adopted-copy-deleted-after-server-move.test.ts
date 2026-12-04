/**
 * FR-030 (seed 5008, device C): the user deletes an adopted conflict copy where the device keeps it,
 * after the server moved the copy's file elsewhere, which the device could not apply yet. The
 * device's own rename had put the adopted copy at that path, the copy's server path then, and one
 * local file stood there until the delete. So the delete is the adopted copy's: it explains a delete
 * of the copy's server file and never one of the original's.
 *
 * Still reported: a delete of the original; a delete of the copy when the user deleted the original's
 * local file, when another local file had taken the copy's place, or when the device had moved
 * nothing there; and a second delete for one ask.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FileId } from "@obsidockd/protocol";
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
const ELSEWHERE = path("notes/b.md");
const AWAY = path("daily/z.md");
const RG1 = rev("RG1");
const RG2 = rev("RG2");

interface Shape {
  readonly deleted?: "copy" | "original" | "another-there";
  /** Whether the device renamed its local file to the copy's path. */
  readonly renamed?: boolean;
}

/** A adopted copy G at Q; the web moved G's server file away; then the user deletes a file. */
function world(shape: Shape = {}): World {
  const { deleted = "copy", renamed = true } = shape;
  const w = new World();
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.sendConflictCopy(A, "O3", C2, R1);
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  if (renamed) {
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  }
  w.commit({
    op: "OW",
    rev: "RG2",
    kind: "move",
    hash: C2,
    file: G,
    path: ELSEWHERE,
    origin: "web",
  });
  if (deleted === "original") w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  else if (deleted === "copy") {
    w.ledger.recordUserDelete({ device: A, path: renamed ? Q : P, localHash: C2 });
  } else {
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: AWAY, leavesSyncedSet: false });
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C4,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C4 });
  }
  return w;
}

function sendDelete(w: World, target: FileId, id = "OD"): string[] {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: target,
    path: target === G ? ELSEWHERE : P,
    base: target === G ? RG2 : rev("R2"),
    contentHash: null,
  });
  return w.ledger.identity.findings
    .map((finding) => finding.clause)
    .filter((clause) => clause === "G4:unrequested-delete");
}

describe("FR-030: the user deletes an adopted copy that the server moved elsewhere", () => {
  test("it explains the delete of the copy's file, and its commit", () => {
    const w = world();
    assert.deepEqual(sendDelete(w, G), []);
    w.commit({
      op: "OD",
      rev: "RG3",
      kind: "delete",
      hash: C2,
      file: G,
      path: ELSEWHERE,
      state: "deleted",
    });
    assert.deepEqual(
      checkInv3(w.state, w.ledger).map((f) => f.clause),
      [],
    );
  });

  test("still reported: a delete of the original", () => {
    assert.deepEqual(sendDelete(world(), F), ["G4:unrequested-delete"]);
  });

  for (const [name, shape] of [
    ["the user deleted the original's local file", { deleted: "original" }],
    ["another local file had taken the copy's place", { deleted: "another-there" }],
    ["the device had renamed nothing there", { renamed: false }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.deepEqual(sendDelete(world(shape), G), ["G4:unrequested-delete"]);
    });
  }

  test("still reported: a second delete for one ask", () => {
    const w = world();
    sendDelete(w, G);
    assert.deepEqual(sendDelete(w, G, "OD2"), ["G4:unrequested-delete"]);
  });
});
