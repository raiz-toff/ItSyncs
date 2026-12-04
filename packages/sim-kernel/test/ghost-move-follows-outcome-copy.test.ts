/**
 * Owner decision C (2026-11-22, FR-030): a move queued behind a create or edit that ends as
 * `conflict-copy` follows the copy. Seed 380: the create carried a version of a logical file that
 * already has a server file, so the copy G is a member of that file's family, not the file itself.
 * The device's move of G to the path the user moved the file to traces to that user move.
 *
 * Still reported: a move sent before the copy was acknowledged, no user move of the file to that
 * path, a move of the copy to another path, and a copy of another logical file's content.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { A, C1, C2, C3, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");
const X = path("notes/x.md");
const Y = path("notes/y.md");
const S = path("notes/s.md");
const RG1 = rev("RG1");

interface Options {
  /** The user moved the file to X on A, behind the create. */
  readonly userMove?: boolean;
  /** The create's conflict-copy result reached A before the move was sent. */
  readonly acknowledged?: boolean;
  /** Where A's move puts the copy. */
  readonly moveTo?: typeof X;
  /** The create carries another file's content, saved at S on A. */
  readonly otherContent?: boolean;
}

/** A creates P with the user's C2; the server keeps it as copy G at Q; A moves G. */
function moveOfOutcomeCopy(options: Options = {}): World {
  const w = new World();
  const at = options.otherContent ? S : P;
  const hash = options.otherContent ? C3 : C2;
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: options.otherContent ? null : C1,
    priorLocalHash: options.otherContent ? null : C1,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
  if (options.userMove ?? true) {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: false });
  }
  w.commit({ op: "OC", rev: "RG1", kind: "conflict-copy", hash, file: G, path: Q });
  w.decide(A, "OC", "create", "conflict-copy", { hash, revisions: [RG1], file: null, path: at });
  if (options.acknowledged ?? true) w.acknowledge(A, "OC", "conflict-copy", RG1, hash);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: G,
    path: options.moveTo ?? X,
    base: RG1,
    contentHash: null,
  });
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("decision C: a move behind a create answered conflict-copy follows the copy", () => {
  test("the move of the copy to the path the user moved the file to traces to the user", () => {
    const w = moveOfOutcomeCopy();
    assert.notEqual(w.ledger.identity.linkOf(G), null);
    assert.deepEqual(clauses(w), []);
  });

  test("still reported: the move was sent before the copy was acknowledged", () => {
    assert.ok(clauses(moveOfOutcomeCopy({ acknowledged: false })).includes("G4:no-provenance"));
  });

  test("still reported: the user never moved the file", () => {
    assert.ok(clauses(moveOfOutcomeCopy({ userMove: false })).includes("G4:no-provenance"));
  });

  test("still reported: the copy is moved to a path the user did not choose", () => {
    assert.ok(clauses(moveOfOutcomeCopy({ moveTo: Y })).includes("G4:no-provenance"));
  });

  test("still reported: the copy holds another file's content, and the user moved this file", () => {
    assert.ok(clauses(moveOfOutcomeCopy({ otherContent: true })).includes("G4:no-provenance"));
  });
});

describe("FR-030: later saves of content a create answered conflict-copy kept go to the copy", () => {
  const editOfCopy = (ownSave: boolean): World => {
    const w = moveOfOutcomeCopy({ userMove: false, moveTo: X });
    // Drop the move's finding: this run is about the edit only.
    const before = clauses(w).length;
    if (ownSave) {
      w.ledger.recordUserSave({
        device: A,
        path: P,
        contentHash: C3,
        derivedFromHash: C2,
        priorLocalHash: C2,
      });
      w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
    } else {
      w.ledger.recordUserSave({
        device: A,
        path: S,
        contentHash: C3,
        derivedFromHash: null,
        priorLocalHash: null,
      });
      w.ledger.recordVaultRead({ device: A, path: S, contentHash: C3 });
    }
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: G,
      path: null,
      base: RG1,
      contentHash: C3,
    });
    assert.equal(before, 1, "only the unrequested move was reported before the edit");
    return w;
  };

  test("an edit of the copy with the user's next save of that file traces to it", () => {
    assert.deepEqual(clauses(editOfCopy(true)).slice(1), []);
  });

  test("still reported: an edit of the copy with another file's bytes", () => {
    assert.deepEqual(clauses(editOfCopy(false)).slice(1), ["G3:conflicting-link"]);
  });
});
