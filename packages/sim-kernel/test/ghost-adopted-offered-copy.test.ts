/**
 * FR-073 with FR-030 (seed 726 at full length, device C): a cold-start offer of the user's file was
 * answered with a conflict copy. After the reconcile the device read the file unchanged where it
 * offered it, adopted it as the copy and moved it to the copy's path itself. The user's later save
 * there is the copy's work, so the device sends it as an edit of the copy file, while the ledger
 * keeps the local file under the logical file it was saved in.
 *
 * Still reported: a copy the device did not move the file to, a move to another path, a move made
 * before the answer, other bytes moved, another local file with the same bytes moved instead, a
 * file saved over before the move, and an edit naming another copy.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { A, C1, C2, C3, C4, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const COPY = path("notes/a-copy.md");
const Q = path("notes/q.md");

interface Shape {
  /** Where the device's own move takes the file, or null when it makes none. */
  readonly movesTo?: typeof COPY | null;
  readonly moveFirst?: boolean;
  readonly movedBytes?: typeof C2;
  /** The user swaps the file for another local file with the same bytes before the move. */
  readonly swapped?: boolean;
  /** The user saves over the file after the answer, before the move. */
  readonly savedOver?: boolean;
  readonly editNames?: typeof G;
}

function run(shape: Shape): string[] {
  const w = new World();
  const save = (at: typeof P, hash: typeof C2, prior: typeof C2 | null): void => {
    w.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash: hash,
      derivedFromHash: prior,
      priorLocalHash: prior,
    });
  };
  const move = (): void => {
    const toPath = shape.movesTo === undefined ? COPY : shape.movesTo;
    if (toPath === null) return;
    const contentHash = shape.movedBytes ?? C2;
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath, contentHash });
  };
  save(P, C2, C1);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OO"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OO", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OO", "reconcile-offer", "conflict-copy", {
    path: P,
    hash: C2,
    revisions: [rev("RG")],
  });
  if (shape.moveFirst === true) move();
  w.acknowledge(A, "OO", "conflict-copy", rev("RG"), C2);
  if (shape.swapped === true) {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    save(P, C2, null);
  }
  if (shape.savedOver === true) save(P, C4, C2);
  if (shape.moveFirst !== true) {
    const standing = shape.savedOver === true ? C4 : C2;
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: standing });
    move();
  }
  // The user's next save in that local file, wherever it stands now.
  let standsAt: typeof P = shape.movesTo === undefined ? COPY : (shape.movesTo ?? P);
  if (shape.swapped === true) standsAt = Q;
  save(standsAt, C3, shape.savedOver === true ? C4 : C2);
  w.ledger.recordVaultRead({ device: A, path: standsAt, contentHash: C3 });
  const target = shape.editNames ?? G;
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C3,
    target: { file: target },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: target,
    path: null,
    base: rev("RG"),
    contentHash: C3,
  });
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

describe("an edit of the copy a device adopted after its cold-start offer (FR-073, seed 726)", () => {
  test("the save in the local file the device moved to the copy's path is the copy's edit", () => {
    assert.deepEqual(run({}), []);
  });

  const reported = ["G3:conflicting-link"];

  test("near miss: the device never moved the file to the copy's path", () => {
    assert.deepEqual(run({ movesTo: null }), reported);
  });

  test("near miss: the device moved the file to another path", () => {
    assert.deepEqual(run({ movesTo: Q }), reported);
  });

  test("near miss: the move came before the answer", () => {
    assert.deepEqual(run({ moveFirst: true }), reported);
  });

  test("near miss: the move took other bytes than the offered ones", () => {
    assert.deepEqual(run({ movedBytes: C4 }), reported);
  });

  test("near miss: another local file with the same bytes was moved, and the save is in the first", () => {
    assert.deepEqual(run({ swapped: true }), reported);
  });

  test("near miss: the user saved over the file before the move", () => {
    assert.deepEqual(run({ savedOver: true }), reported);
  });

  test("near miss: the edit names a file that is no copy of it", () => {
    const other = file("H");
    assert.deepEqual(run({ editNames: other }), ["G3:unknown-target"]);
  });
});
