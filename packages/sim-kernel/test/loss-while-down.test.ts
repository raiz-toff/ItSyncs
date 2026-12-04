/**
 * Owner decision of 2026-11-22, "the latest is enough" (simulation-kernel INV-7 and G6). A version
 * the server never committed, whose device-side copy a crash or `device-state-loss` lost, and which
 * the user then overwrote or deleted on that device while it was down, owes nothing more. The duty
 * passes to what the device finds on disk at restart. Random seeds 14, 26 and 46 found the case.
 * Every other loss keeps its INV-7 finding.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import type { UserSave } from "#src/ghost/ledger.js";
import { checkInv7 } from "#src/invariants/device.js";
import { versionLossExempt } from "#src/invariants/shared.js";
import { A, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const Q = path("notes/moved.md");

/** The user saves C2 over C1 on A, a read returns it, and its bytes reach A's durable store. */
function staged(w: World): UserSave {
  const version = w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordContentStaged({ device: A, contentHash: C2 });
  return version;
}

/** As `staged`, then A records the edit in its queue and sends it. No decision follows. */
function queuedAndSent(w: World): UserSave {
  const version = staged(w);
  w.recordEdit(A, C2, "O2");
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O2"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: C2,
  });
  return version;
}

/** As `staged`, then A sends it as a reconcile offer, which no queue item records. */
function offeredUnrecorded(w: World): UserSave {
  const version = staged(w);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O2"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
  });
  return version;
}

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
}

/** A crashes and its store is destroyed while the server holds no copy of C2. */
function stateLoss(w: World): void {
  crash(w);
  w.ledger.recordStoreDestroyed({
    device: A,
    localFiles: [{ path: P, contentHash: C2 }],
    storeHashes: [C2],
    serverDurableHashes: [C1],
  });
}

/**
 * A crashes and its store is destroyed after its upload of C2 finished: the server holds C2's bytes
 * but no revision uses them (seed 46 after the device status report shifted its timing).
 */
function stateLossAfterUpload(w: World): void {
  crash(w);
  w.ledger.recordStoreDestroyed({
    device: A,
    localFiles: [{ path: P, contentHash: C2 }],
    storeHashes: [C2],
    serverDurableHashes: [C1, C2],
  });
}

function deleteFile(w: World, localHash: ContentHash = C2): void {
  w.ledger.recordUserDelete({ device: A, path: P, localHash });
}

/** The user saves C3 (or other bytes) over what A's disk held at the path. */
function overwrite(w: World, at: VaultPath = P, hash: ContentHash = C3, prior = C2): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: prior,
  });
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
}

/** A read of the local vault returns C2 again: the device knows the version from here on. */
function readAgain(w: World): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
}

/** At restart A finds C3 on disk, offers it, and the server commits and acknowledges it. */
function deliverOnDisk(w: World): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  w.ledger.recordContentStaged({ device: A, contentHash: C3 });
  w.recordEdit(A, C3, "O3");
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: C3,
  });
  w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
  w.decide(A, "O3", "edit", "committed", { base: R1, hash: C3, revisions: [rev("R3")] });
  w.acknowledge(A, "O3", "committed", rev("R3"), C3);
  w.syncDevices();
}

function lostFindings(w: World, hash: ContentHash) {
  return checkInv7(w.state, w.ledger).filter(
    (f) => f.clause === "unacknowledged-lost" && f.message.includes(hash),
  );
}

function assertExempt(w: World, version: UserSave): void {
  assert.equal(versionLossExempt(w.state, w.ledger, version), true);
  assert.deepEqual(checkInv7(w.state, w.ledger), []);
}

function assertLost(w: World, version: UserSave, hash: ContentHash = C2): void {
  assert.equal(versionLossExempt(w.state, w.ledger, version), false);
  assert.ok(lostFindings(w, hash).length > 0, JSON.stringify(checkInv7(w.state, w.ledger)));
}

