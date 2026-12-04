/**
 * FR-119 with decisions F and F2 (seed 5914, device B). A holds F at P and H at Q. While A is down the
 * user deletes H's file and moves F's onto Q, so at the restart the ledger folds it into H's file, as A
 * would on finding it there. But before A looks, the user moves it back to P and then on to N. A never saw
 * it leave P, so the rename from P is a move of F, which is the very file the user moved.
 *
 * Still reported: A looked at Q before the file came back, the user moved it elsewhere first, the file
 * went on to another path than the move names, the move on was never made, and another operation carried
 * that move out already.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, B, C1, C2, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const H = file("H");
const Q = path("inbox.md");
const N = path("notes/n.md");
const Z = path("daily/z.md");

interface Options {
  readonly looked?: boolean;
  readonly via?: typeof P;
  readonly onTo?: typeof P | null;
  readonly carriedOut?: boolean;
}

function move(w: World, fromPath: typeof P, toPath: typeof P): void {
  w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false });
}

function run({ looked = false, via, onTo = N, carriedOut = false }: Options = {}): string[] {
  const w = new World();
  const { ledger } = w;
  w.commit({ op: "OH", rev: "H1", kind: "create", hash: C2, file: H, path: Q });
  for (const device of [A, B]) ledger.recordSeedFile({ device, path: Q, contentHash: C2 });
  ledger.recordDeviceCrash({ device: A });
  ledger.judgeUnobserved(A);
  ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
  move(w, P, Q);
  ledger.recordDeviceRestart(A);
  ledger.judgeUnobserved(A);
  const { identity } = ledger;
  assert.equal(identity.occupant(A, Q)?.logical, identity.linkOf(H), "folded into H");
  if (looked) ledger.recordVaultHash({ device: A, path: Q, contentHash: C1 });
  if (via === undefined) move(w, Q, P);
  else {
    move(w, Q, via);
    move(w, via, P);
  }
  if (onTo !== null) move(w, P, onTo);
  const send = (id: string, target: typeof F, base: typeof R1): void => {
    ledger.recordOperationSent({
      device: A,
      operationId: op(id),
      kind: "move",
      file: target,
      path: N,
      base,
      contentHash: null,
    });
  };
  if (carriedOut) {
    send("OH2", H, rev("H1"));
    w.commit({ op: "OH2", rev: "H2", kind: "move", hash: C2, file: H, path: N });
  }
  send("OE", F, R1);
  return ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("seed 5914: the move on from where the file came back is the bound file's", () => {
  assert.deepEqual(run(), []);
});

for (const [name, options] of [
  ["the device looked at the path before the file came back", { looked: true }],
  ["the user moved the file elsewhere first", { via: Z }],
  ["the file went on to another path", { onTo: Z }],
  ["the file never went on", { onTo: null }],
  ["another operation carried the move out already", { carriedOut: true }],
] as [string, Options][]) {
  test(`near miss: ${name}`, () => {
    assert.deepEqual(run(options), ["G4:no-provenance"]);
  });
}
