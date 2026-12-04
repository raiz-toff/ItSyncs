/**
 * Owner decision F with a path the device's own reconcile offer bound to another server file
 * (FR-071; seed 818, device C). The device holds file F at P and queues an edit of it. It crashes,
 * and while it is down the user deletes the file at P. After the restart its reconcile offers what
 * the queued edit held at P (FR-068); the server commits that offer as a new server file G at P and
 * the device is told so. A new file committed at a path ends the binding the device had there, so
 * the device binds P to G. The user then saves a new file at P. Later the device is given F at Q
 * and writes it there, crashes again, the user deletes the file at Q while it is down, and after the
 * restart saves again in the file at P and then saves a new file at Q, which the device sends as an
 * edit of F (decision F: a file saved at the path an unobserved delete emptied continues the bound
 * file there).
 *
 * The ledger used to let the save at P continue F, as if the device still bound P to F, so F stood
 * at P and at Q on the device, and the user's later save at P put F back at P. When F then left Q,
 * the save at Q could not continue it, as F was still at P, and its edit of F was refused (INV-7
 * G3:conflicting-link). The device's own acknowledged offer at P,
 * sent and committed as another server file after F left P, is the wire's proof that the device no
 * longer bound P to F.
 *
 * Still reported: the same edit when the offer at P was sent before F left P, was made at another
 * path, ended as a conflict copy, was never acknowledged, or was committed as F's own revision.
 */
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import {
  A,
  assertClean,
  assertFinding,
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
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("daily/a.md");
const ELSEWHERE = path("todo.md");
const G = file("G");
const C5 = h("c5");

function save(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

/** A saves C2 over F at P and durably queues it as an edit of F. */
function editQueued(w: World): void {
  save(w, P, C2, C1);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("QE"),
    contentHash: C2,
    target: { file: F },
  });
}

/** A's reconcile offers at `at` what the queued edit held, from that queued operation. */
function offer(w: World, at: VaultPath): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OO"),
    kind: "reconcile-offer",
    file: null,
    path: at,
    base: null,
    contentHash: C2,
    fromQueuedOperation: true,
  });
}

/** The server commits the offer as the new server file G at `at`; `told` when A hears so. */
function committedAsG(w: World, at: VaultPath, told = true): void {
  w.commit({ op: "OO", rev: "RG", kind: "create", hash: C2, file: G, path: at });
  w.decide(A, "OO", "reconcile-offer", "committed", {
    file: G,
    path: at,
    hash: C2,
    revisions: [rev("RG")],
  });
  if (told) w.acknowledge(A, "OO", "committed", rev("RG"), C2);
}

/**
 * The user saves a new file at P; A writes F at Q; A crashes, the user deletes the file at Q, A
 * restarts, the user saves again at P and saves a new file at Q, and A sends it as an edit of F.
 */
function thenEditOfFAtQ(w: World): void {
  save(w, P, C3, null);
  w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C1 });
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: Q, localHash: C1 });
  restart(w);
  save(w, P, C5, C3);
  save(w, Q, C4, null);
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C4 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C4,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: null,
    base: rev("R2"),
    contentHash: C4,
  });
}

/** F was moved on the server to Q, and A's reconcile is given F there. */
function givenFAtQ(w: World): void {
  w.commit({ op: "OM", rev: "R2", kind: "move", hash: C1, path: Q });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: Q });
}

/**
 * The edit is queued, A crashes, the user deletes the file at P, A restarts, reconciles and is
 * given F at Q.
 */
function deletedWhileDown(w: World): void {
  editQueued(w);
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  restart(w);
  w.ledger.recordReconcileStarted(A);
  givenFAtQ(w);
}

const findings = (w: World) => w.ledger.identity.findings;
const conflicting = (w: World): void =>
  assertFinding(findings(w), "INV-7", "G3:conflicting-link", /OE from device A/);

describe("accepted: the device's own offer at the emptied path was committed as another server file", () => {
  test("a file saved at that path afterwards is no edit of the file that left, so that file may continue elsewhere", () => {
    const w = new World();
    deletedWhileDown(w);
    offer(w, P);
    committedAsG(w, P);
    thenEditOfFAtQ(w);
    assertClean(findings(w));
  });
});

describe("still reported", () => {
  test("the offer at the path was sent before the file left it", () => {
    const w = new World();
    editQueued(w);
    w.ledger.recordReconcileStarted(A);
    offer(w, P);
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    restart(w);
    givenFAtQ(w);
    committedAsG(w, P);
    thenEditOfFAtQ(w);
    conflicting(w);
  });

  test("the offer was made at another path", () => {
    const w = new World();
    deletedWhileDown(w);
    offer(w, ELSEWHERE);
    committedAsG(w, ELSEWHERE);
    thenEditOfFAtQ(w);
    conflicting(w);
  });

  test("the offer ended as a conflict copy", () => {
    const w = new World();
    deletedWhileDown(w);
    offer(w, P);
    w.commit({ op: "OO", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: ELSEWHERE });
    w.acknowledge(A, "OO", "conflict-copy", rev("RG"), C2);
    thenEditOfFAtQ(w);
    conflicting(w);
  });

  test("the offer's result never reached the device", () => {
    const w = new World();
    deletedWhileDown(w);
    offer(w, P);
    committedAsG(w, P, false);
    thenEditOfFAtQ(w);
    conflicting(w);
  });

  test("the offer was committed as a revision of the file that left", () => {
    const w = new World();
    deletedWhileDown(w);
    offer(w, P);
    w.commit({ op: "OO", rev: "RF", kind: "edit", hash: C2 });
    w.acknowledge(A, "OO", "committed", rev("RF"), C2);
    thenEditOfFAtQ(w);
    conflicting(w);
  });
});
