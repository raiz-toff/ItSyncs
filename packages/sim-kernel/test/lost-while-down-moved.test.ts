/**
 * Decisions E ("the latest is enough") and F ("unobserved moves") composed (2026-11-22, seeds 445,
 * 558, 573, 585, 638, 738, 886, 903). A file the user moved while the device was down becomes a new
 * logical file where it now is (`unobservedMove`). A later save there continues the moved file's
 * work on that device, so it supersedes the moved file's versions as a save in the file itself
 * would: for `replacingSave`, `overwrittenBetween`, `supersededByDerivedSave` and the latest version
 * of each file. A version an unobserved move carried to another path is still in the local file
 * there when the store is destroyed. Saves elsewhere and other devices' saves still count for
 * nothing.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, FileId, VaultPath } from "@obsidockd/protocol";
import type { UserSave } from "#src/ghost/ledger.js";
import { checkInv7 } from "#src/invariants/device.js";
import { versionLossExempt } from "#src/invariants/shared.js";
import { A, B, C1, C2, C3, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("notes/moved.md");
const G = file("G");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

function save(
  w: World,
  at: VaultPath,
  hash: ContentHash,
  from: ContentHash | null,
  device: DeviceId = A,
): UserSave {
  return w.ledger.recordUserSave({
    device,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

function move(w: World, from: VaultPath = P, to: VaultPath = Q): void {
  w.ledger.recordUserMove({ device: A, fromPath: from, toPath: to, leavesSyncedSet: false });
}

/** A reads the file at `at`, sends it as a create, and the server commits it as G and answers. */
function createFrom(w: World, at: VaultPath, hash: ContentHash, id = "OC", target: FileId = G) {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordContentStaged({ device: A, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: hash,
    target: { path: at },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
  w.commit({ op: id, rev: "RG", kind: "create", hash, file: target, path: at });
  w.decide(A, id, "create", "committed", { file: target, path: at, hash, revisions: [rev("RG")] });
  w.acknowledge(A, id, "committed", rev("RG"), hash);
}

function inv7About(w: World, hash: ContentHash) {
  return checkInv7(w.state, w.ledger).filter((f) => f.message.includes(hash));
}

/**
 * Seed 638 shape: A is down after a crash; the user saves C2 at P, moves P to Q, and right after
 * A restarts saves C3 at Q before A's scan reads anything. A then sends C3 as a create of G.
 */
function seed638(w: World): { lost: UserSave; latest: UserSave } {
  crash(w);
  const lost = save(w, P, C2, C1);
  move(w);
  restart(w);
  const latest = save(w, Q, C3, C2);
  createFrom(w, Q, C3);
  w.syncDevices();
  return { lost, latest };
}

describe("INV-7: a save on the file an unobserved move left supersedes the moved version", () => {
  test("seed 638 shape: the version no read returned is superseded, not the unsuperseded latest", () => {
    const w = new World();
    const { lost } = seed638(w);
    assert.equal(versionLossExempt(w.state, w.ledger, lost), true);
    assert.deepEqual(inv7About(w, C2), []);
  });

  test("read, then a crash before staging; moved while down and saved over after the restart", () => {
    const w = new World();
    const lost = save(w, P, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    crash(w);
    move(w);
    restart(w);
    save(w, Q, C3, C2);
    createFrom(w, Q, C3);
    w.syncDevices();
    assert.equal(versionLossExempt(w.state, w.ledger, lost), true);
    assert.deepEqual(inv7About(w, C2), []);
  });

  test("the identity helper follows a chain of unobserved moves, and nothing else", () => {
    const w = new World();
    const { lost, latest } = seed638(w);
    const { identity } = w.ledger;
    assert.equal(identity.sameOrMoveCopyOf(latest.logical, lost.logical), true);
    assert.equal(identity.sameOrMoveCopyOf(lost.logical, lost.logical), true);
    assert.equal(identity.sameOrMoveCopyOf(lost.logical, latest.logical), false, "one way only");
  });
});

describe("INV-7: still reported", () => {
  test("a save of a new file at another path does not supersede the version", () => {
    const w = new World();
    crash(w);
    const lost = save(w, P, C2, C1);
    restart(w);
    save(w, Q, C3, null);
    createFrom(w, Q, C3);
    // The device puts the server's C1 back over the user's C2 at P.
    w.syncDevices();
    assert.equal(versionLossExempt(w.state, w.ledger, lost), false);
    assert.ok(
      inv7About(w, C2).some((f) => f.clause === "unacknowledged-lost"),
      JSON.stringify(checkInv7(w.state, w.ledger)),
    );
  });

  test("a save on another device at the moved file's new path does not supersede it", () => {
    const w = new World();
    crash(w);
    const lost = save(w, P, C2, C1);
    move(w);
    restart(w);
    save(w, Q, C3, null, B);
    // A's moved file is gone and nothing on A holds C2.
    w.syncDevices();
    assert.equal(versionLossExempt(w.state, w.ledger, lost), false);
    assert.ok(inv7About(w, C2).some((f) => f.clause === "unacknowledged-lost"));
  });

  test("a moved version not saved over is the latest, and is lost when its bytes vanish", () => {
    const w = new World();
    crash(w);
    const lost = save(w, P, C2, C1);
    move(w);
    restart(w);
    w.syncDevices();
    assert.equal(versionLossExempt(w.state, w.ledger, lost), false);
    const found = inv7About(w, C2).map((f) => f.clause);
    assert.ok(found.includes("unacknowledged-lost"), JSON.stringify(found));
    assert.ok(found.includes("latest-at-quiescence"), JSON.stringify(found));
  });
});

/** Variant 886: the store is destroyed after an unobserved move; the moved bytes are at Q. */
describe("INV-7 latest-at-destruction: an unobserved move's carried bytes count", () => {
  function movedThenDestroyed(w: World, held: ContentHash): void {
    save(w, P, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    crash(w);
    move(w);
    restart(w);
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [{ path: Q, contentHash: held }],
      storeHashes: [C2],
      serverDurableHashes: [C1],
    });
    w.ledger.judgeUnobserved(A);
  }

  test("the moved version's bytes in the local file at the path it was carried to", () => {
    const w = new World();
    movedThenDestroyed(w, C2);
    assert.deepEqual(
      checkInv7(w.state, w.ledger).filter((f) => f.clause === "latest-at-destruction"),
      [],
    );
  });

  test("still reported: other bytes at that path", () => {
    const w = new World();
    movedThenDestroyed(w, C3);
    assert.ok(
      checkInv7(w.state, w.ledger).some(
        (f) => f.clause === "latest-at-destruction" && f.message.includes(C2),
      ),
    );
  });
});

/**
 * Seed 886 shape: A moves P to Q and saves C2 there while up, crashes (the move is judged never
 * taken in), its store is destroyed with C2 at Q, and then the user saves C3 at Q while A is down.
 * The file at Q then holds a later version with other bytes, so only where the moved file was at
 * the destruction counts.
 */
describe("INV-7 latest-at-destruction: where the moved file was at the destruction", () => {
  function savedOverAfterDestruction(w: World, held: ContentHash): void {
    move(w);
    save(w, Q, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    crash(w);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [{ path: Q, contentHash: held }],
      storeHashes: [C2],
      serverDurableHashes: [C1],
    });
    save(w, Q, C3, C2);
    restart(w);
  }

  test("the moved bytes were at the moved file's path when the store was destroyed", () => {
    const w = new World();
    savedOverAfterDestruction(w, C2);
    assert.deepEqual(
      checkInv7(w.state, w.ledger).filter((f) => f.clause === "latest-at-destruction"),
      [],
    );
  });

  test("still reported: other bytes there at the destruction", () => {
    const w = new World();
    savedOverAfterDestruction(w, C1);
    assert.ok(
      checkInv7(w.state, w.ledger).some(
        (f) => f.clause === "latest-at-destruction" && f.message.includes(C2),
      ),
    );
  });
});
