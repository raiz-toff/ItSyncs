/**
 * Decision F2 (seed 3576, recovery, device C): the user deletes G at Q and moves F from P onto Q, and the
 * device takes in neither, but it writes F's server content at P again meanwhile (a reconcile
 * download, decision J). The ledger has F at P, where the moved file left, yet the moved local file
 * stands at Q: it did not come back. The device finds it at G's path and sends it as an edit of G.
 * Still reported: the user moved the file back itself, the device took the delete or the move in, and
 * the device neither crashed nor restarted.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/g.md");

interface Options {
  readonly rewritten?: boolean;
  readonly back?: boolean;
  readonly deleteTakenIn?: boolean;
  readonly moveTakenIn?: boolean;
  readonly crashes?: boolean;
}

function run({
  rewritten = true,
  back = false,
  deleteTakenIn = false,
  moveTakenIn = false,
  crashes = true,
}: Options = {}): string[] {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q, origin: "web" });
  w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: Q });
  w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C2 });
  w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
  if (deleteTakenIn) {
    w.ledger.recordPathOperationQueued({ device: A, kind: "delete", files: [G], queued: [] });
  }
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  if (moveTakenIn) {
    w.ledger.recordPathOperationQueued({
      device: A,
      kind: "move",
      files: [F],
      queued: [],
      toPaths: [Q],
    });
  }
  if (back) w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  else if (rewritten) {
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R1"), path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  }
  if (crashes) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  }
  w.ledger.recordVaultRead({ device: A, path: back ? P : Q, contentHash: C1 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: null,
    base: rev("RG"),
    contentHash: C1,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("seed 3576: the moved file is the one at its target, though the device wrote its old path again", () => {
  assert.deepEqual(run(), []);
});

test("as before: the same with nothing written at the old path", () => {
  assert.deepEqual(run({ rewritten: false }), []);
});

for (const [name, options] of [
  ["the user moved the file back where it was", { back: true }],
  ["the device took the delete in", { deleteTakenIn: true }],
  ["the device took the move in", { moveTakenIn: true }],
  ["the device neither crashed nor restarted", { crashes: false }],
] as [string, Options][]) {
  test(`still reported: ${name}`, () => {
    assert.deepEqual(run(options), ["G3:conflicting-link"]);
  });
}
