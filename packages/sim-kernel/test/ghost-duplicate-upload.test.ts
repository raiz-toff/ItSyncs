/**
 * G5 `duplicate-upload`: one version of one local file is uploaded as a new file once.
 *
 * Seed 309 before its device fix: device A's create ended as a conflict copy G, the user's move of it
 * was refused, so the local file stayed at the user's path, and the user's next save there was
 * committed as G's edit and acknowledged. The device then took that same local file for a new one
 * and sent the same version as a create, which the server answered with another conflict copy. Every
 * rule accepted it: the second copy is a copy of a known logical file at its own path.
 *
 * The near misses are the ways a second server file with the same content is decided or intended.
 * Other rules may still judge those; only this rule's clause is asked about here.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import type { GhostLedger } from "#src/ghost/ledger.js";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  h,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const C5 = h("c5");
const G = file("G");
const H = file("H");
const COPY = path("notes/a-copy.md");
const SECOND = path("notes/a-second.md");
const Y = path("notes/y.md");
const RG1 = rev("RG1");
const RG2 = rev("RG2");
const RH = rev("RH");

type Kind = "create" | "conflict-copy" | "reconcile-offer";

function userSave(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
}

function edited(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O4"),
    kind: "edit",
    file: G,
    path: null,
    base: RG1,
    contentHash: C4,
  });
  w.commit({ op: "O4", rev: "RG2", kind: "edit", hash: C4, file: G, path: COPY });
  w.decide(A, "O4", "edit", "committed", {
    base: RG1,
    hash: C4,
    file: G,
    path: COPY,
    revisions: [RG2],
  });
}

/** A's C2 over F ended as copy G, still at P on the device; C4 saved over it, committed as G's edit. */
function copied(): World {
  const w = new World();
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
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
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  userSave(w, P, C4, C2);
  edited(w);
  return w;
}

function told(w: World): void {
  w.acknowledge(A, "O4", "committed", RG2, C4);
}

/** The same, with G's edit acknowledged: the device was told C4 is G's. */
function uploaded(): World {
  const w = copied();
  told(w);
  return w;
}

function queueIt(w: World, hash: ContentHash, at: VaultPath): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("O9"),
    contentHash: hash,
    target: { path: at },
  });
}

function sendAndCommit(w: World, hash: ContentHash, at: VaultPath, kind: Kind): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O9"),
    kind,
    file: kind === "conflict-copy" ? F : null,
    path: kind === "conflict-copy" ? null : at,
    base: kind === "conflict-copy" ? R1 : null,
    contentHash: hash,
  });
  w.commit({
    op: "O9",
    rev: "RH",
    kind: "conflict-copy",
    hash,
    file: H,
    path: SECOND,
    conflictCopyOf: F,
  });
}

/** The device reads the local file again, queues it and sends it, and the server makes file H. */
function again(w: World, fields: { hash?: ContentHash; at?: VaultPath; kind?: Kind } = {}): World {
  const hash = fields.hash ?? C4;
  const at = fields.at ?? P;
  queueIt(w, hash, at);
  sendAndCommit(w, hash, at, fields.kind ?? "create");
  return w;
}

const reported = (w: World): string[] =>
  w.ledger.identity.findings
    .filter((f) => f.clause === "G5:duplicate-upload")
    .map((f) => f.invariant);

function between(change: (ledger: GhostLedger, w: World) => void): World {
  const w = uploaded();
  change(w.ledger, w);
  return again(w);
}

describe("the same version of one local file uploaded again as a new file (seed 309)", () => {
  for (const kind of ["create", "conflict-copy", "reconcile-offer"] as const) {
    test(`reported: a ${kind} of the version the device was told is the copy's`, () => {
      assert.deepEqual(reported(again(uploaded(), { kind })), ["INV-2"]);
    });
  }

  test("reported: also when the copy has another device's later revision by then", () => {
    const w = uploaded();
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("OBG"),
      kind: "edit",
      file: G,
      path: null,
      base: RG2,
      contentHash: C5,
    });
    w.commit({ op: "OBG", rev: "RG3", kind: "edit", hash: C5, file: G, path: COPY });
    assert.deepEqual(reported(again(w)), ["INV-2"]);
  });

  test("reported: after a crash and a restart, which lose none of the device's durable records", () => {
    const w = between((ledger) => {
      ledger.recordDeviceCrash({ device: A });
      ledger.recordDeviceRestart(A);
    });
    assert.deepEqual(reported(w), ["INV-2"]);
  });

  test("reported: after another device's reconcile and exclusion", () => {
    const w = between((ledger) => {
      ledger.recordReconcileStarted(B);
      ledger.recordSelectiveSyncRule({ device: B, pathRule: "notes/" });
    });
    assert.deepEqual(reported(w), ["INV-2"]);
  });
});

