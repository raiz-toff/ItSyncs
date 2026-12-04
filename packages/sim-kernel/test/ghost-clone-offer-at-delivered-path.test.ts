/**
 * Decision AW (2026-11-26) with FR-066 and FR-068: a clone's inherited copy of a file is its own
 * logical file, linked to its source's version by duty. When a response then gives the clone the
 * source's server file at another path, the clone moves its local file there itself, and a clone
 * that lost its store offers the file where it lies. The offer carries the clone's copy, which the
 * ledger keeps under the clone's own logical file, at a path delivered for the server file of the
 * logical file the copy shares its duty root with (seed 466 at 70 actions, `G4:no-provenance`).
 *
 * Still reported: the same bytes on a device with no clone record, and a path delivered for
 * another server file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import { A, C1, C2, file, op, path, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";
const G = file("G");
const X = file("X");
const Q = path("todo.md");
const MOVED = path("todo-moved.md");

interface Options {
  /** Whether D is recorded as a clone of A. */
  readonly clone?: boolean;
  /** The server file a response delivers at MOVED to D. */
  readonly delivered?: "G" | "X";
}

/**
 * The user saves C2 as a new file at Q on A; D is copied from A and seeded with it. A's create of
 * Q is committed as G. The server then has G at MOVED and a response gives D that path, so D moves
 * its local file there. D loses its store, reads its file at MOVED and offers it there.
 */
function world(options: Options = {}): World {
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
  if (options.clone ?? true) {
    w.ledger.recordClonedStore(D, []);
    w.ledger.recordClonedQueue(A, D, []);
  }
  w.ledger.recordSeedFile({ device: D, path: Q, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: Q,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RG1", kind: "create", hash: C2, file: G, path: Q });
  w.decide(A, "OC", "create", "committed", { hash: C2, revisions: [rev("RG1")], file: G, path: Q });
  w.acknowledge(A, "OC", "committed", rev("RG1"), C2);
  if (options.delivered === "X") {
    w.commit({ op: "OX", rev: "RX1", kind: "create", hash: C1, file: X, path: MOVED });
    w.ledger.recordDelivery({ device: D, file: X, revision: rev("RX1"), path: MOVED });
  } else {
    w.commit({ op: "OR", rev: "RG2", kind: "revival", hash: C2, file: G, path: MOVED });
    w.ledger.recordDelivery({ device: D, file: G, revision: rev("RG2"), path: MOVED });
  }
  w.ledger.recordLocalMove({ device: D, fromPath: Q, toPath: MOVED, contentHash: C2 });
  w.ledger.recordStoreDestroyed({
    device: D,
    localFiles: [{ path: MOVED, contentHash: C2 }],
    storeHashes: [],
    serverDurableHashes: [],
  });
  w.ledger.recordReconcileStarted(D);
  w.ledger.recordVaultRead({ device: D, path: MOVED, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: D,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: MOVED,
    base: null,
    contentHash: C2,
    fromQueuedOperation: false,
  });
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("decision AW: a clone's copy offered where it lies, at a path delivered for its source's server file", () => {
  test("the clone's offer at the delivered path carries its inherited copy", () => {
    assert.deepEqual(clauses(world()), []);
  });

  test("near miss: the same bytes on a device with no clone record share no duty root", () => {
    assert.deepEqual(clauses(world({ clone: false })), ["G4:no-provenance"]);
  });

  test("near miss: the path was delivered for another server file", () => {
    assert.deepEqual(clauses(world({ delivered: "X" })), ["G4:no-provenance"]);
  });
});
