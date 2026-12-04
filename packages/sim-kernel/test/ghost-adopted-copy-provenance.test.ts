/**
 * INV-7 G4 at full length (2026-11-23).
 *
 * Seed 16 at 48 actions: A's edit of F ends as conflict copy G, so A moves its local file to G's
 * path and binds G there (FR-030). The user then moves that local file, and A queues a move of G.
 * The ledger keeps the local file under F's logical file, so the queued move of G is A taking in
 * the user's move: a crash after it must not mark the move "never taken in" (decision F).
 *
 * Seeds 381 and 536 at 60 actions: A's later saves of the copied content are queued as edits of G
 * (FR-030). A cold-start reconcile offers their bytes where G is, at G's path (FR-068), a path the
 * logical file never had on A by any user move.
 *
 * Seed 146 at 45 actions: `device-clone` starts D from A's store, the same device identity with
 * identical state (SP-122). D sends A's queued operations, and offers their bytes in a reconcile;
 * what A had read and queued by the clone counts for D, and an acknowledgement either half receives
 * is the identity's.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";
const G = file("G");
const COPY = path("notes/a-copy.md");
const Q = path("notes/q.md");
const ELSEWHERE = path("notes/z.md");

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

/** A saves C2 over F at P and queues it as an edit of F. */
function editOfF(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("O2"),
    contentHash: C2,
    target: { file: F },
  });
}

/** A's conflict copy O2 of C2, committed as G at COPY and acknowledged. */
function copied(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O2"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O2", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "O2", "conflict-copy", "conflict-copy", {
    base: R1,
    hash: C2,
    revisions: [rev("RG")],
  });
  w.acknowledge(A, "O2", "conflict-copy", rev("RG"), C2);
}

function crashAndRestart(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

describe("a queued move of an adopted conflict copy takes in the user's move (FR-030, seed 16)", () => {
  function movedCopy(queuedFile = G): World {
    const w = new World();
    editOfF(w);
    copied(w);
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: COPY, contentHash: C2 });
    w.ledger.recordUserMove({ device: A, fromPath: COPY, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [queuedFile],
      queued: [],
      kind: "move",
    });
    crashAndRestart(w);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OM"),
      kind: "move",
      file: G,
      path: Q,
      base: rev("RG"),
      contentHash: null,
    });
    return w;
  }

  test("the move of G, sent after a crash, traces to the user's move", () => {
    assert.deepEqual(clauses(movedCopy()), []);
  });

  test("near miss: a queued item naming a file that is no copy takes in nothing", () => {
    assert.deepEqual(clauses(movedCopy(file("H"))), ["G4:no-provenance"]);
  });
});

describe("an offer of a queued edit redirected to a conflict copy, at the copy's path (FR-068)", () => {
  /** A saves C3 over C2 before the copy is acknowledged; the edit is redirected to G. */
  function savedThenCopied(options: { copy?: boolean } = {}): World {
    const w = new World();
    editOfF(w);
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("O3"),
      contentHash: C3,
      target: { queued: op("O2") },
    });
    if (options.copy !== false) copied(w);
    return w;
  }

  function offer(
    w: World,
    at: VaultPath,
    hash: ContentHash = C3,
    fromQueuedOperation = true,
  ): string[] {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OF"),
      kind: fromQueuedOperation ? "reconcile-offer" : "create",
      file: null,
      path: at,
      base: null,
      contentHash: hash,
      ...(fromQueuedOperation ? { fromQueuedOperation } : {}),
    });
    return clauses(w);
  }

  test("seed 381 shape: the later save's bytes offered at G's path trace to the save", () => {
    assert.deepEqual(offer(savedThenCopied(), COPY), []);
  });

  test("near miss: the same offer at a path no copy of the file was committed at", () => {
    assert.deepEqual(offer(savedThenCopied(), ELSEWHERE), ["G4:no-provenance"]);
  });

  test("near miss: no conflict copy of the file was acknowledged on this device", () => {
    const w = savedThenCopied({ copy: false });
    w.commit({ op: "OX", rev: "RX", kind: "create", hash: C1, file: file("X"), path: COPY });
    assert.deepEqual(offer(w, COPY), ["G4:no-provenance"]);
  });

  test("near miss: a plain create, not an offer from a queued operation", () => {
    assert.deepEqual(offer(savedThenCopied(), COPY, C3, false), ["G4:no-provenance"]);
  });

  test("near miss: bytes the device never read", () => {
    assert.deepEqual(offer(savedThenCopied(), COPY, C1), ["G4:no-provenance"]);
  });
});