describe("INV-7: a version lost while the device was down, then overwritten there, is exempt", () => {
  test("seed 14 shape: staged only, a crash discards the recording, the user overwrites while down", () => {
    const w = new World();
    const version = staged(w);
    crash(w);
    overwrite(w);
    restart(w);
    deliverOnDisk(w);
    assertExempt(w, version);
  });

  test("crash variant: sent as an offer no queue item recorded, then the crash and the overwrite", () => {
    const w = new World();
    const version = offeredUnrecorded(w);
    crash(w);
    overwrite(w);
    restart(w);
    deliverOnDisk(w);
    assertExempt(w, version);
  });

  test("state-loss variant: staged only, the store destroyed, the user overwrites while down", () => {
    const w = new World();
    const version = staged(w);
    stateLoss(w);
    overwrite(w);
    restart(w);
    deliverOnDisk(w);
    assertExempt(w, version);
  });

  test("seed 46 shape: queued and sent, the store destroyed, overwritten then deleted while down", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLoss(w);
    overwrite(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    restart(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    // The device keeps nothing of the file, as the user deleted it.
    w.dev(A).files = [];
    w.dev(A).bindings = [];
    assert.deepEqual(lostFindings(w, C2), []);
  });

  test("seed 26 shape: queued and sent, the store destroyed, then the user saves and moves the file", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLoss(w);
    overwrite(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    restart(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    w.dev(A).files = [{ path: Q, contentHash: C3 }];
    assert.deepEqual(lostFindings(w, C2), []);
  });
});

test("INV-7: while the device is still down after the overwrite, the old version is already exempt", () => {
  // The kernel checks INV-7 at steps between the user's save and the restart (seed 14).
  const w = new World();
  const version = staged(w);
  crash(w);
  overwrite(w);
  w.dev(A).files = [{ path: P, contentHash: C3 }];
  assert.equal(versionLossExempt(w.state, w.ledger, version), true);
  assert.deepEqual(lostFindings(w, C2), []);
});

describe("INV-7: every other loss keeps its finding", () => {
  // Decision R (2026-11-23) changed the next two tests. Each had the overwrite after the restart
  // with no read in between and asserted a loss; that shape is now exempt (see the decision R
  // tests below), so each keeps its finding by the read that restarts the duty.
  test("a version the device read again after the restart, overwritten only after that read", () => {
    const w = new World();
    const version = staged(w);
    crash(w);
    restart(w);
    readAgain(w);
    overwrite(w);
    deliverOnDisk(w);
    assertLost(w, version);
  });

  test("a read after the last crash keeps the duty whatever crashes came before it", () => {
    const w = new World();
    const version = staged(w);
    crash(w);
    restart(w);
    crash(w);
    restart(w);
    readAgain(w);
    overwrite(w);
    deliverOnDisk(w);
    assertLost(w, version);
  });

  test("a version lost with no crash or state loss at all", () => {
    const w = new World();
    const version = queuedAndSent(w);
    overwrite(w);
    deliverOnDisk(w);
    assertLost(w, version);
  });

  test("a version still on disk at restart: nothing overwrote it, and the device dropped it", () => {
    const w = new World();
    const version = staged(w);
    stateLoss(w);
    restart(w);
    // The device put the server's C1 back over the user's C2.
    w.syncDevices();
    assertLost(w, version);
  });

  test("a version only moved while the device was down keeps its bytes, and its duty", () => {
    const w = new World();
    const version = staged(w);
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    restart(w);
    w.dev(A).files = [{ path: Q, contentHash: C1 }];
    assertLost(w, version);
  });

  test("a version saved again with the same bytes while down is still on disk", () => {
    const w = new World();
    const version = staged(w);
    crash(w);
    overwrite(w, P, C3);
    overwrite(w, P, C2, C3);
    assert.equal(w.ledger.versions(A).length, 3, "the second save of C2 is a new version");
    restart(w);
    w.syncDevices();
    assertLost(w, version);
  });

  test("a version the server committed is never excused by this exemption", () => {
    const w = new World();
    const version = queuedAndSent(w);
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "O2", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
    assert.ok(w.ledger.identity.realizedBy(version.version).size > 0, "the commit realized it");
    stateLoss(w);
    overwrite(w);
    restart(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
  });

  test("the content on disk at restart always carries the duty", () => {
    const w = new World();
    staged(w);
    crash(w);
    overwrite(w);
    restart(w);
    // The device never offers C3 and puts the server's C1 back over it.
    w.syncDevices();
    const latest = w.saveOf(A, C3);
    assert.ok(latest);
    assert.equal(versionLossExempt(w.state, w.ledger, latest), false);
    assert.ok(
      checkInv7(w.state, w.ledger).some((f) => f.invariant === "INV-7" && f.message.includes(C3)),
      "C3 must be reported",
    );
  });

  test("a queued edit dropped by a running device, for a rejection or a timeout, keeps its duty", () => {
    const w = new World();
    const version = queuedAndSent(w);
    w.decide(A, "O2", "edit", "path-rejected", { base: R1, hash: C2 });
    overwrite(w);
    deliverOnDisk(w);
    assertLost(w, version);
  });

  test("a queue item a crash cannot discard keeps its duty when the device drops it after restart", () => {
    const w = new World();
    const version = queuedAndSent(w);
    crash(w);
    assert.deepEqual(w.ledger.log.crashes.at(-1)?.discardedVersions, []);
    overwrite(w);
    restart(w);
    deliverOnDisk(w);
    assertLost(w, version);
  });
});

/**
 * Decision E carried to an upload that finished (2026-11-22, seed 46): content the server holds but
 * no revision uses does not count as committed, so it does not keep the duty.
 */
describe("INV-7: a version uploaded but never committed, lost to state loss while down", () => {
  test("seed 46 shape: sent, upload finished, the store destroyed, the user deletes while down", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLossAfterUpload(w);
    deleteFile(w);
    restart(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    // The device keeps nothing of the file, as the user deleted it.
    w.dev(A).files = [];
    w.dev(A).bindings = [];
    assert.deepEqual(lostFindings(w, C2), []);
  });

  test("overwrite variant: sent, upload finished, the store destroyed, the user overwrites while down", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLossAfterUpload(w);
    overwrite(w);
    restart(w);
    deliverOnDisk(w);
    assertExempt(w, version);
  });

  test("still reported: the same shape with no delete or overwrite while down", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLossAfterUpload(w);
    restart(w);
    w.syncDevices();
    assertLost(w, version);
  });

  // Decision R (2026-11-23) changed this test: it asserted a loss for a delete after the restart.
  test("decision R: the same shape with the delete after the restart, before the device read the file", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLossAfterUpload(w);
    restart(w);
    deleteFile(w);
    w.dev(A).files = [];
    w.dev(A).bindings = [];
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    assert.deepEqual(lostFindings(w, C2), []);
  });

  test("still reported: the same shape with a read after the restart and then the delete", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLossAfterUpload(w);
    restart(w);
    readAgain(w);
    deleteFile(w);
    w.dev(A).files = [];
    w.dev(A).bindings = [];
    assertLost(w, version);
  });

  test("still reported: the same bytes on a committed revision before the state loss", () => {
    // Another operation, not this version's, put C2 on a revision: the server holds it on a file.
    const w = new World();
    const version = queuedAndSent(w);
    w.commit({ op: "O9", rev: "R9", kind: "edit", hash: C2 });
    assert.equal(
      w.ledger.identity.realizedBy(version.version).size,
      0,
      "not this version's commit",
    );
    stateLossAfterUpload(w);
    deleteFile(w);
    restart(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
  });

  test("a commit that realized the version: this exemption never applies, and only the acknowledgement discharges it", () => {
    const w = new World();
    const version = queuedAndSent(w);
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "O2", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
    assert.ok(w.ledger.identity.realizedBy(version.version).size > 0, "the commit realized it");
    stateLossAfterUpload(w);
    deleteFile(w);
    restart(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
    w.dev(A).files = [];
    w.dev(A).bindings = [];
    // Decision AE (2026-11-23) changed the next assertion, which expected a finding here: the
    // result was lost to the crash, and the server holds the version on its own file, where the
    // device's own operation committed it (INV-7 rule 3 as extended).
    assert.deepEqual(lostFindings(w, C2), [], "held where its own operation committed it");
    const retained = w.state.server.revisions;
    w.state.server.revisions = retained.filter((r) => r.contentHash !== C2);
    assert.ok(lostFindings(w, C2).length > 0, "no exemption excuses a committed version");
    w.state.server.revisions = retained;
    w.acknowledge(A, "O2", "committed", rev("R2"), C2);
    assert.deepEqual(lostFindings(w, C2), [], "the acknowledged commit discharges it");
  });
});

/**
 * Decision S (2026-11-23, seeds 384, 506): a file the server never held, which the user deleted
 * while the device was running, and whose version a later crash discarded, owes nothing. There is
 * no server file for a delete to act on and the crash took the only record of the bytes.
 */
describe("INV-7 decision S: a never-synced file the user deleted, then a crash discards its version", () => {
  const N = path("notes/new.md");

  /** The user saves a new file at N; a read returns it, it is staged and offered, never recorded. */
  function newFileOffered(w: World, at: VaultPath = N): UserSave {
    const version = w.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: at, contentHash: C2 });
    w.ledger.recordContentStaged({ device: A, contentHash: C2 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("ON"),
      kind: "reconcile-offer",
      file: null,
      path: at,
      base: null,
      contentHash: C2,
    });
    return version;
  }

  function deleteNew(w: World): void {
    w.ledger.recordUserDelete({ device: A, path: N, localHash: C2 });
  }

  test("seed 384 shape: offered, the user deletes the file, a crash discards the version", () => {
    const w = new World();
    const version = newFileOffered(w);
    deleteNew(w);
    crash(w);
    restart(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    assert.deepEqual(checkInv7(w.state, w.ledger), []);
  });

  test("still reported: the file merely went missing, with no delete by the user", () => {
    const w = new World();
    const version = newFileOffered(w);
    crash(w);
    restart(w);
    assertLost(w, version);
  });

  test("still reported: a queue item recorded the version, which the crash cannot discard", () => {
    const w = new World();
    const version = newFileOffered(w);
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: N },
    });
    deleteNew(w);
    crash(w);
    restart(w);
    assertLost(w, version);
  });

  test("still reported: no crash followed the delete, and the running device dropped the version", () => {
    const w = new World();
    const version = newFileOffered(w);
    deleteNew(w);
    assertLost(w, version);
  });

  test("still reported: the server committed the offer, so the file is no longer never-synced", () => {
    const w = new World();
    const version = newFileOffered(w);
    w.commit({ op: "ON", rev: "RN", kind: "create", hash: C2, file: file("G"), path: N });
    deleteNew(w);
    crash(w);
    restart(w);
    assert.ok(w.ledger.identity.realizedBy(version.version).size > 0, "the commit realized it");
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
  });
});

