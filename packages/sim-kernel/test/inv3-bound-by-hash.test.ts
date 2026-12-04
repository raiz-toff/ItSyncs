/**
 * INV-3 and a local file a cold-start reconcile bound by its bytes to another server file at the
 * same path (FR-067, SP-128; seed 986, device D). A holds F's bytes at P. F is deleted on the server
 * and the same bytes are created there again as G. A's reconcile hashes its file, finds the
 * manifest's bytes and binds it to G. G's delete then reaches A, which removes the file: the
 * removal is G's delete, though the ledger keeps the local file under F's logical file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FileId, Seq, VaultPath } from "@obsidockd/protocol";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, C1, C2, F, file, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");

interface Options {
  readonly deleteDelivered?: boolean;
  readonly reconcile?: boolean;
  /** What A's hash check at P in the reconcile found; null for no check. */
  readonly check?: typeof C1 | null;
  readonly checkAfterReconcile?: boolean;
  /** Where G lay. */
  readonly createdAt?: VaultPath;
  /** G's bytes. */
  readonly bytes?: typeof C1;
  /** G was deleted before the reconcile began. */
  readonly deletedBefore?: boolean;
  readonly userSaved?: boolean;
  readonly userMovedIn?: boolean;
  readonly wrote?: boolean;
}

function removals(options: Options = {}): number {
  const { reconcile = true, check = C1, createdAt = P, bytes = C1 } = options;
  const w = new World();
  const deliver = (revision: string, of: FileId, at: VaultPath): void => {
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: w.state.server.currentEpoch,
      seq: w.state.server.journal.at(-1)?.seq as Seq,
      kind: "delete",
      file: of,
      revision: rev(revision),
      path: at,
    });
  };
  const deleteG = () =>
    w.commit({
      op: "OD",
      rev: "RG2",
      kind: "delete",
      hash: bytes,
      file: G,
      path: createdAt,
      state: "deleted",
    });
  w.commit({ op: "OF", rev: "RF2", kind: "delete", hash: C1, file: F, path: P, state: "deleted" });
  w.commit({ op: "OG", rev: "RG1", kind: "create", hash: bytes, file: G, path: createdAt });
  if (options.deletedBefore) deleteG();
  const hashCheck = () => {
    if (check !== null) w.ledger.recordVaultHash({ device: A, path: P, contentHash: check });
  };
  if (reconcile) w.ledger.recordReconcileStarted(A);
  if (!options.checkAfterReconcile) hashCheck();
  if (reconcile) w.ledger.recordReconcileFinished(A);
  if (options.checkAfterReconcile) hashCheck();
  if (options.userSaved) {
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C1,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
  }
  if (options.userMovedIn) {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  }
  if (options.wrote) w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  if (!options.deletedBefore) deleteG();
  if (options.deleteDelivered ?? true) deliver("RG2", G, createdAt);
  w.removal(A, P, C1);
  return checkInv3(w.state, w.ledger).filter((f) => f.clause === "local-removal").length;
}

describe("INV-3: a local file a reconcile bound by hash to the server file at its path", () => {
  test("seed 986: that file's delivered delete explains the removal", () => {
    assert.equal(removals(), 0);
  });

  const nearMisses: [string, Options][] = [
    ["no delete of the file was delivered", { deleteDelivered: false }],
    ["no reconcile", { reconcile: false }],
    ["the device did not hash the file in the reconcile", { check: null }],
    ["the hash check found other bytes", { check: C2 }],
    ["the hash check came after the reconcile", { checkAfterReconcile: true }],
    ["the server file lay at another path", { createdAt: Q }],
    ["the server file held other bytes", { bytes: C2 }],
    ["the server file was deleted before the reconcile began", { deletedBefore: true }],
    ["the user saved the file since", { userSaved: true }],
    ["the user moved a file onto the path since", { userMovedIn: true }],
    ["the device wrote the path since", { wrote: true }],
  ];
  for (const [name, options] of nearMisses) {
    test(`still reported: ${name}`, () => {
      assert.equal(removals(options), 1);
    });
  }
});
