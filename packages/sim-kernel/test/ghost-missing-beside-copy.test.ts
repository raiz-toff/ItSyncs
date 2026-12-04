/**
 * Decision AA with F2 (seed 5065, crash-heavy, device B; seed 5388, high-sequence, device C): F is
 * reported missing at P. The user's new file there is a create the server answers with a conflict copy
 * K at another path, acknowledged to the device, and the file then leaves P unseen. Down again, the
 * user saves another file at P. The device binds K at its own path and only F at P, so the file saved
 * there is not K's content; its startup scan takes it for F returning. Still reported: the copy was
 * never acknowledged, the server has K at P itself, the save was made while the device ran, and the
 * device's commit did not end the item.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const K = file("K");
const COPY = path("notes/a-copy.md");

interface Options {
  readonly acknowledged?: boolean;
  readonly copyAt?: typeof P;
  readonly running?: boolean;
  readonly returns?: boolean;
}

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function save(w: World, hash: typeof C2): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function run({
  acknowledged = true,
  copyAt = COPY,
  running = false,
  returns = true,
}: Options = {}): string[] {
  const w = new World();
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  restart(w);
  w.ledger.noteMissingItem(A, F, P);
  save(w, C2);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OX"),
    contentHash: C2,
    target: { path: P },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OX"),
    kind: "create",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OX", rev: "RK", kind: "conflict-copy", hash: C2, file: K, path: copyAt });
  if (acknowledged) w.acknowledge(A, "OX", "conflict-copy", rev("RK"), C2);
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  restart(w);
  if (!running) crash(w);
  save(w, C3);
  if (!running) restart(w);
  if (returns) w.ledger.noteMissingFileReturned(A, F);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: null,
    base: R1,
    contentHash: C3,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("seeds 5065, 5388: the file saved there is the missing file returning, not the copied one's", () => {
  assert.deepEqual(run(), []);
});

for (const [name, options] of [
  ["the copy was never acknowledged to the device", { acknowledged: false }],
  ["the server has the copy at the path itself", { copyAt: P }],
  ["the save was made while the device ran", { running: true }],
  ["the device did not end its missing item", { returns: false }],
] as [string, Options][]) {
  test(`still reported: ${name}`, () => {
    assert.deepEqual(run(options), ["G3:conflicting-link"]);
  });
}