describe("a device that lost its store offers the user's file where it lies, at the copy's path (FR-066, seed 446)", () => {
  interface LostOptions {
    /** A's conflict copy of the file's content was committed as G and acknowledged. */
    readonly copy?: boolean;
    /** A moves the user's local file to the copy's path. */
    readonly movedToCopy?: boolean;
    /** The user moves the file on from the copy's path before the offer. */
    readonly movedOn?: boolean;
    /** The device itself writes the offered bytes at the copy's path. */
    readonly machineWrote?: boolean;
    /** The device a response gives the copy's path to. */
    readonly deliverTo?: DeviceId;
  }

  /**
   * A queues C2 as an edit of F and the user saves C3 over it. The edit ends as conflict copy G at
   * COPY, which a response tells A, so A moves the local file, now C3, there (FR-030). A loses its
   * store, and its reconcile reads the file at COPY and offers it there, with no queue to mark the
   * offer from.
   */
  function lostStore(options: LostOptions = {}): World {
    const w = new World();
    editOfF(w);
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
    if (options.copy !== false) copied(w);
    else w.commit({ op: "OX", rev: "RX", kind: "create", hash: C1, file: file("X"), path: COPY });
    w.ledger.recordDelivery({
      device: options.deliverTo ?? A,
      file: options.copy !== false ? G : file("X"),
      revision: rev(options.copy !== false ? "RG" : "RX"),
      path: COPY,
    });
    if (options.movedToCopy !== false) {
      w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: COPY, contentHash: C3 });
    }
    if (options.machineWrote) w.ledger.recordLocalWrite({ device: A, path: COPY, contentHash: C3 });
    if (options.movedOn) {
      w.ledger.recordUserMove({ device: A, fromPath: COPY, toPath: Q, leavesSyncedSet: false });
    }
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordDeviceRestart(A);
    w.ledger.recordReconcileStarted(A);
    if (!options.movedOn && (options.movedToCopy !== false || options.machineWrote)) {
      w.ledger.recordVaultRead({ device: A, path: COPY, contentHash: C3 });
    }
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OF"),
      kind: "reconcile-offer",
      file: null,
      path: COPY,
      base: null,
      contentHash: C3,
      fromQueuedOperation: false,
    });
    return w;
  }

  test("the user's later save, lying at the copy's path, is offered there", () => {
    assert.deepEqual(clauses(lostStore()), []);
  });

  test("near miss: bytes the device itself wrote at the copy's path, the user's file elsewhere", () => {
    const w = lostStore({ movedToCopy: false, machineWrote: true });
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });

  test("near miss: the user's file does not lie at the copy's path", () => {
    assert.deepEqual(clauses(lostStore({ movedToCopy: false })), ["G4:no-provenance"]);
  });

  test("near miss: the user moved the file on, so it no longer lies at the copy's path", () => {
    assert.deepEqual(clauses(lostStore({ movedOn: true })), ["G4:no-provenance"]);
  });

  test("near miss: no conflict copy of the file was acknowledged on this device", () => {
    assert.deepEqual(clauses(lostStore({ copy: false })), ["G4:no-provenance"]);
  });

  test("near miss: the copy's path was given to another device only", () => {
    assert.deepEqual(clauses(lostStore({ deliverTo: "B" })), ["G4:no-provenance"]);
  });
});