describe("decided and intended second files are not this rule's", () => {
  test("the first conflict copy, and the edit of it (FR-030)", () => {
    assert.deepEqual(reported(uploaded()), []);
  });

  test("a later save the server does not have yet", () => {
    const w = uploaded();
    userSave(w, P, C5, C4);
    assert.deepEqual(reported(again(w, { hash: C5 })), []);
  });

  test("a create the device had queued before it was told (decisions AD and AL)", () => {
    const w = copied();
    queueIt(w, C4, P);
    told(w);
    sendAndCommit(w, C4, P, "create");
    assert.deepEqual(reported(w), []);
  });

  test("an acknowledgement that never reached the device", () => {
    assert.deepEqual(reported(again(copied())), []);
  });

  test("an acknowledgement that only named another operation's revision", () => {
    const w = copied();
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O5"),
      kind: "edit",
      file: G,
      path: null,
      base: RG1,
      contentHash: C4,
    });
    w.acknowledge(A, "O5", "already-present", RG2, C4);
    assert.deepEqual(reported(again(w)), []);
  });

  test("the user moved the file away, whether or not the device took it in (decisions F, F2, AT, FR-074)", () => {
    const w = uploaded();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Y, leavesSyncedSet: false });
    assert.deepEqual(reported(again(w, { at: Y })), []);
  });

  test("the user moved the file before the answer reached the device (decisions AT and AL)", () => {
    const w = copied();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Y, leavesSyncedSet: false });
    told(w);
    assert.deepEqual(reported(again(w, { at: Y })), []);
  });

  test("the user moved the file away and back", () => {
    const w = between((ledger) => {
      ledger.recordUserMove({ device: A, fromPath: P, toPath: Y, leavesSyncedSet: false });
      ledger.recordUserMove({ device: A, fromPath: Y, toPath: P, leavesSyncedSet: false });
    });
    assert.deepEqual(reported(w), []);
  });

  test("the user deleted the file and saved the same bytes again (decisions AA, BH, BM, BO)", () => {
    const w = between((ledger, world) => {
      ledger.recordUserDelete({ device: A, path: P, localHash: C4 });
      userSave(world, P, C4, null);
    });
    assert.deepEqual(reported(w), []);
  });

  test("the user saved the same bytes over the file: another version", () => {
    const w = between((_ledger, world) => userSave(world, P, C4, C4));
    assert.deepEqual(reported(w), []);
  });

  test("a reconcile began since (FR-066, FR-068, decisions J, AK, P and BK)", () => {
    assert.deepEqual(reported(between((ledger) => ledger.recordReconcileStarted(A))), []);
  });

  test("an open reconcile began again since (decision R)", () => {
    assert.deepEqual(reported(between((ledger) => ledger.recordReconcileRestarted(A))), []);
  });

  test("the device's store was destroyed since (FR-063)", () => {
    const w = between((ledger) => {
      ledger.recordStoreDestroyed({
        device: A,
        localFiles: [{ path: P, contentHash: C4 }],
        storeHashes: [],
        serverDurableHashes: [],
      });
    });
    assert.deepEqual(reported(w), []);
  });

  test("the server was restored since, also to a history that still has the revision (FR-085)", () => {
    const w = between((ledger) => {
      ledger.recordRollback({ removedRevisions: [], removedHashes: [], removedUndoPoints: [] });
    });
    assert.deepEqual(reported(w), []);
  });

  test("a rule of the device covered the file, in force or ended since it was saved (decisions I and M)", () => {
    const standing = between((ledger) => {
      ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    });
    assert.deepEqual(reported(standing), []);
    const w = copied();
    const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.endCause(rule);
    told(w);
    assert.deepEqual(reported(again(w)), []);
  });

  test("the copy was deleted since, also when it lives again (FR-074, decision AD)", () => {
    const deleted = between((_ledger, w) => {
      w.commit({
        op: "OD",
        rev: "RGD",
        kind: "delete",
        hash: C4,
        file: G,
        path: COPY,
        state: "deleted",
      });
    });
    assert.deepEqual(reported(deleted), []);
    const revived = between((_ledger, w) => {
      w.commit({
        op: "OD",
        rev: "RGD",
        kind: "delete",
        hash: C4,
        file: G,
        path: COPY,
        state: "deleted",
      });
      w.commit({ op: "OR", rev: "RGR", kind: "revival", hash: C4, file: G, path: COPY });
    });
    assert.deepEqual(reported(revived), []);
  });

  test("the device wrote other bytes over the file", () => {
    const w = between((ledger) => {
      ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
      ledger.recordLocalWrite({ device: A, path: P, contentHash: C4 });
    });
    assert.deepEqual(reported(w), []);
  });

  test("another device's save of the same bytes (decision AW)", () => {
    const w = uploaded();
    w.ledger.recordUserSave({
      device: B,
      path: Y,
      contentHash: C4,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: B, path: Y, contentHash: C4 });
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("O9"),
      kind: "create",
      file: null,
      path: Y,
      base: null,
      contentHash: C4,
    });
    w.commit({ op: "O9", rev: "RH", kind: "create", hash: C4, file: H, path: Y });
    assert.deepEqual(reported(w), []);
  });
});

/** A reconcile's offer of C2 at `offeredAt`, answered with copy G, and the device told. */
function offered(offeredAt: VaultPath): World {
  const w = new World();
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.ledger.recordReconcileStarted(A);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "reconcile-offer",
    file: null,
    path: offeredAt,
    base: null,
    contentHash: C2,
    fromQueuedOperation: true,
  });
  w.commit({
    op: "O3",
    rev: "RG1",
    kind: "conflict-copy",
    hash: C2,
    file: G,
    path: COPY,
    conflictCopyOf: F,
  });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  return w;
}

describe("a reconcile offer that made the first file", () => {
  test("reported: the file offered at its path, unchanged there, sent again after it (FR-073)", () => {
    assert.deepEqual(reported(again(offered(P), { hash: C2 })), ["INV-2"]);
  });

  test("not reported: queued work offered at the path it was queued for, and the local file elsewhere (FR-068, decision J)", () => {
    assert.deepEqual(reported(again(offered(Y), { hash: C2 })), []);
  });
});

test("the fixtures commit the second file as a revision of its own", () => {
  const w = again(uploaded());
  assert.equal(w.ledger.revision(RH)?.file, H);
});
