/**
 * Owner decision F with a move whose target the device's own reconcile offer bound (seed 763,
 * device A). The user saves a new file at Q and the device queues its create there. Inside a
 * running cold-start reconcile the user moves the file from Q to T, and the device takes no move
 * item for it. The reconcile finds the file at T and offers it there (FR-068); the server commits
 * the offer as the file's server file G, the device is told so and binds T to G (FR-071). The user
 * saves at T, the reconcile finishes and the device crashes. After the restart the device sends
 * the user's save as an edit of G.
 *
 * The ledger used to judge the move at the crash as never taken in, made the file at T a new
 * logical file (`unobservedMove`), and refused that edit as an edit of G with another file's bytes
 * (INV-7 G3:conflicting-link). The device's own acknowledged offer at T, sent after that very move,
 * of the moved file's bytes, and committed as a server file of the moved file, is the wire's proof
 * that the device took the file in where the move left it.
 *
 * Still reported: the same edit when the offer was at another path, was another device's, started
 * a server file of another logical file, was made before the move, or was no reconcile offer.
 */
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import type { LedgerOperationKind } from "#src/ghost/ledger.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C2,
  C3,
  file,
  h,
  op,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("inbox.md");
const T = path("todo.md");
const N = path("notes/b.md");
const G = file("G");
const RG = rev("RG");
const C5 = h("c5");

function move(w: World, from: VaultPath, to: VaultPath): void {
  w.ledger.recordUserMove({ device: A, fromPath: from, toPath: to, leavesSyncedSet: false });
}

function save(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null = null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

/** The user saves a new file at Q and device A durably queues its create there. */
function newFileQueuedAtQ(w: World): void {
  save(w, Q, C2);
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: Q },
  });
}

/**
 * `device` reads `at` and sends what it read as `kind`; the server commits it as server file G at
 * `at` and `device` is told so.
 */
function offerCommitted(
  w: World,
  at: VaultPath,
  hash: ContentHash,
  device: DeviceId = A,
  kind: LedgerOperationKind = "reconcile-offer",
): void {
  w.ledger.recordVaultRead({ device, path: at, contentHash: hash });
  w.ledger.recordOperationSent({
    device,
    operationId: op("OO"),
    kind,
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
  w.commit({ op: "OO", rev: "RG", kind: "create", hash, file: G, path: at });
  w.decide(device, "OO", kind, "committed", { file: G, path: at, hash, revisions: [RG] });
  w.acknowledge(device, "OO", "committed", RG, hash);
}

/**
 * The user saves over C2 at `at`, the reconcile finishes, A crashes and restarts, and A reads `at`
 * and sends what it read as an edit of G.
 */
function saveCrashAndEdit(w: World, at: VaultPath = T): void {
  save(w, at, C3, C2);
  w.ledger.recordReconcileFinished(A);
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C3 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C3,
    target: { file: G },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: null,
    base: RG,
    contentHash: C3,
  });
}

const findings = (w: World) => w.ledger.identity.findings;
const conflicting = (w: World): void =>
  assertFinding(findings(w), "INV-7", "G3:conflicting-link", /OE from device A/);

describe("accepted: the device's own reconcile offer bound the move's target to a server file of the moved file", () => {
  test("the user's save at the target may be sent as an edit of that server file after a crash", () => {
    const w = new World();
    newFileQueuedAtQ(w);
    w.ledger.recordReconcileStarted(A);
    move(w, Q, T);
    offerCommitted(w, T, C2);
    saveCrashAndEdit(w);
    assertClean(findings(w));
  });

  test("the same for a new file whose create the device had not queued yet", () => {
    const w = new World();
    save(w, Q, C2);
    w.ledger.recordReconcileStarted(A);
    move(w, Q, T);
    offerCommitted(w, T, C2);
    saveCrashAndEdit(w);
    assertClean(findings(w));
  });
});

describe("still reported", () => {
  test("the offer was made at another path: where the user's next move took the file", () => {
    const w = new World();
    newFileQueuedAtQ(w);
    w.ledger.recordReconcileStarted(A);
    move(w, Q, T);
    move(w, T, N);
    offerCommitted(w, N, C2);
    saveCrashAndEdit(w, N);
    conflicting(w);
  });

  test("the offer was another device's", () => {
    const w = new World();
    newFileQueuedAtQ(w);
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileStarted(B);
    move(w, Q, T);
    offerCommitted(w, T, C2, B);
    saveCrashAndEdit(w);
    assertFinding(findings(w), "INV-7", "G3:unknown-target", /OE from device A/);
  });

  test("the server file the offer started belongs to another logical file", () => {
    const w = new World();
    newFileQueuedAtQ(w);
    w.ledger.recordReconcileStarted(A);
    move(w, Q, T);
    move(w, T, N);
    save(w, T, C5);
    offerCommitted(w, T, C5);
    saveCrashAndEdit(w, N);
    conflicting(w);
  });

  test("the offer was made before the move: an earlier visit to the target, moved away and back", () => {
    const w = new World();
    newFileQueuedAtQ(w);
    w.ledger.recordReconcileStarted(A);
    move(w, Q, T);
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: "move",
      toPaths: [T],
    });
    offerCommitted(w, T, C2);
    move(w, T, Q);
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [G],
      queued: [],
      kind: "move",
      toPaths: [Q],
    });
    move(w, Q, T);
    saveCrashAndEdit(w);
    conflicting(w);
  });

  test("no reconcile offer: a plain create at the target that the device never queued", () => {
    const w = new World();
    newFileQueuedAtQ(w);
    move(w, Q, T);
    offerCommitted(w, T, C2, A, "create");
    saveCrashAndEdit(w);
    conflicting(w);
  });
});