/**
 * Decision R (2026-11-23, seeds 116, 20, 149, 345, 444): the loss wipes out what the device had
 * read, so a version the user replaced or deleted before the device next read the file owes
 * nothing, restarted or not. The duty starts again at the first read after the loss.
 */
describe("INV-7 decision R: lost, then replaced or deleted before the device next read the file", () => {
  test("a crash discards the recording, the device restarts, the user overwrites before any read", () => {
    const w = new World();
    const version = staged(w);
    crash(w);
    restart(w);
    overwrite(w);
    deliverOnDisk(w);
    assertExempt(w, version);
  });

  test("seed 20 shape: offered in a reconcile, a crash, a restart, then the overwrite", () => {
    const w = new World();
    const version = offeredUnrecorded(w);
    crash(w);
    restart(w);
    overwrite(w);
    deliverOnDisk(w);
    assertExempt(w, version);
  });

  test("seed 116 shape: queued, the store destroyed with the file still on disk, restarted, then overwritten", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLoss(w);
    restart(w);
    crash(w);
    restart(w);
    overwrite(w);
    deliverOnDisk(w);
    assertExempt(w, version);
  });

  test("a second crash wipes out a read after the first one", () => {
    const w = new World();
    const version = staged(w);
    crash(w);
    restart(w);
    readAgain(w);
    crash(w);
    restart(w);
    overwrite(w);
    deliverOnDisk(w);
    assertExempt(w, version);
  });

  test("still reported: a read after the loss returned the version and the device then dropped it", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLoss(w);
    restart(w);
    readAgain(w);
    overwrite(w);
    deliverOnDisk(w);
    assertLost(w, version);
  });

  test("still reported: a queue item a crash cannot discard, overwritten after the restart", () => {
    const w = new World();
    const version = queuedAndSent(w);
    crash(w);
    restart(w);
    overwrite(w);
    deliverOnDisk(w);
    assertLost(w, version);
  });

  test("still reported: the latest version of a live file, lost and never replaced, missing everywhere", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLoss(w);
    restart(w);
    // The device put the server's C1 back over the user's C2.
    w.syncDevices();
    assertLost(w, version);
    assert.ok(
      checkInv7(w.state, w.ledger).some(
        (f) => f.clause === "latest-at-quiescence" && f.message.includes(C2),
      ),
    );
  });

  test("a version the server committed is never excused, and once acknowledged INV-2 owns it", () => {
    const w = new World();
    const version = queuedAndSent(w);
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "O2", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
    stateLoss(w);
    restart(w);
    overwrite(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    // The server no longer retains the revision: nothing holds the version anywhere.
    const retained = w.state.server.revisions;
    w.state.server.revisions = retained.filter((r) => r.contentHash !== C2);
    assert.ok(lostFindings(w, C2).length > 0, "committed and not acknowledged: still owed");
    w.state.server.revisions = retained;
    w.acknowledge(A, "O2", "committed", rev("R2"), C2);
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
    assert.deepEqual(lostFindings(w, C2), [], "acknowledged: INV-2 keeps it from here");
  });
});

