/**
 * Clone device gaps (2026-11-22).
 *
 * Seed 676: `device-clone` copies a device's durable store and vault onto a spare. A copied vault
 * file holding an older server revision the source had synced is no new user work: the cloned
 * store's binding at that path holds those bytes, or a revision in that file's line has them.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId } from "@obsidockd/protocol";
import type { UserSave } from "#src/ghost/ledger.js";
import { checkInv7 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";

function seedClone(w: World, baseHash: ContentHash | null, hash: ContentHash, cloned = true): void {
  if (cloned) w.ledger.recordClonedStore(D, [{ fileId: F, path: P, baseHash }]);
  w.ledger.recordSeedFile({ device: D, path: P, contentHash: hash });
}

describe("seeding a cloned vault: synced bytes carry no new duty", () => {
  test("seed 676 shape: the cloned binding holds the old revision the vault file has", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    seedClone(w, C1, C1);
    assert.deepEqual(w.ledger.versions(D), []);
  });

  test("the cloned binding records other bytes, but a revision of its file has them", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    seedClone(w, C2, C1);
    assert.deepEqual(w.ledger.versions(D), []);
  });
});

describe("seeding a cloned vault: still a user version with full duty", () => {
  test("bytes no revision of the bound file ever had", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    seedClone(w, C1, C3);
    assert.equal(w.ledger.versions(D).length, 1);
  });

  test("a device that is no clone, holding an old revision's bytes (FR-071)", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    seedClone(w, C1, C1, false);
    assert.equal(w.ledger.versions(D).length, 1);
  });
});

/**
 * Seed 896: C sent a create of Q that never committed, then re-paired with an empty queue after a
 * clone's `request-duplicate`. The server already held the same bytes at Q as the current revision
 * of the clone's file G, and C's cold-start reconcile bound its file to G by matching bytes. That
 * version is discharged, sent or not, but only while G's CURRENT revision holds exactly its bytes.
 */
describe("a version a reconcile binds by matching bytes to the server's current revision", () => {
  const Q = path("inbox.md");
  const G = file("G");

  function saveAt(w: World, device: DeviceId, hash: ContentHash): UserSave {
    return w.ledger.recordUserSave({
      device,
      path: Q,
      contentHash: hash,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  }

  function sendCreate(w: World, device: DeviceId, hash: ContentHash, id: string): void {
    w.ledger.recordVaultRead({ device, path: Q, contentHash: hash });
    w.ledger.recordEditRecorded({
      device,
      operationId: op(id),
      contentHash: hash,
      target: { path: Q },
    });
    w.ledger.recordOperationSent({
      device,
      operationId: op(id),
      kind: "create",
      file: null,
      path: Q,
      base: null,
      contentHash: hash,
    });
  }

  /** A sends its create of C2, which never commits; B's create of the same bytes commits as G. */
  function sentThenCreatedElsewhere(w: World): UserSave {
    const version = saveAt(w, A, C2);
    sendCreate(w, A, C2, "OA");
    saveAt(w, B, C2);
    sendCreate(w, B, C2, "OB");
    w.commit({ op: "OB", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
    w.decide(B, "OB", "create", "committed", {
      file: G,
      path: Q,
      hash: C2,
      revisions: [rev("RG")],
    });
    w.acknowledge(B, "OB", "committed", rev("RG"), C2);
    return version;
  }

  /** Another device's edit of G commits, and every device holds it. */
  function editedLater(w: World): void {
    w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C3, file: G, path: Q });
    w.syncDevices();
  }

  function lostOnA(w: World, hash: ContentHash) {
    return checkInv7(w.state, w.ledger).filter(
      (f) =>
        f.clause === "unacknowledged-lost" &&
        f.message.startsWith("device A") &&
        f.message.includes(hash),
    );
  }

  test("seed 896 shape: bound to G by matching bytes, then G edited elsewhere", () => {
    const w = new World();
    const version = sentThenCreatedElsewhere(w);
    w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: Q });
    editedLater(w);
    assert.notEqual(w.ledger.identity.heldByServerAt(version.version), null);
    assert.deepEqual(lostOnA(w, C2), []);
  });

  test("still reported: delivered a revision that is no longer G's current one", () => {
    const w = new World();
    sentThenCreatedElsewhere(w);
    w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C3, file: G, path: Q });
    w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: Q });
    w.syncDevices();
    assert.ok(lostOnA(w, C2).length > 0, JSON.stringify(checkInv7(w.state, w.ledger)));
  });

  test("still reported: sent and never bound, then the file is overwritten by the server's", () => {
    const w = new World();
    sentThenCreatedElsewhere(w);
    editedLater(w);
    assert.ok(lostOnA(w, C2).length > 0);
  });
});

/**
 * Seed 826 (recovery, 6 actions): C's file F at P was deleted on the server, and C was cloned onto
 * D before C pulled that delete. D's copied store still binds F at P, so D's vault file is F, not
 * a file of its own: the journaled delete D then pulls and applies deletes that file (INV-3).
 */
describe("a cloned vault file continues the file the cloned store binds at its path", () => {
  test("seed 826 shape: the server already deleted F, the clone's store still binds F", () => {
    const w = new World();
    w.commit({
      op: "O2",
      rev: "R2",
      kind: "delete",
      hash: C1,
      state: "deleted",
    });
    seedClone(w, C1, C1);
    const logical = w.ledger.identity.occupant(D, P)?.logical ?? null;
    assert.ok(logical !== null);
    assert.equal(w.ledger.identity.canonical(logical), w.ledger.identity.linkOf(F));
  });

  test("near miss: bytes the bound file never had stay a file of their own", () => {
    const w = new World();
    w.commit({
      op: "O2",
      rev: "R2",
      kind: "delete",
      hash: C1,
      state: "deleted",
    });
    seedClone(w, C1, C3);
    const logical = w.ledger.identity.occupant(D, P)?.logical ?? null;
    assert.ok(logical !== null);
    assert.notEqual(w.ledger.identity.canonical(logical), w.ledger.identity.linkOf(F));
    assert.equal(w.ledger.versions(D).length, 1);
  });

  test("near miss: a device that is no clone gets a file of its own", () => {
    const w = new World();
    w.commit({
      op: "O2",
      rev: "R2",
      kind: "delete",
      hash: C1,
      state: "deleted",
    });
    seedClone(w, C1, C1, false);
    const logical = w.ledger.identity.occupant(D, P)?.logical ?? null;
    assert.ok(logical !== null);
    assert.notEqual(w.ledger.identity.canonical(logical), w.ledger.identity.linkOf(F));
  });
});
