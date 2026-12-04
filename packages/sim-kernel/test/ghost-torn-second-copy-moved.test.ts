/**
 * FR-125 "handled the same way again" (seeds 3493 and 5955, device A; with seeds 768 and 950): the user
 * moves a file onto the path of a started write of G while the device is down, and the device keeps
 * it as conflict copy K of G. The user saves that local file again before the write finishes, so the
 * device keeps it as a second copy of G. Still reported: the first copy was never acknowledged, the
 * second names another file, the save is in a file the user started there after deleting the moved
 * one, and the save was made on another device.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, B, C2, C3, C4, F, file, op, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const K = file("K");
const Q = path("notes/new.md");
const DRAFT = path("notes/draft.md");
const COPY = path("notes/new-RK.md");
const RG = rev("RG");

interface Options {
  readonly acknowledged?: boolean;
  readonly of?: typeof G;
  readonly restarted?: boolean;
  readonly by?: DeviceId;
}

function save(w: World, device: DeviceId, at: VaultPath, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function sendCopy(w: World, device: DeviceId, id: string, of: typeof G, hash: ContentHash): void {
  w.ledger.recordVaultRead({ device, path: Q, contentHash: hash });
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "conflict-copy",
    file: of,
    path: null,
    base: RG,
    contentHash: hash,
  });
}

function secondCopy({
  acknowledged = true,
  of = G,
  restarted = false,
  by = B,
}: Options = {}): string[] {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  save(w, B, DRAFT, C3);
  w.ledger.recordDelivery({ device: B, file: G, revision: RG, path: Q });
  w.ledger.recordDeviceCrash({ device: B });
  w.ledger.judgeUnobserved(B);
  w.ledger.recordUserMove({ device: B, fromPath: DRAFT, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordDeviceRestart(B);
  w.ledger.judgeUnobserved(B);
  sendCopy(w, B, "OC", G, C3);
  w.commit({ op: "OC", rev: "RK", kind: "conflict-copy", hash: C3, file: K, path: COPY });
  if (acknowledged) w.acknowledge(B, "OC", "conflict-copy", rev("RK"), C3);
  assert.equal(w.ledger.identity.findings.length, 0, "the first copy is explained");
  if (restarted) w.ledger.recordUserDelete({ device: B, path: Q, localHash: C3 });
  save(w, by, Q, C4);
  sendCopy(w, by, "OC2", of, C4);
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("seeds 3493, 5955: the second copy carries the next save of the moved file", () => {
  assert.deepEqual(secondCopy(), []);
});

for (const [name, options] of [
  ["the first copy was never acknowledged", { acknowledged: false }],
  ["the second copy names another file", { of: F }],
  ["the file was deleted and another one started there", { restarted: true }],
] as [string, Options][]) {
  test(`still reported: ${name}`, () => {
    assert.deepEqual(secondCopy(options), ["G3:conflicting-link"]);
  });
}

test("still reported: the save was made on another device", () => {
  assert.notDeepEqual(secondCopy({ by: A }), []);
});
