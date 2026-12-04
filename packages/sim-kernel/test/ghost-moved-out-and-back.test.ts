/**
 * FR-045, SP-115, rules G3/G5 (2026-11-22): a file moved out of the synced set becomes a delete of
 * its server file, marked "moved out of the synced set". Once the device durably queues that delete
 * for the file, the ledger ends the link between the logical file and its server file on that
 * device: where the file now is, it becomes a new logical file in the moved file's family (the
 * hybrid model of decision F), so moving it back in starts a new server file with fresh history,
 * and a version not yet pushed keeps its duty, which the new file's acknowledgement may meet.
 * Seed 10 at 51 actions, device B.
 *
 * Still reported: the same create when the device queued no delete for the file, when the user's
 * move stayed inside the synced set, and when the delete was queued before the user moved it out.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { checkRunInvariants } from "#src/invariants/index.js";
import {
  assertClean,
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

const OUT = path("archive/c.md");
const BACK = path("notes/c.md");
const G = file("G");

function moveOut(w: World, localHash: ContentHash = C1): void {
  w.ledger.recordUserMove({
    device: B,
    fromPath: P,
    toPath: OUT,
    leavesSyncedSet: true,
    localHash,
  });
}

function queueDelete(w: World): void {
  w.ledger.recordPathOperationQueued({ device: B, files: [F], queued: [], kind: "delete" });
}

function moveBackIn(w: World): void {
  w.ledger.recordUserMove({ device: B, fromPath: OUT, toPath: BACK, leavesSyncedSet: false });
}

/** Device B reads the file back in the synced set, queues and sends its create, committed as G. */
function createBack(w: World, hash: ContentHash = C1): string[] {
  w.ledger.recordVaultRead({ device: B, path: BACK, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: B,
    operationId: op("OC"),
    contentHash: hash,
    target: { path: BACK },
  });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: BACK,
    base: null,
    contentHash: hash,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash, file: G, path: BACK });
  w.decide(B, "OC", "create", "committed", {
    file: G,
    path: BACK,
    hash,
    revisions: [rev("RG")],
  });
  w.acknowledge(B, "OC", "committed", rev("RG"), hash);
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

/** Device B sends and commits the delete of F, marked moved out of the synced set. */
function deleteF(w: World, hash: ContentHash = C1): void {
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("OD"),
    kind: "delete",
    file: F,
    path: P,
    base: R1,
    contentHash: null,
  });
  w.commit({ op: "OD", rev: "R2", kind: "delete", hash, state: "deleted" });
  w.decide(B, "OD", "delete", "committed", { base: R1, revisions: [rev("R2")] });
}

