/**
 * Owner decision F2 (2026-11-22), which follows from decision F ("keep it safe", no rename
 * detection). While a device is down, the user removes synced file A from a path P, by a delete or
 * a move away, and then moves another synced file B, which has its own server file, onto P. At its
 * next scan the device still binds P to A's server file and finds other bytes there: it cannot tell
 * that from an edit of A, so it sends B's bytes as an edit of A's server file and records a missing
 * item for B's server file at B's old path (FR-045, FR-119).
 *
 * The checker accepts exactly that. B's bytes reach the server as A's new revision, and that
 * acknowledgement meets B's duty; B's server file stays, explained by its missing item. Still
 * reported: the same edit when the device took in either action, an edit of A's file with bytes
 * moved somewhere else, the loss of A's or B's unacknowledged content, a move or delete sent for
 * either file, and a G3 conflict anywhere else.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, FileId } from "@obsidockd/protocol";
import { checkRunInvariants } from "#src/invariants/index.js";
import {
  A,
  assertClean,
  assertFinding,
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

/** B's path and server file, and where A is moved to in the move-away cases. */
const Q = path("notes/b.md");
const FB = file("FB");
const RB = rev("RB");
const AWAY = path("archive/a.md");
const G = file("G");
/** Where B is first moved to in the two-move case. */
const X = path("daily/b.md");

/** A world where both devices also hold B at Q, synced as server file FB with content C3. */
function twoFiles(): World {
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: Q });
  for (const device of [A, B]) {
    w.ledger.recordSeedFile({ device, path: Q, contentHash: C3 });
  }
  w.syncDevices();
  return w;
}

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** The kernel saw device A durably queue a delete or move of these server files. */
function queuedOnA(w: World, files: readonly FileId[]): void {
  w.ledger.recordPathOperationQueued({ device: A, files, queued: [] });
}

/** The user moves B from Q onto P on device A. */
function moveBOntoP(w: World): void {
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
}

/** Device A's scan reads P and sends what it holds as an edit of F, the file it binds there. */
function sendEditOfF(w: World, hash: ContentHash = C3, id = "OE", device: DeviceId = A): void {
  w.ledger.recordVaultRead({ device, path: P, contentHash: hash });
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: hash,
  });
}

/** The edit of F commits as R2 and device A is told so. */
function commitEditOfF(w: World, hash: ContentHash = C3, id = "OE"): void {
  w.commit({ op: id, rev: "R2", kind: "edit", hash });
  w.decide(A, id, "edit", "committed", { base: R1, hash, revisions: [rev("R2")] });
  w.acknowledge(A, id, "committed", rev("R2"), hash);
}

/** Device A reads the file A was moved to and sends it as a create, committed as server file G. */
function createAwayFromA(w: World, hash: ContentHash = C1): void {
  w.ledger.recordVaultRead({ device: A, path: AWAY, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: hash,
    target: { path: AWAY },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: AWAY,
    base: null,
    contentHash: hash,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash, file: G, path: AWAY });
  w.decide(A, "OC", "create", "committed", {
    file: G,
    path: AWAY,
    hash,
    revisions: [rev("RG")],
  });
  w.acknowledge(A, "OC", "committed", rev("RG"), hash);
}

/** Every device matches the server, and device A reports FB missing at Q, where B left. */
function settledWithBMissingOnA(w: World): void {
  w.syncDevices();
  const a = w.dev(A);
  a.files = a.files.filter((f) => f.path !== Q);
  a.items.push({ kind: "missing", path: Q, file: FB, contentHash: null });
}

function logicalOf(w: World, server: FileId) {
  const logical = w.ledger.identity.linkOf(server);
  assert.ok(logical !== null, `${server} is linked`);
  return logical;
}

describe("accepted: a file moved onto the path a file left, both unobserved", () => {
  test("A deleted, then B moved onto A's path, while down: B's bytes go to A's file as an edit", () => {
    const w = twoFiles();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveBOntoP(w);
    restart(w);
    sendEditOfF(w);
    commitEditOfF(w);
    settledWithBMissingOnA(w);
    assertClean(checkRunInvariants(w.state, w.ledger));
    assert.deepEqual(w.ledger.identity.findings, []);
    assert.equal(logicalOf(w, FB) === logicalOf(w, F), false, "G3 stays one-to-one");
    assert.ok(
      w.ledger.identity.familyOf(logicalOf(w, FB)).has(F),
      "A's server file now holds B's work, in B's family",
    );
  });

  test("A moved away, then B moved onto A's path, while down: an edit of A's file and a create where A went", () => {
    const w = twoFiles();
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: AWAY, leavesSyncedSet: false });
    moveBOntoP(w);
    restart(w);
    sendEditOfF(w);
    commitEditOfF(w);
    createAwayFromA(w);
    settledWithBMissingOnA(w);
    assertClean(checkRunInvariants(w.state, w.ledger));
    assert.deepEqual(w.ledger.identity.findings, []);
  });

  test("B's save before the move, never pushed, is met by A's new revision", () => {
    const w = twoFiles();
    crash(w);
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C4,
      derivedFromHash: C3,
      priorLocalHash: C3,
    });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveBOntoP(w);
    restart(w);
    sendEditOfF(w, C4);
    commitEditOfF(w, C4);
    settledWithBMissingOnA(w);
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("B's save at A's path after the move, while down, is the edit's content", () => {
    const w = twoFiles();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveBOntoP(w);
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C4,
      derivedFromHash: C3,
      priorLocalHash: C3,
    });
    restart(w);
    sendEditOfF(w, C4);
    commitEditOfF(w, C4);
    settledWithBMissingOnA(w);
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("B moved twice while down, its create still queued from between: the create and the edit both stand (seed 24)", () => {
    const w = twoFiles();
    // First time down: B moves to X. The device starts, finds a new file at X and queues a create.
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: X, leavesSyncedSet: false });
    restart(w);
    w.ledger.recordVaultRead({ device: A, path: X, contentHash: C3 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OX"),
      contentHash: C3,
      target: { path: X },
    });
    // Second time down, before the create is sent: A is deleted and B moves on from X onto P.
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordUserMove({ device: A, fromPath: X, toPath: P, leavesSyncedSet: false });
    restart(w);
    // The queued create is still sent with the bytes it holds, and its file is bound as missing.
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OX"),
      kind: "create",
      file: null,
      path: X,
      base: null,
      contentHash: C3,
    });
    w.commit({ op: "OX", rev: "RX", kind: "create", hash: C3, file: G, path: X });
    w.decide(A, "OX", "create", "committed", {
      file: G,
      path: X,
      hash: C3,
      revisions: [rev("RX")],
    });
    w.acknowledge(A, "OX", "committed", rev("RX"), C3);
    sendEditOfF(w);
    commitEditOfF(w);
    settledWithBMissingOnA(w);
    const a = w.dev(A);
    a.files = a.files.filter((f) => f.path !== X);
    a.items.push({ kind: "missing", path: X, file: G, contentHash: null });
    assertClean(checkRunInvariants(w.state, w.ledger));
  });
});

