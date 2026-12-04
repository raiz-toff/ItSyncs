/**
 * Owner decisions C and F (2026-11-22), seed 280: the device sent an edit of F carrying the user's
 * version, and while it was down the user deleted that file. The edit ends as a conflict copy G, and
 * a queued move of the file follows the copy, so the device binds G at the user's path, where the
 * user's local file was: G stands for that local file. Its missing item there is explained by the
 * user's delete the device never took in, exactly as F's would be. A delete the device took in, a
 * delete at another path, or a copy of another file's version explain nothing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const COPY = path("notes/a-copy.md");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** A saves C2 over F at P and records it as an edit of F (the queue item reaches its store). */
function editOfF(w: World): void {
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
    operationId: op("O2"),
    contentHash: C2,
    target: { file: F },
  });
}

/** A's conflict copy O2 of C2, committed as G and acknowledged. */
function copied(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O2"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O2", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "O2", "conflict-copy", "conflict-copy", {
    base: R1,
    hash: C2,
    revisions: [rev("RG")],
  });
  w.acknowledge(A, "O2", "conflict-copy", rev("RG"), C2);
}

function world(options: { observed?: boolean; at?: VaultPath } = {}): World {
  const w = new World();
  editOfF(w);
  if (options.observed !== true) crash(w);
  w.ledger.recordUserDelete({ device: A, path: options.at ?? P, localHash: C2 });
  if (options.observed !== true) restart(w);
  copied(w);
  return w;
}

test("a copy bound where the user's vanished file was takes the explanation of that unobserved delete", () => {
  const w = world();
  assert.equal(w.ledger.unobservedRemovalExplains(A, G, P), true);
});

test("near miss: a delete the device took in explains nothing for the copy", () => {
  const w = world({ observed: true });
  assert.equal(w.ledger.unobservedRemovalExplains(A, G, P), false);
});

test("near miss: the copy's missing item at another path than the deleted one is not explained", () => {
  const w = world();
  assert.equal(w.ledger.unobservedRemovalExplains(A, G, path("notes/z.md")), false);
});

test("near miss: a file that is no copy of the deleted file's version is not explained", () => {
  const w = world();
  assert.equal(w.ledger.unobservedRemovalExplains(A, file("H"), P), false);
});

const Z = path("notes/z.md");

/** A reports G missing at `reportedAt`; a move of G to Z by `mover` is then committed. */
function movedOn(options: {
  mover?: DeviceId;
  reportedAt?: VaultPath | null;
  kind?: "move" | "edit";
}) {
  const { mover = A, reportedAt = P, kind = "move" } = options;
  const w = world();
  if (reportedAt !== null) w.ledger.noteMissingItem(A, G, reportedAt);
  w.ledger.recordOperationSent({
    device: mover,
    operationId: op("OZ"),
    kind,
    file: G,
    path: Z,
    base: rev("RG"),
    contentHash: kind === "move" ? null : C2,
  });
  w.commit({ op: "OZ", rev: "RZ", kind, hash: C2, file: G, path: Z });
  return w.ledger.unobservedRemovalExplains(A, G, Z);
}

test("seed 1978: the copy's missing item follows the device's own queued move of it", () => {
  assert.equal(movedOn({}), true);
});

test("near miss (seed 1978): another device moved the copy there", () => {
  assert.equal(movedOn({ mover: "B" as DeviceId }), false);
});

test("near miss (seed 1978): the device never reported it missing where the user's delete was", () => {
  assert.equal(movedOn({ reportedAt: null }), false);
  assert.equal(movedOn({ reportedAt: COPY }), false);
});

test("near miss (seed 1978): no move put it there", () => {
  assert.equal(movedOn({ kind: "edit" }), false);
});
