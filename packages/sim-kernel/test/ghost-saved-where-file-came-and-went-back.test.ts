/**
 * Decision F (seed 2723, mixed, device A): the user moved F away from P and A lost the event in a
 * crash. While A was down the user moved G onto P and back where it had been, and then saved a file
 * at P. G is where A last saw it, so A never knew it at P: the file there continues F, which A still
 * binds at P, and is sent as F's edit.
 *
 * Still reported: the same with the round trip seen (A up), and with no unobserved leaving of F.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C2, C3, F, file, op, P, path, R1, World } from "./invariant-fixtures.js";

const G = file("G");
const S = path("notes/g.md");
const D = path("daily/f.md");

function run(options: { readonly leaves: boolean; readonly up?: boolean }): string[] {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: S });
  w.syncDevices();
  w.ledger.recordSeedFile({ device: A, path: S, contentHash: C2 });
  if (options.leaves) {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: D, leavesSyncedSet: false });
  } else {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: D, leavesSyncedSet: false });
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  }
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  const restart = () => {
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  };
  if (options.up) restart();
  w.ledger.recordUserMove({ device: A, fromPath: S, toPath: P, leavesSyncedSet: false });
  if (options.up) {
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
  }
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: S, leavesSyncedSet: false });
  if (options.up) {
    w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
  }
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C3,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  if (!options.up) restart();
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C3,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: null,
    base: R1,
    contentHash: C3,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("seed 2723: a file that came and went back unseen leaves the path to the file that left before it", () => {
  assert.deepEqual(run({ leaves: true }), []);
});

test("still reported: the device saw the other file come and go", () => {
  assert.deepEqual(run({ leaves: true, up: true }), ["G3:conflicting-link"]);
});

test("still reported: the device took in the move that emptied the path", () => {
  assert.deepEqual(run({ leaves: false }), ["G3:conflicting-link"]);
});
