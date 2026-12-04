/**
 * Decision AW with G3 (seed 1536): a cloned device starts as a copy of its source. The server
 * moved a file onto a path where the source keeps another file of its own, unseen by the source.
 * The clone holds the server file at the path its cloned store binds it to, and seeding by path
 * also links the clone's copy of the source's other file to that server file, so the logical file
 * stands at two paths on the clone. When the clone loses its store and offers the server file from
 * where the harness seeded it, the server commits a new file there, as for a user's own save lying
 * beside a second local file of the logical file (`#offeredBesideSecondFile`).
 *
 * Still reported: the version at the offered path is one the clone's device wrote there itself,
 * and the same offer while the server file is live at that very path is only a family member.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import { A, C1, C2, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";
const N = file("N");
const Q = path("daily/b.md");

interface Options {
  /** The clone's device writes the server file's bytes at P itself after the copy. */
  readonly deviceRewrote?: boolean;
}

/**
 * A and B hold F at P with C1. The server moves F to Q (a web move). Unseen by A, the user on A
 * saves a new file C2 at Q. D is copied from A: its store binds F at P, and its vault holds P and
 * Q. D loses its store, reads P and offers it, and the server commits the offer as new file N at
 * P, where nothing is live.
 */
function world(options: Options = {}): World {
  const w = new World();
  w.commit({ op: "OW", rev: "RF2", kind: "move", hash: C1, file: F, path: Q, origin: "web" });
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordClonedStore(D, [{ fileId: F, path: P, baseHash: C1 }]);
  w.ledger.recordClonedQueue(A, D, []);
  w.ledger.recordSeedFile({ device: D, path: P, contentHash: C1 });
  w.ledger.recordSeedFile({ device: D, path: Q, contentHash: C2 });
  if (options.deviceRewrote === true) {
    w.ledger.recordDownload({ device: D, revision: rev("R1"), contentHash: C1 });
    w.ledger.recordLocalWrite({ device: D, path: P, contentHash: C1 });
  }
  w.ledger.recordStoreDestroyed({
    device: D,
    localFiles: [
      { path: P, contentHash: C1 },
      { path: Q, contentHash: C2 },
    ],
    storeHashes: [],
    serverDurableHashes: [],
  });
  w.ledger.recordReconcileStarted(D);
  w.ledger.recordVaultRead({ device: D, path: P, contentHash: C1 });
  w.ledger.recordOperationSent({
    device: D,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C1,
    fromQueuedOperation: false,
  });
  w.commit({ op: "OF", rev: "RN1", kind: "create", hash: C1, file: N, path: P });
  w.decide(D, "OF", "reconcile-offer", "committed", {
    hash: C1,
    revisions: [rev("RN1")],
    file: N,
    path: P,
  });
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("decision AW: a clone's offer from where the harness seeded the file, beside a second copy", () => {
  test("the fixture links the clone's copy of the source's other file to the server file by path", () => {
    const w = world();
    const { identity } = w.ledger;
    const atQ = identity.occupant(D, Q);
    assert.ok(atQ !== null);
    assert.equal(identity.fileOf(atQ.logical), F);
  });

  test("the clone's offer of the file from where the harness seeded it is explained", () => {
    assert.deepEqual(clauses(world()), []);
  });

  test("near miss: a version the clone's device wrote at the offered path stays unexplained", () => {
    const found = clauses(world({ deviceRewrote: true }));
    assert.ok(
      found.includes("G5:unexplained-revision"),
      `expected G5:unexplained-revision, got ${found.join(", ")}`,
    );
  });
});
