/**
 * Decision F2 with FR-030 (seed 152, device B). B's edit of F ended as conflict copy G, adopted at Q,
 * and F's own file was then written at P: the ledger keeps one logical file at both paths. While B
 * is down the user deletes the file at P; B reports F missing there. Down again, the user saves a
 * new file at P, and B's startup scan takes it for F returning. The adopted copy at Q is G's, so it
 * does not say F is elsewhere on B: the new file is F's. Still a new file: what stands at Q is no
 * adopted copy, B took F's delete in, and the save was made while B ran.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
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
const RG1 = rev("RG1");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

interface Options {
  readonly acknowledged?: boolean;
  readonly takenIn?: boolean;
  readonly savedWhileUp?: boolean;
}

function shape(options: Options = {}): { w: World; returned: boolean } {
  const { acknowledged = true, takenIn = false, savedWhileUp = false } = options;
  const w = new World();
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  if (acknowledged) w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  if (takenIn) {
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
  }
  // The ledger then has the logical file where the user saves it next: in the copy at Q.
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C4,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
  restart(w);
  w.ledger.noteMissingItem(A, F, P);
  if (!savedWhileUp) crash(w);
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C1,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  if (!savedWhileUp) restart(w);
  return { w, returned: w.ledger.noteMissingFileReturned(A, F) };
}

test("the new file is the missing file returning, beside the adopted copy", () => {
  const { w, returned } = shape();
  const { identity } = w.ledger;
  assert.equal(returned, true);
  assert.equal(identity.occupant(A, P)?.logical, identity.linkOf(F));
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C1 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: rev("R2"),
    contentHash: C1,
  });
  assert.deepEqual(
    identity.findings.map((f) => f.clause),
    [],
  );
});

for (const [name, options] of [
  ["no copy was acknowledged to the device", { acknowledged: false }],
  ["the device took the delete in", { takenIn: true }],
  ["the new file was saved while the device ran (decision AA)", { savedWhileUp: true }],
] as [string, Options][]) {
  test(`near miss: ${name}`, () => {
    assert.equal(shape(options).returned, false);
  });
}
