/**
 * INV-1, FR-068, FR-073 and decision F (user-choices seeds 190 and 149), as seed 1871: the server committed the
 * device's reconcile offer as a new file G, beside F, or as a conflict copy G to whose path the device moved
 * the offered local file. The user then deleted that file, or moved it away, and the device never took it in.
 * That explains G's missing item where G is.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, C3, F, file, op, P, path, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");
const K = path("notes/a-copy.md");
const M = path("notes/moved.md");

interface Shape {
  readonly copy?: boolean;
  readonly adopted?: boolean | "other bytes";
  readonly removal?: "delete" | "move" | null;
  readonly at?: typeof P;
  readonly early?: boolean;
  readonly crash?: boolean;
  readonly chosen?: boolean;
}

function missing(shape: Shape = {}): number {
  const { copy = false, adopted = true, removal = "delete", early = false } = shape;
  const { crash = true, chosen = false } = shape;
  const where = copy ? K : P;
  const at = shape.at ?? where;
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: F },
  });
  w.commit({ op: "O-web", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  const remove = () => {
    if (removal === "delete") w.ledger.recordUserDelete({ device: A, path: at, localHash: C2 });
    if (removal === "move") {
      w.ledger.recordUserMove({ device: A, fromPath: at, toPath: M, leavesSyncedSet: false });
      w.ledger.recordUserDelete({ device: A, path: M, localHash: C2 });
    }
  };
  if (early) remove();
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
    fromQueuedOperation: true,
  });
  const kind = copy ? "conflict-copy" : "create";
  w.commit({ op: "OF", rev: "RG", kind, hash: C2, file: G, path: where });
  w.acknowledge(A, "OF", copy ? "conflict-copy" : "committed", "RG" as never, C2);
  if (copy && adopted !== false) {
    const contentHash = adopted === "other bytes" ? C3 : C2;
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: K, contentHash });
  }
  if (!early) remove();
  if (crash) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  if (chosen) w.ledger.recordDownloadAgainChoice({ device: A, file: G });
  for (const device of [A, B]) {
    const d = w.dev(device);
    d.files = [{ path: Q, contentHash: C1 }];
    d.bindings = [
      { file: F, path: Q, baseHash: C1 },
      { file: G, path: where, baseHash: C2 },
    ];
  }
  w.dev(B).files.push({ path: where, contentHash: C2 });
  w.dev(A).items.push({ kind: "missing", path: where, file: G, contentHash: null });
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.clause === "device:local-absent" && f.message.includes(`file ${G} `),
  ).length;
}

describe("the missing new file of an offer whose file the user removed unseen", () => {
  for (const copy of [false, true]) {
    const what = copy ? "a conflict copy" : "a new file";
    test(`${what}: a delete and a move explain it`, () => {
      assert.equal(missing({ copy }), 0);
      assert.equal(missing({ copy, removal: "move" }), 0);
    });
    for (const [name, shape] of [
      ["nothing removed", { removal: null }],
      ["removed elsewhere", { at: Q }],
      ["removed before the offer", { early: true }],
      ["the device took the removal in", { crash: false }],
      ["the user asked for the file again since", { chosen: true }],
    ] as [string, Shape][]) {
      test(`${what}: still reported: ${name}`, () => {
        assert.equal(missing({ ...shape, copy }), 1);
      });
    }
  }

  test("still reported: the device never moved the offered file to the copy's path, or other bytes", () => {
    assert.equal(missing({ copy: true, adopted: false }), 1);
    assert.equal(missing({ copy: true, adopted: "other bytes" }), 1);
  });
});
