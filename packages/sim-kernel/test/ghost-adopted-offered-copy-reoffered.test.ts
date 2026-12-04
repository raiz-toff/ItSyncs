/**
 * FR-073 with FR-066 (seed 886, device B): a cold-start offer of the user's file was answered with a
 * conflict copy, the device adopted the local file as that copy and moved it to the copy's path
 * itself. It then lost its store, so a later reconcile offers the file where it lies, at the copy's
 * path, with no queue behind it, while the ledger keeps the local file under the logical file it was
 * saved in.
 *
 * Still reported: an offer at a path the device did not move the file to, at the copy's path where
 * the device moved no file, where it moved other bytes, or where it moved the file before the answer.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, B, C1, C2, C4, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const COPY = path("notes/a-copy.md");
const Q = path("notes/q.md");

interface Shape {
  /** Where the device's own move takes the file, or null when it makes none. */
  readonly movesTo?: typeof COPY | null;
  readonly moveFirst?: boolean;
  readonly movedBytes?: typeof C2;
  /** The path the later reconcile offers the bytes at. */
  readonly offeredAt?: typeof COPY;
  /** The device a response tells the copy's path to. */
  readonly deliveredTo?: typeof A;
}

function run(shape: Shape): string[] {
  const w = new World();
  const offer = (name: string, at: typeof P): void => {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op(name),
      kind: "reconcile-offer",
      file: null,
      path: at,
      base: null,
      contentHash: C2,
    });
  };
  const move = (): void => {
    const toPath = shape.movesTo === undefined ? COPY : shape.movesTo;
    if (toPath === null) return;
    const contentHash = shape.movedBytes ?? C2;
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath, contentHash });
  };
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  offer("OO", P);
  w.commit({ op: "OO", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OO", "reconcile-offer", "conflict-copy", {
    path: P,
    hash: C2,
    revisions: [rev("RG")],
  });
  if (shape.moveFirst === true) move();
  w.acknowledge(A, "OO", "conflict-copy", rev("RG"), C2);
  const told = shape.deliveredTo ?? A;
  w.ledger.recordDelivery({ device: told, file: G, revision: rev("RG"), path: COPY });
  if (shape.moveFirst !== true) {
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    move();
  }
  const at = shape.offeredAt ?? COPY;
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C2 });
  offer("O2", at);
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

test("seed 886: the local file the device moved to the copy's path is offered there again", () => {
  assert.deepEqual(run({}), []);
});

const reported = ["G4:no-provenance"];

test("near miss: the device never moved the file to the copy's path", () => {
  assert.deepEqual(run({ movesTo: null }), reported);
});

test("near miss: the device moved the file to another path, and offers it there or at the copy's", () => {
  assert.deepEqual(run({ movesTo: Q, offeredAt: Q }), reported);
  assert.deepEqual(run({ movesTo: Q }), reported);
});

test("near miss: the move took other bytes than the offered ones", () => {
  assert.deepEqual(run({ movedBytes: C4 }), reported);
});

test("near miss: the move came before the answer", () => {
  assert.deepEqual(run({ moveFirst: true }), reported);
});

test("near miss: only another device was told the copy's path", () => {
  assert.deepEqual(run({ deliveredTo: B }), reported);
});
