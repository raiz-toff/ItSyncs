/**
 * INV-7 and a version standing in for the user's save (seed 646 at 156 actions and at full length).
 * While device A is down the user saves a file and moves it. The device never took the move in, so
 * on restart its reconcile reads the file at the new path as a version standing in for the save:
 * the same bytes, replacing it, with the same duty root. A offers the stand-in, the server commits
 * it, and A crashes before the answer. The revision is recorded on the stand-in, so the save was
 * reported as lost (`unacknowledged-lost`), and at a later destroyed store as
 * `latest-at-destruction`, although the server held it where A's own operation put it
 * (decision AE).
 *
 * Still reported: a version in the new file with other bytes, which has another duty root; a
 * result no crash took; a revision no longer retained; another device's operation; and, at a
 * destroyed store, a commit made only after the destruction.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/device.js";
import type { InvariantFinding } from "#src/invariants/types.js";
import { A, B, C1, C2, C3, file, op, P, path, World } from "./invariant-fixtures.js";

const OLD = path("daily/c.md");
const NEW = path("archive/c.md");
const G = file("G");

interface Options {
  /** The bytes the reconcile reads at the new path, when the file there changed with no save. */
  readonly readAs?: ContentHash;
  /** Whether a crash of A takes the result. */
  readonly crash?: boolean;
  /** Who sends the offer the server commits. */
  readonly by?: typeof A | typeof B;
  /** When A's store is destroyed, relative to the commit. */
  readonly destroyed?: "after-commit" | "before-commit";
}

/**
 * A is down. The user saves C2 at OLD and moves it to NEW. A restarts, reads NEW, offers what it
 * read, and the server commits it as G. A's local file holds none of it at the end.
 */
function standIn(options: Options = {}): World {
  const w = new World();
  const { ledger } = w;
  const hash = options.readAs ?? C2;
  ledger.recordDeviceCrash({ device: A });
  ledger.recordUserSave({
    device: A,
    path: OLD,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  ledger.recordUserMove({ device: A, fromPath: OLD, toPath: NEW, leavesSyncedSet: false });
  ledger.judgeUnobserved(A);
  ledger.recordDeviceRestart(A);
  if (options.readAs !== undefined) {
    ledger.recordUserSave({
      device: B,
      path: NEW,
      contentHash: hash,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    ledger.recordVaultRead({ device: B, path: NEW, contentHash: hash });
  }
  const sender = options.readAs !== undefined ? B : (options.by ?? A);
  if (sender === B && options.readAs === undefined) {
    ledger.recordUserSave({
      device: B,
      path: NEW,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    ledger.recordVaultRead({ device: B, path: NEW, contentHash: C2 });
  }
  ledger.recordVaultRead({ device: A, path: NEW, contentHash: C2 });
  ledger.recordContentStaged({ device: A, contentHash: C2 });
  const destroy = (): void => {
    ledger.recordStoreDestroyed({
      device: A,
      localFiles: [{ path: P, contentHash: C1 }],
      storeHashes: [],
      serverDurableHashes: [],
    });
  };
  ledger.recordOperationSent({
    device: sender,
    operationId: op("ON"),
    kind: "reconcile-offer",
    file: null,
    path: NEW,
    base: null,
    contentHash: hash,
  });
  if (options.destroyed === "before-commit") {
    ledger.recordDeviceCrash({ device: A });
    destroy();
  }
  w.commit({ op: "ON", rev: "RN", kind: "create", hash, file: G, path: NEW });
  if (options.crash !== false && options.destroyed !== "before-commit") {
    ledger.recordDeviceCrash({ device: A });
  }
  if (options.destroyed === "after-commit") destroy();
  if (options.crash !== false) ledger.recordDeviceRestart(A);
  w.dev(A).files = [{ path: P, contentHash: C1 }];
  w.state.quiescent = false;
  return w;
}

const of = (found: readonly InvariantFinding[], clause: string): InvariantFinding[] =>
  found.filter((f) => f.clause === clause && f.message.includes(C2));

describe("INV-7: a save realized through the version standing in for it", () => {
  test("the fixture reads a stand-in: another version, replacing the save, with its duty root", () => {
    const w = standIn();
    const { identity } = w.ledger;
    const save = w.saveOf(A, C2);
    const read = w.ledger.log.vaultReads.findLast((r) => r.device === A && r.path === NEW);
    assert.ok(save !== null && read?.version != null);
    assert.notEqual(read.version.version, save.version);
    assert.equal(identity.dutyRoot(read.version.version), identity.dutyRoot(save.version));
    assert.equal(identity.realizedBy(save.version).size, 0);
    assert.ok(identity.realizedBy(read.version.version).size > 0);
  });

  test("committed by A's own offer, the result lost to a crash: not lost (seed 646)", () => {
    const w = standIn();
    assert.deepEqual(of(checkInv7(w.state, w.ledger), "unacknowledged-lost"), []);
  });

  test("the same when A's store is then destroyed (seed 646 at full length)", () => {
    const w = standIn({ destroyed: "after-commit" });
    const found = checkInv7(w.state, w.ledger);
    assert.deepEqual(of(found, "latest-at-destruction"), []);
    assert.deepEqual(of(found, "unacknowledged-lost"), []);
  });
});

describe("INV-7 near misses: a stand-in discharges only its own save, held by the server", () => {
  test("no crash took the result: the device still owes the version", () => {
    const w = standIn({ crash: false });
    // At quiescence nothing is still being recorded, so the version is plainly not held.
    w.state.quiescent = true;
    assert.ok(of(checkInv7(w.state, w.ledger), "unacknowledged-lost").length > 0);
  });

  test("the revision is no longer retained", () => {
    const w = standIn();
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.file !== G);
    assert.ok(of(checkInv7(w.state, w.ledger), "unacknowledged-lost").length > 0);
  });

  test("another device's operation committed the same bytes", () => {
    const w = standIn({ by: B });
    assert.ok(of(checkInv7(w.state, w.ledger), "unacknowledged-lost").length > 0);
  });

  test("a commit of other bytes at the new path realizes nothing of the save", () => {
    const w = standIn({ readAs: C3 });
    assert.ok(of(checkInv7(w.state, w.ledger), "unacknowledged-lost").length > 0);
  });

  test("a store destroyed before the commit lost the latest version as far as it could tell", () => {
    const w = standIn({ destroyed: "before-commit" });
    assert.ok(of(checkInv7(w.state, w.ledger), "latest-at-destruction").length > 0);
  });

  test("a store destroyed with no crash having taken the result", () => {
    const w = standIn({ crash: false, destroyed: "after-commit" });
    assert.ok(of(checkInv7(w.state, w.ledger), "latest-at-destruction").length > 0);
  });
});
