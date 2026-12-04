/**
 * INV-7 G4 at full length (2026-11-24): reconcile offers of a file the ledger has recorded elsewhere.
 *
 * FR-066: a cold-start reconcile offers each local file where it lies. Seeds 596, 116 and 36: the
 * user moves a file, the reconcile downloads the file's server file at its old path (owner decision
 * J), so the ledger records the logical file there again, and a later reconcile reads the user's
 * file where the user moved it and offers it there.
 *
 * FR-030, FR-041 and FR-050: a response naming another path for a file changes where the device
 * holds it. Seeds 386, 166, 196 and 126: a create or edit ends as a conflict copy, or an
 * acknowledgement names another current path, the device moves the local file there itself, the
 * device's store is lost, and the reconcile offers the file where it lies. Seed 769 (FR-068): a
 * queued edit's file is moved on the server, the device pulls the move while its local file is
 * gone, and the reconcile offers the queued content at the pulled path.
 *
 * Still reported: a path only a machine's own unjournaled move took the bytes to, bytes a machine
 * wrote, a path delivered to another device or for another file, a delivery older than the read of
 * a file that does not lie there, a file the user moved on after the delivery, and the same offer
 * not marked as coming from a queued operation.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const H = file("H");
const NEW = path("notes/n.md");
const COPY = path("notes/n-copy.md");
const Q = path("notes/q.md");
const Z = path("notes/z.md");

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

function offer(
  w: World,
  at: VaultPath,
  hash: ContentHash,
  fromQueuedOperation: boolean,
  id = "OF",
): string[] {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "reconcile-offer",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
    fromQueuedOperation,
  });
  return clauses(w);
}

function save(w: World, at: VaultPath, hash: ContentHash, prior: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
}

/** The reconcile downloads F's server file at P again: the ledger records F's file there. */
function downloadedAtOldPath(w: World): void {
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
}

describe("a reconcile offer of a file where it lies, after the user's move (FR-066, decision J)", () => {
  /** A saves C2 over F, the file is moved to Q; nothing of it is read until the reconcile. */
  function movedThenDownloaded(by: "user" | "machine"): World {
    const w = new World();
    save(w, P, C2, C1);
    if (by === "user") {
      w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    } else {
      w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
    }
    downloadedAtOldPath(w);
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    return w;
  }

  test("is traced to the read at the path the user moved the file to", () => {
    assert.deepEqual(offer(movedThenDownloaded("user"), Q, C2, false), []);
  });

  test("near miss: a path only the machine's own move took the bytes to", () => {
    assert.deepEqual(offer(movedThenDownloaded("machine"), Q, C2, false), ["G4:no-provenance"]);
  });

  test("near miss: the offer names a path where the file does not lie", () => {
    assert.deepEqual(offer(movedThenDownloaded("user"), Z, C2, false), ["G4:no-provenance"]);
  });

  test("near miss: bytes a machine wrote at the path the user moved the file to", () => {
    const w = movedThenDownloaded("user");
    w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C3 });
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C3 });
    assert.deepEqual(offer(w, Q, C3, false), ["G4:no-provenance"]);
  });
});

describe("a reconcile offer of a file at the path a result gave it (FR-030, FR-041, FR-066)", () => {
  /** A's create of C2 at NEW ends as conflict copy G at COPY; A moves the local file there. */
  function adoptedCopy(options: { deliverTo?: DeviceId; delivered?: typeof G } = {}): World {
    const w = new World();
    save(w, NEW, C2, null);
    w.ledger.recordVaultRead({ device: A, path: NEW, contentHash: C2 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OC"),
      kind: "create",
      file: null,
      path: NEW,
      base: null,
      contentHash: C2,
    });
    w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
    w.decide(A, "OC", "create", "conflict-copy", {
      file: null,
      path: NEW,
      hash: C2,
      revisions: [rev("RG")],
    });
    w.acknowledge(A, "OC", "conflict-copy", rev("RG"), C2);
    if (options.delivered === H) {
      w.commit({ op: "OH", rev: "RH", kind: "create", hash: C3, file: H, path: COPY });
    }
    w.ledger.recordDelivery({
      device: options.deliverTo ?? A,
      file: options.delivered ?? G,
      revision: rev(options.delivered === H ? "RH" : "RG"),
      path: COPY,
    });
    w.ledger.recordLocalMove({ device: A, fromPath: NEW, toPath: COPY, contentHash: C2 });
    w.ledger.recordVaultRead({ device: A, path: COPY, contentHash: C2 });
    return w;
  }

  test("is traced to the read at the copy's path", () => {
    assert.deepEqual(offer(adoptedCopy(), COPY, C2, false), []);
  });

  test("near miss: the copy's path was delivered to another device only", () => {
    assert.deepEqual(offer(adoptedCopy({ deliverTo: B }), COPY, C2, false), ["G4:no-provenance"]);
  });

  test("near miss: the path was delivered for another file", () => {
    assert.deepEqual(offer(adoptedCopy({ delivered: H }), COPY, C2, false), ["G4:no-provenance"]);
  });

  test("near miss: the offer names a path no response gave", () => {
    assert.deepEqual(offer(adoptedCopy(), Z, C2, false), ["G4:no-provenance"]);
  });
});

describe("an offer of a queued edit at the path a pulled move gave its file (FR-068, FR-050)", () => {
  /** A queues an edit C2 of F and the local file goes; the server moves F to Q and A is told so. */
  function queuedThenMoved(options: { deliveryFirst?: boolean; movedOn?: boolean } = {}): World {
    const w = new World();
    const pulledMove = (): void => {
      w.commit({ op: "OM", rev: "R2", kind: "move", hash: C1, path: Q });
      w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: Q });
    };
    if (options.deliveryFirst === true) pulledMove();
    save(w, P, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("O2"),
      contentHash: C2,
      target: { file: F },
    });
    if (options.movedOn === true) {
      pulledMove();
      w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Z, leavesSyncedSet: false });
      return w;
    }
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    if (options.deliveryFirst !== true) pulledMove();
    return w;
  }

  test("is traced to the read, though the local file is gone", () => {
    assert.deepEqual(offer(queuedThenMoved(), Q, C2, true), []);
  });

  test("near miss: the same offer not marked as coming from a queued operation", () => {
    assert.deepEqual(offer(queuedThenMoved(), Q, C2, false), ["G4:no-provenance"]);
  });

  test("near miss: the move was delivered before the read", () => {
    assert.deepEqual(offer(queuedThenMoved({ deliveryFirst: true }), Q, C2, true), [
      "G4:no-provenance",
    ]);
  });

  test("near miss: the user moved the file on after the delivery", () => {
    assert.deepEqual(offer(queuedThenMoved({ movedOn: true }), Q, C2, true), ["G4:no-provenance"]);
  });

  test("near miss: an offer at a path no response gave", () => {
    assert.deepEqual(offer(queuedThenMoved(), Z, C2, true), ["G4:no-provenance"]);
  });
});
