/**
 * INV-1, FR-044 and FR-134 with rule 2a (user-choices seeds 80 and 1469): device A reports F missing at P and
 * the user chose to download it again. The server has moved F to Q, where A keeps the user's file G, whose
 * own move there the server refused. A writes nothing over G, so the choice waits and F's missing item
 * explains its absence while that refusal stands.
 *
 * Still reported: no refusal, one of a move to another path, one of another device's, G gone from Q, and
 * a missing item with no cause.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("inbox.md");
const R = path("todo.md");
const S = path("daily/s.md");

interface Shape {
  readonly refusedAt?: typeof P | null;
  readonly by?: typeof A;
  readonly gone?: boolean;
  readonly cause?: boolean;
  readonly chosen?: boolean;
}

function absent(shape: Shape = {}): number {
  const { refusedAt = Q, by = A, gone = false, cause = true, chosen = true } = shape;
  const w = new World();
  if (cause) w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
  w.ledger.recordUserSave({
    device: A,
    path: R,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: R, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: R,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: C2, file: G, path: R });
  w.acknowledge(A, "OC", "committed", rev("RG"), C2);
  w.ledger.recordUserMove({ device: A, fromPath: R, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({
    device: A,
    files: [G],
    queued: [],
    kind: "move",
    toPaths: [Q],
  });
  w.commit({ op: "OM", rev: "RF", kind: "move", hash: C1, path: Q, origin: "web" });
  if (refusedAt !== null) {
    w.ledger.recordOperationSent({
      device: by,
      operationId: op("OR"),
      kind: "move",
      file: G,
      path: refusedAt,
      base: rev("RG"),
      contentHash: null,
    });
    w.decide(by, "OR", "move", "path-collision", { file: null, path: null });
  }
  if (chosen) w.ledger.recordDownloadAgainChoice({ device: A, file: F });
  if (gone) w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: S, leavesSyncedSet: false });
  const a = w.dev(A);
  a.files = gone ? [{ path: S, contentHash: C2 }] : [{ path: Q, contentHash: C2 }];
  a.bindings = [
    { file: F, path: P, baseHash: C1 },
    { file: G, path: gone ? S : Q, baseHash: C2 },
  ];
  a.items.push(
    { kind: "missing", path: P, file: F, contentHash: null },
    { kind: "blocked", path: P, file: F, contentHash: null, targetPath: Q },
  );
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.clause === "device:local-absent" && f.message.startsWith("device A: file F "),
  ).length;
}

describe("INV-1: a missing file chosen again whose server path a refused file holds", () => {
  test("user-choices seeds 80, 1469: the choice waits while the refusal stands", () => {
    assert.equal(absent(), 0);
  });

  test("as before without the choice", () => {
    assert.equal(absent({ chosen: false }), 0);
  });

  for (const [name, shape] of [
    ["no refusal", { refusedAt: null }],
    ["the server refused a move to another path", { refusedAt: S }],
    ["another device's move was refused", { by: B }],
    ["the refused file left the path", { gone: true }],
    ["a missing item with no cause", { cause: false }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.equal(absent(shape), 1);
    });
  }
});
