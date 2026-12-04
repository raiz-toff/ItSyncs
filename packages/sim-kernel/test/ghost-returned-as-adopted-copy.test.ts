/**
 * Decision F2 with FR-030 (seed 418, device A). A's edit of F ended as conflict copy G, adopted by the
 * user's local file, which stands at Z. While A is down the user deletes it there, and A reports G
 * missing at Z. Down again, the user saves a new file at Z and A's startup scan takes it for G's file
 * returning: what A sends as an edit of G is right. The ledger keeps the adopted copy's local file under
 * F's logical file, so it looked for a leaving of G's own and found none. Still a new file: the copy was
 * never acknowledged, A took the delete in, the new file was saved while A ran, and the adopted file
 * stands elsewhere on the device.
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
const Z = path("notes/z.md");
const ELSEWHERE = path("notes/y.md");
const RG1 = rev("RG1");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function move(w: World, fromPath: typeof P, toPath: typeof P): void {
  w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false, localHash: C2 });
}

interface Options {
  readonly acknowledged?: boolean;
  readonly takenIn?: boolean;
  readonly savedWhileUp?: boolean;
  readonly movedOn?: boolean;
}

function shape(options: Options = {}): { w: World; returned: boolean } {
  const { acknowledged = true, takenIn = false, savedWhileUp = false, movedOn = false } = options;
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
  move(w, P, Z);
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  if (acknowledged) w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  crash(w);
  if (movedOn) move(w, Z, ELSEWHERE);
  else w.ledger.recordUserDelete({ device: A, path: Z, localHash: C2 });
  if (takenIn) {
    w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
  }
  // The ledger then has the logical file where the user saves it next: in its own file at P.
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C1,
    derivedFromHash: C3,
    priorLocalHash: C3,
  });
  restart(w);
  w.ledger.noteMissingItem(A, G, Z);
  if (!savedWhileUp) crash(w);
  w.ledger.recordUserSave({
    device: A,
    path: Z,
    contentHash: C4,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  if (!savedWhileUp) restart(w);
  return { w, returned: w.ledger.noteMissingFileReturned(A, G) };
}

function sendEdit(w: World): string[] {
  w.ledger.recordVaultRead({ device: A, path: Z, contentHash: C4 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: Z,
    base: RG1,
    contentHash: C4,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("seed 418: the new file is the adopted copy's missing file returning", () => {
  const { w, returned } = shape();
  assert.equal(returned, true);
  assert.deepEqual(sendEdit(w), []);
  const { identity } = w.ledger;
  assert.equal(identity.occupant(A, P)?.logical, identity.linkOf(F), "F's own file stays at P");
  assert.equal(identity.pathOf(identity.linkOf(F) as never, A), P);
});

for (const [name, options] of [
  ["no copy was acknowledged to the device", { acknowledged: false }],
  ["the device took the delete in", { takenIn: true }],
  ["the new file was saved while the device ran (decision AA)", { savedWhileUp: true }],
  ["the adopted file stands elsewhere on the device", { movedOn: true }],
] as [string, Options][]) {
  test(`near miss: ${name}`, () => {
    const { w, returned } = shape(options);
    assert.equal(returned, false);
    assert.ok(sendEdit(w).includes("G3:conflicting-link"), "still reported");
  });
}