describe("a file moved out of the synced set and back in is a new file (FR-045)", () => {
  test("its create is a new server file, and the delete of the old one stands", () => {
    const w = new World();
    moveOut(w);
    queueDelete(w);
    moveBackIn(w);
    assert.deepEqual(createBack(w), []);
    deleteF(w);
    w.syncDevices();
    assertClean(checkRunInvariants(w.state, w.ledger));
    assert.notEqual(w.ledger.identity.linkOf(G), w.ledger.identity.linkOf(F), "G3 one-to-one");
  });

  test("a save never pushed before the move out is met by the new file's acknowledgement", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: B,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    moveOut(w, C2);
    queueDelete(w);
    moveBackIn(w);
    assert.deepEqual(createBack(w, C2), []);
    deleteF(w, C1);
    w.syncDevices();
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("still reported: the create when the device queued no delete for the file", () => {
    const w = new World();
    moveOut(w);
    moveBackIn(w);
    assert.deepEqual(createBack(w), ["G5:unexplained-revision"]);
  });

  test("still reported: the create after a delete queued for a move inside the synced set", () => {
    const w = new World();
    w.ledger.recordUserMove({ device: B, fromPath: P, toPath: OUT, leavesSyncedSet: false });
    queueDelete(w);
    moveBackIn(w);
    assert.deepEqual(createBack(w), ["G5:unexplained-revision"]);
  });

  test("still reported: the create after a delete queued before the user moved the file out", () => {
    const w = new World();
    queueDelete(w);
    moveOut(w);
    moveBackIn(w);
    assert.deepEqual(createBack(w), ["G5:unexplained-revision"]);
  });

  test("the delete queued only after the user moved the file back in still starts a new file (seed 133)", () => {
    const w = new World();
    moveOut(w);
    moveBackIn(w);
    queueDelete(w);
    assert.deepEqual(createBack(w), []);
    deleteF(w);
    w.syncDevices();
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("a queued create moved out and back in: the delete of the queued create ends its link too (seed 133)", () => {
    const w = new World();
    const NEW = path("notes/n.md");
    const H = file("H");
    w.ledger.recordUserSave({
      device: B,
      path: NEW,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: B, path: NEW, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: B,
      operationId: op("OQ"),
      contentHash: C2,
      target: { path: NEW },
    });
    w.ledger.recordUserMove({
      device: B,
      fromPath: NEW,
      toPath: OUT,
      leavesSyncedSet: true,
      localHash: C2,
    });
    moveBackIn(w);
    w.ledger.recordPathOperationQueued({
      device: B,
      files: [],
      queued: [op("OQ")],
      kind: "delete",
    });
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("OQ"),
      kind: "create",
      file: null,
      path: NEW,
      base: null,
      contentHash: C2,
    });
    w.commit({ op: "OQ", rev: "RH", kind: "create", hash: C2, file: H, path: NEW });
    w.decide(B, "OQ", "create", "committed", {
      file: H,
      path: NEW,
      hash: C2,
      revisions: [rev("RH")],
    });
    w.acknowledge(B, "OQ", "committed", rev("RH"), C2);
    assert.deepEqual(createBack(w, C2), []);
    assert.notEqual(w.ledger.identity.linkOf(G), w.ledger.identity.linkOf(H), "G3 one-to-one");
  });

  test("still reported: a queued create's later create at a path it only moved to inside the synced set", () => {
    const w = new World();
    const NEW = path("notes/n.md");
    const H = file("H");
    w.ledger.recordUserSave({
      device: B,
      path: NEW,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: B, path: NEW, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: B,
      operationId: op("OQ"),
      contentHash: C2,
      target: { path: NEW },
    });
    w.ledger.recordUserMove({ device: B, fromPath: NEW, toPath: BACK, leavesSyncedSet: false });
    w.ledger.recordPathOperationQueued({
      device: B,
      files: [],
      queued: [op("OQ")],
      kind: "delete",
    });
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("OQ"),
      kind: "create",
      file: null,
      path: NEW,
      base: null,
      contentHash: C2,
    });
    w.commit({ op: "OQ", rev: "RH", kind: "create", hash: C2, file: H, path: NEW });
    w.decide(B, "OQ", "create", "committed", {
      file: H,
      path: NEW,
      hash: C2,
      revisions: [rev("RH")],
    });
    w.acknowledge(B, "OQ", "committed", rev("RH"), C2);
    assert.notDeepEqual(createBack(w, C2), []);
  });
});

describe("a queued create moved out of the synced set and back in (seeds 31 and 780)", () => {
  const NEW = path("notes/new.md");
  const H = file("H");

  /**
   * B saves a new file and queues its create, the user moves it out of the synced set, B queues the
   * delete for that against the queued create (or not), and the file comes back in: by a move to
   * BACK, or where it is once the rules stop excluding its folder. B's queued create commits as H,
   * and B's create of the file back in the synced set as G.
   */
  function run(queueDeleteForMoveOut: boolean, backByMove: boolean): string[] {
    const w = new World();
    w.ledger.recordUserSave({
      device: B,
      path: NEW,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: B, path: NEW, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: B,
      operationId: op("OQ"),
      contentHash: C2,
      target: { path: NEW },
    });
    w.ledger.recordUserMove({
      device: B,
      fromPath: NEW,
      toPath: OUT,
      leavesSyncedSet: true,
      localHash: C2,
    });
    if (queueDeleteForMoveOut) {
      w.ledger.recordPathOperationQueued({
        device: B,
        files: [],
        queued: [op("OQ")],
        kind: "delete",
      });
    }
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("OQ"),
      kind: "create",
      file: null,
      path: NEW,
      base: null,
      contentHash: C2,
    });
    w.commit({ op: "OQ", rev: "RH", kind: "create", hash: C2, file: H, path: NEW });
    const at = backByMove ? BACK : OUT;
    if (backByMove) {
      w.ledger.recordUserMove({ device: B, fromPath: OUT, toPath: BACK, leavesSyncedSet: false });
    }
    w.ledger.recordVaultRead({ device: B, path: at, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: B,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: at },
    });
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("OC"),
      kind: "create",
      file: null,
      path: at,
      base: null,
      contentHash: C2,
    });
    w.commit({ op: "OC", rev: "RG", kind: "create", hash: C2, file: G, path: at });
    return w.ledger.identity.findings.map((finding) => finding.clause);
  }

  test("moved back in: the create is a new server file", () => {
    assert.deepEqual(run(true, true), []);
  });

  test("back in when the rules stop excluding its folder: the create is a new server file", () => {
    assert.deepEqual(run(true, false), []);
  });

  test("still reported: the same create when the device queued no delete for the move out", () => {
    assert.deepEqual(run(false, true), ["G5:unexplained-revision"]);
  });
});