/**
 * Decision R, the user moved on before the crash (seeds 345, 550), and a recording lost with a
 * destroyed store (seeds 826, 986).
 */
describe("INV-7 decision R: the user moved on before the crash discarded the version", () => {
  test("seed 345 shape: offered, the user deletes the file while the device runs, a crash discards the offer", () => {
    const w = new World();
    const version = offeredUnrecorded(w);
    deleteFile(w);
    crash(w);
    restart(w);
    w.dev(A).files = [];
    w.dev(A).bindings = [];
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    assert.deepEqual(lostFindings(w, C2), []);
  });

  test("still reported: the same shape with the file merely missing, no delete by the user", () => {
    const w = new World();
    const version = offeredUnrecorded(w);
    crash(w);
    restart(w);
    w.dev(A).files = [];
    w.dev(A).bindings = [];
    assertLost(w, version);
  });

  test("still reported: a queue item recorded the version before the user deleted the file", () => {
    const w = new World();
    const version = queuedAndSent(w);
    deleteFile(w);
    crash(w);
    restart(w);
    w.dev(A).files = [];
    w.dev(A).bindings = [];
    assertLost(w, version);
  });

  test("seed 826 shape: queued, the store destroyed, read again and offered, a crash, overwritten while down", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLoss(w);
    restart(w);
    readAgain(w);
    crash(w);
    assert.deepEqual(
      w.ledger.log.crashes.at(-1)?.discardedVersions,
      [version.version],
      "the recording went with the destroyed store, so this crash discards the version",
    );
    overwrite(w);
    restart(w);
    deliverOnDisk(w);
    assertExempt(w, version);
  });

  test("seed 986 shape: the same, with the overwrite before the crash", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLoss(w);
    restart(w);
    readAgain(w);
    overwrite(w);
    crash(w);
    restart(w);
    deliverOnDisk(w);
    assertExempt(w, version);
  });

  test("still reported: recorded again after the store was destroyed, which the crash cannot discard", () => {
    const w = new World();
    const version = queuedAndSent(w);
    stateLoss(w);
    restart(w);
    readAgain(w);
    w.recordEdit(A, C2, "O4");
    crash(w);
    assert.deepEqual(w.ledger.log.crashes.at(-1)?.discardedVersions, []);
    overwrite(w);
    restart(w);
    deliverOnDisk(w);
    assertLost(w, version);
  });
});

