/**
 * INV-1 and owner decision BN (seed 3570, device B). During a cold-start reconcile the user deletes the
 * bound file F at P and saves a new file there. The reconcile offers that file at P and is told that it
 * became a conflict copy. When the delete event is checked, the device finds the offered file unchanged,
 * adopts it as that copy and records F missing at P, inferring no delete (decision BN). The user's delete
 * explains that item.
 *
 * Still reported: any part of that missing.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, VaultPath } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, C3, F, file, op, P, path, World } from "./invariant-fixtures.js";

const G = file("G");
const COPY = path("notes/a-copy.md");
const ELSEWHERE = path("daily/b.md");

interface Shape {
  readonly reconcile?: "open" | "none" | "before" | "unfinished";
  readonly deleteAt?: VaultPath | null;
  readonly deletesOn?: DeviceId;
  readonly save?: boolean;
  /** The user's later save at P, before the reconcile finishes or after it. */
  readonly savedAgain?: "in-reconcile" | null;
  readonly offerAt?: VaultPath;
  readonly outcome?: "conflict-copy" | "committed" | "none";
  readonly item?: "after" | "before" | "none";
  readonly queued?: boolean;
  readonly crash?: boolean;
}

function save(w: World, hash: typeof C2, from: typeof C2 | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: hash });
}

function adopted(shape: Shape = {}): World {
  const {
    reconcile = "open",
    deleteAt = P,
    deletesOn = A,
    save: saves = true,
    savedAgain = null,
    offerAt = P,
    outcome = "conflict-copy",
    item = "after",
    queued = false,
    crash = false,
  } = shape;
  const w = new World();
  if (reconcile !== "none") w.ledger.recordReconcileStarted(A);
  if (reconcile === "before") w.ledger.recordReconcileFinished(A);
  if (deleteAt === ELSEWHERE) {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: ELSEWHERE, leavesSyncedSet: false });
  }
  if (deleteAt !== null) {
    w.ledger.recordUserDelete({ device: deletesOn, path: deleteAt, localHash: C1 });
  }
  if (queued) {
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
  }
  if (saves) save(w, C2, null);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: offerAt,
    base: null,
    contentHash: C2,
    fromQueuedOperation: false,
  });
  if (outcome === "conflict-copy") {
    w.commit({
      op: "OF",
      rev: "RG",
      kind: "conflict-copy",
      hash: C2,
      file: G,
      path: COPY,
      conflictCopyOf: F,
    });
    w.acknowledge(A, "OF", "conflict-copy", "RG" as never, C2);
  } else if (outcome === "committed") {
    w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: COPY });
    w.acknowledge(A, "OF", "committed", "RG" as never, C2);
  }
  if (savedAgain === "in-reconcile") save(w, C3, C2);
  if (item === "before") w.ledger.noteMissingItem(A, F, P);
  if (crash) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  if (reconcile === "open") w.ledger.recordReconcileFinished(A);
  if (item === "after") w.ledger.noteMissingItem(A, F, P);

  const a = w.dev(A);
  a.files = [];
  a.bindings = [{ file: F, path: P, baseHash: C1 }];
  if (item !== "none") a.items.push({ kind: "missing", path: P, file: F, contentHash: null });
  if (outcome !== "none") {
    for (const device of [A, B]) {
      w.dev(device).files.push({ path: COPY, contentHash: C2 });
      w.dev(device).bindings.push({ file: G, path: COPY, baseHash: C2 });
    }
  }
  return w;
}

function missingReported(w: World): number {
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.clause === "device:local-absent" && f.message.startsWith("device A"),
  ).length;
}

describe("INV-1: a file deleted where the reconcile's offer became a copy (decision BN)", () => {
  test("seed 3570: accepted", () => {
    assert.equal(missingReported(adopted()), 0);
  });
});

describe("INV-1: decision BN near misses, still reported", () => {
  const cases: readonly [string, Shape][] = [
    ["no reconcile", { reconcile: "none" }],
    ["a reconcile that ended before the delete", { reconcile: "before" }],
    ["a reconcile that has not finished", { reconcile: "unfinished" }],
    ["no delete", { deleteAt: null }],
    ["a delete at another path", { deleteAt: ELSEWHERE }],
    ["a delete on another device", { deletesOn: B }],
    ["no new file saved there", { save: false }],
    ["the new file was saved over again since", { savedAgain: "in-reconcile" }],
    ["an offer at another path", { offerAt: ELSEWHERE }],
    ["an offer committed as a new file", { outcome: "committed" }],
    ["an offer never answered", { outcome: "none" }],
    ["an item put before the reconcile finished", { item: "before" }],
    ["no missing item", { item: "none" }],
    ["a delete the device recorded", { queued: true }],
  ];
  for (const [name, shape] of cases) {
    test(name, () => {
      assert.equal(missingReported(adopted(shape)), 1);
    });
  }

  test("the user saved the file back at the path since", () => {
    const w = adopted();
    save(w, C1, null);
    const a = w.dev(A);
    a.items = [];
    assert.equal(missingReported(w), 1);
  });

  test("the user asked to download the file again since", () => {
    const w = adopted();
    w.ledger.recordDownloadAgainChoice({ device: A, file: F });
    assert.equal(missingReported(w), 1);
  });
});
