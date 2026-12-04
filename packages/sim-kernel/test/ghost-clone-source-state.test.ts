/**
 * Decisions AP and AW (seeds 3126, 5236, 3596 and 5266, recovery, device D): a `device-clone` target
 * starts with its source's store and vault, so what its source was told before the copy is what it
 * was told. Device A's conflict copy was acknowledged as copy file G and a later save of that file
 * waits in its queue: the clone sends it as G's edit (3126, 5236). Device A saved over its bound file
 * F and had not recorded the save: the clone finds the save in its own vault and sends it as F's edit
 * (3596, 5266). Still reported: an acknowledgement after the copy, one to another device, one before
 * the clone's store was destroyed, a file the clone did not inherit, and an inherited file of another
 * server file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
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

const D: DeviceId = "D";
const G = file("G");
const COPY = path("notes/a-copy.md");
const RG1 = rev("RG1");

type When = "before-copy" | "after-copy" | "to-other" | "store-destroyed";

function copyAcknowledged(when: When): string[] {
  const w = new World();
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("O3"),
    contentHash: C2,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  if (when === "before-copy" || when === "store-destroyed") {
    w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  }
  if (when === "to-other") w.acknowledge(B, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C4,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C4 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C4,
    target: { queued: op("O3") },
  });
  w.ledger.recordClonedStore(D, []);
  w.ledger.recordClonedQueue(A, D, [
    { operationId: op("OE"), kind: "edit", target: { kind: "file", file: G } },
  ]);
  w.ledger.recordSeedFile({ device: D, path: P, contentHash: C4 });
  if (when === "after-copy") w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  if (when === "store-destroyed") {
    w.ledger.recordDeviceCrash({ device: D });
    w.ledger.recordStoreDestroyed({
      device: D,
      localFiles: [{ path: P, contentHash: C4 }],
      storeHashes: [],
      serverDurableHashes: [],
    });
  }
  w.ledger.recordOperationSent({
    device: D,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: null,
    base: RG1,
    contentHash: C4,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("a clone sends its queued edit to the copy its source was told of before the copy", () => {
  assert.deepEqual(copyAcknowledged("before-copy"), []);
});

for (const when of ["after-copy", "to-other", "store-destroyed"] as const) {
  test(`still reported: the copy was acknowledged ${when}`, () => {
    assert.deepEqual(copyAcknowledged(when), ["G3:conflicting-link"]);
  });
}

function inheritedEdit(
  kind: "inherited" | "not-inherited" | "other-file" | "machine-wrote" | "store-destroyed",
): string[] {
  const w = new World();
  // The user's save on A that A had not recorded when the copy was made.
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordClonedStore(D, []);
  w.ledger.recordClonedQueue(A, D, []);
  // The server has the file elsewhere, so the live revision names no file at the seeded path.
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: path("notes/moved.md") });
  if (kind === "not-inherited") {
    w.ledger.recordUserSave({
      device: D,
      path: P,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  } else w.ledger.recordSeedFile({ device: D, path: P, contentHash: C2 });
  let target = F;
  if (kind === "other-file") {
    w.ledger.recordUserSave({
      device: B,
      path: COPY,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: B, path: COPY, contentHash: C3 });
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("OG"),
      kind: "create",
      file: null,
      path: COPY,
      base: null,
      contentHash: C3,
    });
    w.commit({ op: "OG", rev: "RG1", kind: "create", hash: C3, file: G, path: COPY });
    target = G;
  }
  if (kind === "machine-wrote") w.ledger.recordLocalWrite({ device: D, path: P, contentHash: C4 });
  if (kind === "store-destroyed") {
    w.ledger.recordDeviceCrash({ device: D });
    w.ledger.recordStoreDestroyed({
      device: D,
      localFiles: [{ path: P, contentHash: C2 }],
      storeHashes: [],
      serverDurableHashes: [],
    });
  }
  const hash = kind === "machine-wrote" ? C4 : C2;
  w.ledger.recordVaultRead({ device: D, path: P, contentHash: hash });
  w.ledger.recordOperationSent({
    device: D,
    operationId: op("OE"),
    kind: "edit",
    file: target,
    path: null,
    base: R1,
    contentHash: hash,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("a clone sends the save its vault started with as an edit of its source's file", () => {
  assert.deepEqual(inheritedEdit("inherited"), []);
});

for (const kind of ["not-inherited", "other-file", "store-destroyed"] as const) {
  test(`still reported: ${kind}`, () => {
    assert.deepEqual(inheritedEdit(kind), ["G3:conflicting-link"]);
  });
}

test("still reported: bytes a machine wrote over the inherited file", () => {
  assert.notDeepEqual(inheritedEdit("machine-wrote"), []);
});