/**
 * Decision R, the restarted reconcile (seeds 137, 737, 857): a reconcile offer is not a durable
 * queue item. When an open reconcile begins again, a version it held only as an offer, which the
 * user has replaced or deleted before the device reads the file again, owes nothing.
 */
describe("INV-7 decision R: a version held only in an offer of a reconcile that began again", () => {
  function openReconcile(w: World): void {
    w.ledger.recordReconcileStarted(A);
  }

  function beginAgain(w: World): void {
    w.ledger.recordReconcileRestarted(A);
  }

  test("seed 137 shape: offered, the user saves a later version, the reconcile begins again", () => {
    const w = new World();
    openReconcile(w);
    const version = offeredUnrecorded(w);
    overwrite(w);
    beginAgain(w);
    deliverOnDisk(w);
    assertExempt(w, version);
  });

  test("the user deletes the file, then the reconcile begins again", () => {
    const w = new World();
    openReconcile(w);
    const version = offeredUnrecorded(w);
    deleteFile(w);
    beginAgain(w);
    w.dev(A).files = [];
    w.dev(A).bindings = [];
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    assert.deepEqual(lostFindings(w, C2), []);
  });

  test("the reconcile begins again, then the user overwrites before the new scan reads the file", () => {
    const w = new World();
    openReconcile(w);
    const version = offeredUnrecorded(w);
    beginAgain(w);
    overwrite(w);
    deliverOnDisk(w);
    assertExempt(w, version);
  });

  test("still reported: the new scan read the version again before the user overwrote it", () => {
    const w = new World();
    openReconcile(w);
    const version = offeredUnrecorded(w);
    beginAgain(w);
    readAgain(w);
    overwrite(w);
    deliverOnDisk(w);
    assertLost(w, version);
  });

  test("still reported: a queue item recorded the version, which a restarted reconcile keeps", () => {
    const w = new World();
    openReconcile(w);
    const version = queuedAndSent(w);
    overwrite(w);
    beginAgain(w);
    deliverOnDisk(w);
    assertLost(w, version);
  });

  test("still reported: the version was read while no reconcile was open", () => {
    const w = new World();
    const version = offeredUnrecorded(w);
    overwrite(w);
    openReconcile(w);
    beginAgain(w);
    deliverOnDisk(w);
    assertLost(w, version);
  });

  test("still reported: the version was read in an earlier reconcile that finished", () => {
    const w = new World();
    openReconcile(w);
    const version = offeredUnrecorded(w);
    w.ledger.recordReconcileFinished(A);
    overwrite(w);
    openReconcile(w);
    beginAgain(w);
    deliverOnDisk(w);
    assertLost(w, version);
  });

  test("still reported: the reconcile began again and the user never replaced the file", () => {
    const w = new World();
    openReconcile(w);
    const version = offeredUnrecorded(w);
    beginAgain(w);
    // The device put the server's C1 back over the user's C2.
    w.syncDevices();
    assertLost(w, version);
  });

  test("still reported: another device's reconcile began again", () => {
    const w = new World();
    openReconcile(w);
    const version = offeredUnrecorded(w);
    overwrite(w);
    w.ledger.recordReconcileRestarted("B");
    deliverOnDisk(w);
    assertLost(w, version);
  });
});