describe("still reported", () => {
  // Since 2026-11-22 (seed 314) a file the device never took in, moved onto A's path, is decision
  // F's same-path rule (foldUnsyncedMovedOntoVacated), as a save there is; it was reported before.
  test("a file the device never synced, moved onto A's path, sent as an edit of A's file is no conflicting link", () => {
    const w = twoFiles();
    crash(w);
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C4,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordUserMove({ device: A, fromPath: X, toPath: P, leavesSyncedSet: false });
    restart(w);
    sendEditOfF(w, C4);
    assert.deepEqual(w.ledger.identity.findings, []);
  });

  test("the same edit when the device took in B's move is a conflicting link", () => {
    const w = twoFiles();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveBOntoP(w);
    queuedOnA(w, [FB]);
    crash(w);
    restart(w);
    sendEditOfF(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("the same edit when the device took in A's delete is a conflicting link", () => {
    const w = twoFiles();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    queuedOnA(w, [F]);
    crash(w);
    moveBOntoP(w);
    restart(w);
    sendEditOfF(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("the same edit while the device stayed up, so it took both actions in, is a conflicting link", () => {
    const w = twoFiles();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveBOntoP(w);
    sendEditOfF(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("an edit of A's file with bytes B took to another path is a conflicting link", () => {
    const w = twoFiles();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: AWAY, leavesSyncedSet: false });
    restart(w);
    w.ledger.recordVaultRead({ device: A, path: AWAY, contentHash: C3 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: F,
      path: P,
      base: R1,
      contentHash: C3,
    });
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("another device's edit of A's file with B's bytes is a conflicting link", () => {
    const w = twoFiles();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveBOntoP(w);
    restart(w);
    w.ledger.recordVaultRead({ device: B, path: Q, contentHash: C3 });
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("OE"),
      kind: "edit",
      file: F,
      path: P,
      base: R1,
      contentHash: C3,
    });
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("the moved bytes sent as an edit of B's own server file are a conflicting link", () => {
    const w = twoFiles();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveBOntoP(w);
    restart(w);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: FB,
      path: Q,
      base: RB,
      contentHash: C3,
    });
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("B's unpushed save is lost when the device never sends the edit", () => {
    const w = twoFiles();
    crash(w);
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C4,
      derivedFromHash: C3,
      priorLocalHash: C3,
    });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveBOntoP(w);
    restart(w);
    settledWithBMissingOnA(w);
    const a = w.dev(A);
    a.files = a.files.filter((f) => f.path !== P);
    a.files.push({ path: P, contentHash: C4 });
    assertFinding(
      checkRunInvariants(w.state, w.ledger),
      "INV-7",
      "latest-at-quiescence",
      /not reachable/,
    );
  });

  test("A's unpushed save is lost when the device sends B's edit but never the create where A went", () => {
    const w = twoFiles();
    crash(w);
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: AWAY, leavesSyncedSet: false });
    moveBOntoP(w);
    restart(w);
    sendEditOfF(w);
    commitEditOfF(w);
    settledWithBMissingOnA(w);
    w.dev(A).files.push({ path: AWAY, contentHash: C2 });
    assertFinding(
      checkRunInvariants(w.state, w.ledger),
      "INV-7",
      "latest-at-quiescence",
      /not reachable/,
    );
  });

  test("a move sent for B, which the device never took in, has no provenance (FR-045)", () => {
    const w = twoFiles();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveBOntoP(w);
    restart(w);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OM"),
      kind: "move",
      file: FB,
      path: P,
      base: RB,
      contentHash: null,
    });
    assertFinding(w.ledger.identity.findings, "INV-7", "G4:no-provenance", /never moved/);
  });

  test("a delete sent for A, which the device never took in, is unrequested (FR-045)", () => {
    const w = twoFiles();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveBOntoP(w);
    restart(w);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OD"),
      kind: "delete",
      file: F,
      path: P,
      base: R1,
      contentHash: null,
    });
    assertFinding(w.ledger.identity.findings, "INV-3", "G4:unrequested-delete", /FR-045/);
  });
});
