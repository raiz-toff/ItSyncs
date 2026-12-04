/**
 * INV-7 `held-vanished` after the device's store was destroyed (seed 836, recovery, full length,
 * device D). A held-local cause (data-model 3.5) keeps the local file at its path while the device
 * holds the item. When the harness destroys the device's store (`device-state-loss`, or the heal of
 * a `device-clone`), the device holds no item any more: it finds the file as any local file and
 * its next reconcile offers it again. In seed 836 that offer was answered `conflict-copy`, and the
 * device moved the file to the copy's path, so it left the held path with no removal recorded.
 *
 * The harness's own record of the destruction ends the device's earlier held-local causes. That
 * ends the duty to keep the file at that path and the exemption the cause gave alike: the content
 * is then owed by INV-7's ordinary rules, so a version that never reaches the server is reported
 * as any other unsynced version is.
 *
 * Still reported: a held file that left its path with no destruction, one whose device's store was
 * destroyed only before the item was held, and one when another device's store was destroyed.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, DeviceId } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/index.js";
import { A, B, C2, file, op, path, rev, World } from "./invariant-fixtures.js";

const HELD = path("held.md");
const COPY = path("held-copy.md");
const G = file("G");

function saved(w: World, at: typeof HELD, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function destroyStore(w: World, device: DeviceId): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.recordStoreDestroyed({
    device,
    localFiles: w.dev(device).files.map((f) => ({ path: f.path, contentHash: f.contentHash })),
    storeHashes: [],
    serverDurableHashes: [],
  });
  w.dev(device).items = [];
  w.ledger.recordDeviceRestart(device);
}

function relocate(w: World, from: typeof HELD, to: typeof HELD): void {
  const local = w.dev(A).files.find((f) => f.path === from);
  assert.ok(local);
  local.path = to;
}

function clauses(w: World): string[] {
  return checkInv7(w.state, w.ledger).map((finding) => finding.clause);
}

function heldAt(): World {
  const w = new World();
  w.state.quiescent = false;
  saved(w, HELD, C2);
  w.heldItem(A, "O2", HELD, C2);
  return w;
}

/** The device offers the file again, is answered `conflict-copy`, and moves the file to the copy. */
function offeredAgainAsCopy(w: World): void {
  w.ledger.recordVaultRead({ device: A, path: HELD, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: HELD,
    base: null,
    contentHash: C2,
    fromQueuedOperation: false,
  });
  w.commit({ op: "OF", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OF", "reconcile-offer", "conflict-copy", {
    file: G,
    path: COPY,
    hash: C2,
    revisions: [rev("RG")],
  });
  w.acknowledge(A, "OF", "conflict-copy", rev("RG"), C2);
  w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: COPY });
  w.ledger.recordLocalMove({ device: A, fromPath: HELD, toPath: COPY, contentHash: C2 });
  relocate(w, HELD, COPY);
}

test("seed 836 shape: a held file offered again after its store was destroyed, and moved to its copy's path, is not vanished", () => {
  const w = heldAt();
  destroyStore(w, A);
  offeredAgainAsCopy(w);
  assert.deepEqual(clauses(w), []);
});

test("a held file the device only moved after the destruction is judged by the ordinary rule", () => {
  const w = heldAt();
  destroyStore(w, A);
  relocate(w, HELD, COPY);
  assert.deepEqual(clauses(w), ["unacknowledged-lost"]);
});

test("near miss: the same offer and move with no destruction is a vanished held item", () => {
  const w = heldAt();
  offeredAgainAsCopy(w);
  assert.ok(clauses(w).includes("held-vanished"), JSON.stringify(clauses(w)));
});

test("the content is still owed: with the cause ended, a file left where it was held must reach the server", () => {
  const w = heldAt();
  w.state.quiescent = true;
  assert.deepEqual(clauses(w), [], "held for a recorded cause");
  destroyStore(w, A);
  assert.ok(
    clauses(w).includes("latest-at-quiescence"),
    `expected latest-at-quiescence, got ${JSON.stringify(clauses(w))}`,
  );
});

test("the content is still owed: a file the device dropped after the destruction is reported lost", () => {
  const w = heldAt();
  destroyStore(w, A);
  w.dev(A).files = w.dev(A).files.filter((f) => f.path !== HELD);
  w.state.quiescent = true;
  const found = clauses(w);
  assert.ok(
    found.includes("latest-at-quiescence") || found.includes("unacknowledged-lost"),
    `expected a lost version, got ${JSON.stringify(found)}`,
  );
});

test("near miss: a held file that left its path with no destruction is vanished", () => {
  const w = heldAt();
  relocate(w, HELD, COPY);
  assert.ok(clauses(w).includes("held-vanished"), JSON.stringify(clauses(w)));
});

test("near miss: a store destroyed before the item was held does not end the cause", () => {
  const w = new World();
  w.state.quiescent = false;
  saved(w, HELD, C2);
  destroyStore(w, A);
  w.heldItem(A, "O2", HELD, C2);
  relocate(w, HELD, COPY);
  assert.ok(clauses(w).includes("held-vanished"), JSON.stringify(clauses(w)));
});

test("near miss: another device's store destroyed does not end the cause", () => {
  const w = heldAt();
  destroyStore(w, B);
  relocate(w, HELD, COPY);
  assert.ok(clauses(w).includes("held-vanished"), JSON.stringify(clauses(w)));
});
