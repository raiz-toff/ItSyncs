/**
 * INV-7, the user's delete of a local file that had become a new server file (seeds 3326, 3902, 4323
 * and 4606). A reconcile offers the user's save C2; the user saves C3 before the server commits the
 * offer as file G, so the ledger puts a version holding C3 in place of that save, in G's own logical
 * file (`standsFor`). The user then deletes that local file. C3 was saved in it and deleted with it,
 * so nothing is owed for C3, whichever logical file the ledger keeps the save under.
 *
 * Still reported: the file gone with no user delete, a delete on another device, and a delete of
 * another file the user put at the path after moving this one away.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, C4, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");
const X = path("notes/x.md");

function saveAndRead(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
}

/** A's local file became G, holding the unsent save C3, which a stand-in of G now carries. */
function becameNewFile(): World {
  const w = new World();
  saveAndRead(w, P, C2, C1);
  w.commit({ op: "O-web", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
    fromQueuedOperation: false,
  });
  saveAndRead(w, P, C3, C2);
  w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: P });
  w.acknowledge(A, "OF", "committed", rev("RG"), C2);
  const held = w.ledger.identity.occupant(A, P);
  assert.ok(held !== null && w.ledger.identity.standsFor(held.version) !== null, "a stand-in");
  return w;
}

function userDelete(w: World, device: DeviceId, at: VaultPath, hash: ContentHash): void {
  w.ledger.recordUserDelete({ device, path: at, localHash: hash });
}

/** What INV-7 says of C3 when no local file or queue holds it. */
function aboutC3(w: World): string[] {
  for (const device of w.state.devices) {
    device.files = device.files.filter((f) => f.contentHash !== C3);
  }
  return checkInv7(w.state, w.ledger)
    .filter((f) => f.message.includes(C3))
    .map((f) => f.clause);
}

test("the user deleted the local file that became the new server file: nothing is owed", () => {
  const w = becameNewFile();
  userDelete(w, A, P, C3);
  assert.equal(aboutC3(w).includes("latest-at-quiescence"), false);
  w.ledger.recordStoreDestroyed({
    device: A,
    localFiles: [],
    storeHashes: [],
    serverDurableHashes: [C1, C2],
  });
  assert.equal(aboutC3(w).includes("latest-at-destruction"), false);
});

test("moved to another path and deleted there: nothing is owed", () => {
  const w = becameNewFile();
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: false });
  userDelete(w, A, X, C3);
  assert.equal(aboutC3(w).includes("latest-at-quiescence"), false);
});

test("near miss: the file is gone and the user deleted nothing", () => {
  const w = becameNewFile();
  assert.ok(aboutC3(w).includes("latest-at-quiescence"));
});

test("near miss: the delete was made on another device", () => {
  const w = becameNewFile();
  userDelete(w, B, P, C1);
  assert.ok(aboutC3(w).includes("latest-at-quiescence"));
});

test("near miss: the user deleted a new file put where this one was moved away from", () => {
  const w = becameNewFile();
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: false });
  saveAndRead(w, P, C4, null);
  userDelete(w, A, P, C4);
  assert.ok(aboutC3(w).includes("latest-at-quiescence"));
});