describe("a cloned device sends and offers what its source had queued (SP-122, seed 146)", () => {
  /** A saves C2 as a new file at Q and queues its create OC. */
  function queuedCreate(w: World, hash: ContentHash = C2, id = "OC"): void {
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: hash,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: hash });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op(id),
      contentHash: hash,
      target: { path: Q },
    });
  }

  function cloned(w: World, queue: readonly string[] = ["OC"]): void {
    w.ledger.recordClonedStore(D, []);
    w.ledger.recordClonedQueue(
      A,
      D,
      queue.map((id) => ({ operationId: op(id) })),
    );
  }

  function send(
    w: World,
    id: string,
    kind: "create" | "reconcile-offer",
    hash: ContentHash = C2,
  ): string[] {
    w.ledger.recordOperationSent({
      device: D,
      operationId: op(id),
      kind,
      file: null,
      path: Q,
      base: null,
      contentHash: hash,
      ...(kind === "reconcile-offer" ? { fromQueuedOperation: true } : {}),
    });
    return clauses(w);
  }

  test("the clone sends the source's queued create", () => {
    const w = new World();
    queuedCreate(w);
    cloned(w);
    assert.deepEqual(send(w, "OC", "create"), []);
  });

  test("the clone offers the source's queued bytes in a reconcile", () => {
    const w = new World();
    queuedCreate(w);
    cloned(w);
    assert.deepEqual(send(w, "OF", "reconcile-offer"), []);
  });

  test("an acknowledgement the clone receives covers what the source held before the clone", () => {
    const w = new World();
    queuedCreate(w);
    const saved = w.ledger.versions(A)[0];
    assert.ok(saved);
    cloned(w);
    assert.equal(w.ledger.cloneHolds(D, A, saved.at), true);
    assert.equal(w.ledger.cloneHolds(A, D, saved.at), false);
  });

  test("near miss: a device that is no clone cannot send another device's queued create", () => {
    const w = new World();
    queuedCreate(w);
    assert.deepEqual(send(w, "OC", "create"), ["G4:no-provenance"]);
  });

  test("near miss: what the source read after the clone does not count for the clone", () => {
    const w = new World();
    queuedCreate(w);
    cloned(w);
    queuedCreate(w, C3, "OL");
    const later = w.ledger.versions(A).find((v) => v.contentHash === C3);
    assert.ok(later);
    assert.equal(w.ledger.cloneHolds(D, A, later.at), false);
    assert.deepEqual(send(w, "OF", "reconcile-offer", C3), ["G4:no-provenance"]);
  });
});

describe("a reconcile offer of a version the user saved at the offered path (FR-070, seed 222)", () => {
  const Q2 = path("daily/q.md");

  /**
   * A moves F from P to Q2 and saves C2 there; then A's reconcile downloads F's server revision at
   * P, so F's logical file is recorded at P again (owner decision J: two identical files).
   */
  function movedThenDownloaded(): World {
    const w = new World();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q2, leavesSyncedSet: false });
    w.ledger.recordUserSave({
      device: A,
      path: Q2,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    w.ledger.recordVaultRead({ device: A, path: Q2, contentHash: C2 });
    return w;
  }

  function offer(w: World, at: VaultPath, kind: "reconcile-offer" | "create"): string[] {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OF"),
      kind,
      file: null,
      path: at,
      base: null,
      contentHash: C2,
    });
    return clauses(w);
  }

  test("the offer at the path the user saved it traces to the save", () => {
    assert.deepEqual(offer(movedThenDownloaded(), Q2, "reconcile-offer"), []);
  });

  test("near miss: the same bytes offered at another path", () => {
    assert.deepEqual(offer(movedThenDownloaded(), ELSEWHERE, "reconcile-offer"), [
      "G4:no-provenance",
    ]);
  });

  test("near miss: a plain create at that path is still judged by where the file belongs", () => {
    assert.deepEqual(offer(movedThenDownloaded(), Q2, "create"), ["G4:no-provenance"]);
  });
});
