/**
 * Owner decision F (2026-11-22), "keep it safe": a user delete or move a device never took in, made
 * while it was down or lost with its event list in a crash, never causes a delete or move on the
 * server (FR-045, FR-119, FR-136). The device records a missing item for the file that vanished and
 * sends a file it finds at a new path as a create. A new file saved where a vanished file was is
 * sent as an edit of the bound file, because the device cannot tell the two apart.
 *
 * The checker accepts exactly that and nothing wider: a delete or move the device took in and did
 * not send, a delete or move sent for a file that merely vanished, a missing item with no cause, and
 * lost content of a file still on disk are all still reported.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, FileId, VaultPath } from "@obsidockd/protocol";
import { checkInv1, checkRunInvariants } from "#src/invariants/index.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const G = file("G");

/** The device crashes: the kernel records it and judges what the device never took in. */
function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

/** The device starts again, and what the user did while it was down is judged first. */
function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** Device A keeps F's binding at P with no local file there, and reports it missing. */
function missingOnA(w: World): void {
  const a = w.dev(A);
  a.files = a.files.filter((f) => f.path !== P);
  a.items.push({ kind: "missing", path: P, file: F, contentHash: null });
}

/** Device A reads the file at `at` and sends it as a create, which commits as server file G. */
function createFromA(w: World, at: VaultPath, hash = C1, id = "OC"): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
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
  w.commit({ op: id, rev: "RG", kind: "create", hash, file: G, path: at });
  w.decide(A, id, "create", "committed", { file: G, path: at, hash, revisions: [rev("RG")] });
  w.acknowledge(A, id, "committed", rev("RG"), hash);
  for (const device of [A, B]) {
    const d = w.dev(device);
    d.files = d.files.filter((f) => f.path !== at);
    d.files.push({ path: at, contentHash: hash });
    d.bindings.push({ file: G, path: at, baseHash: hash });
  }
}

/** The kernel saw device A durably queue a delete or move of this server file. */
function queuedOnA(w: World, files: readonly FileId[]): void {
  w.ledger.recordPathOperationQueued({ device: A, files, queued: [] });
}

function sendDelete(w: World, id = "OD"): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: F,
    path: P,
    base: R1,
    contentHash: null,
  });
}

function sendMove(w: World, to: VaultPath, id = "OM"): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "move",
    file: F,
    path: to,
    base: R1,
    contentHash: null,
  });
}

describe("accepted: what the device did not take in", () => {
  test("a delete made while the device was down explains its missing item", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    restart(w);
    missingOnA(w);
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("a delete the device lost with its event list in a crash explains its missing item (SP-375)", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    crash(w);
    restart(w);
    missingOnA(w);
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("a move made while down gives a missing item at the old path and a new server file at the new one", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    restart(w);
    missingOnA(w);
    createFromA(w, Q);
    assertClean(checkRunInvariants(w.state, w.ledger));
    const moved = w.ledger.identity.occupant(A, Q);
    assert.ok(moved !== null);
    assert.equal(w.ledger.identity.fileOf(moved.logical), G, "the file at Q is linked to G");
    assert.notEqual(
      w.ledger.identity.linkOf(G),
      w.ledger.identity.linkOf(F),
      "G3 stays one-to-one",
    );
    const family = w.ledger.identity.familyOf(w.ledger.identity.linkOf(F) as never);
    assert.deepEqual([...family].sort(), [F, G].sort(), "G holds the moved file's work");
  });

  test("a version the user saved at the new path while down is met by the new server file", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    restart(w);
    missingOnA(w);
    createFromA(w, Q, C2);
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("a later edit at the new path goes to the new server file, not to the moved one", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    restart(w);
    missingOnA(w);
    createFromA(w, Q);
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: G,
      path: Q,
      base: rev("RG"),
      contentHash: C2,
    });
    assert.deepEqual(w.ledger.identity.findings, [], "the edit of G traces to the file at Q");
  });

  test("a new file saved where the deleted file was, while down, may be sent as an edit of it", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    restart(w);
    w.edit(A, "OE", "R2", C2, R1, C1);
    w.syncDevices();
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("a new file saved where the deleted file was, after the restart, may be sent as an edit of it", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    restart(w);
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: F,
      path: P,
      base: R1,
      contentHash: C2,
    });
    w.commit({ op: "OE", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "OE", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
    w.acknowledge(A, "OE", "committed", rev("R2"), C2);
    w.syncDevices();
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("a new file saved where a file moved away from, while down, may be sent as an edit of it", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    restart(w);
    w.edit(A, "OE", "R2", C2, R1, C1);
    createFromA(w, Q);
    w.syncDevices();
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("a file moved away and back while down has not moved, for the device", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
    restart(w);
    w.edit(A, "OE", "R2", C2, R1, C1);
    w.syncDevices();
    assertClean(checkRunInvariants(w.state, w.ledger));
  });
});

describe("still reported", () => {
  test("a delete the device took in and never sent leaves its missing item unexplained", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    missingOnA(w);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:local-absent", /no delete-held/);
  });

  test("a delete the device durably queued before it crashed was taken in, so its missing item is unexplained", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    queuedOnA(w, [F]);
    crash(w);
    restart(w);
    missingOnA(w);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:local-absent", /no delete-held/);
  });

  test("a delete the device durably queued is still one the user asked for", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    queuedOnA(w, [F]);
    crash(w);
    restart(w);
    sendDelete(w);
    assert.deepEqual(w.ledger.identity.findings, []);
  });

  test("a delete sent for a file deleted while the device was down is unrequested (FR-045)", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    restart(w);
    sendDelete(w);
    assertFinding(w.ledger.identity.findings, "INV-3", "G4:unrequested-delete", /FR-045/);
  });

  test("a delete sent for a file whose delete was lost in a crash is unrequested (FR-045)", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    crash(w);
    restart(w);
    sendDelete(w);
    assertFinding(w.ledger.identity.findings, "INV-3", "G4:unrequested-delete", /FR-045/);
  });

  test("a move sent for a file moved while the device was down has no provenance (FR-045)", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    restart(w);
    sendMove(w, Q);
    assertFinding(w.ledger.identity.findings, "INV-7", "G4:no-provenance", /never moved/);
  });

  test("a missing item with no user delete or move behind it is unexplained, even after a restart", () => {
    const w = new World();
    crash(w);
    restart(w);
    missingOnA(w);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:local-absent", /no delete-held/);
  });

  test("another device's unobserved delete explains nothing on this device", () => {
    const w = new World();
    crash(w, B);
    w.ledger.recordUserDelete({ device: B, path: P, localHash: C1 });
    restart(w, B);
    missingOnA(w);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:local-absent", /no delete-held/);
  });

  test("a missing item does not stand once the user's file is back at its path", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
    restart(w);
    // The ledger has the user's file back at P, so no unobserved removal explains an absent file.
    const reported = w.dev(A);
    reported.items.push({ kind: "missing", path: P, file: F, contentHash: null });
    reported.files = reported.files.filter((f) => f.path !== P);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:local-absent", /no delete-held/);
  });

  test("a file moved while down whose new path is never sent is still a difference (lost content)", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    restart(w);
    missingOnA(w);
    w.dev(A).files.push({ path: Q, contentHash: C2 });
    const findings = checkRunInvariants(w.state, w.ledger);
    assertFinding(findings, "INV-1", "device:unbound-local", /reports no item/);
    assertFinding(findings, "INV-7", "latest-at-quiescence", /not reachable/);
  });

  test("a new file at a deleted file's path is still a new file when the delete was taken in", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: F,
      path: P,
      base: R1,
      contentHash: C2,
    });
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });
});
