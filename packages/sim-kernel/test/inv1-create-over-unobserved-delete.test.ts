/**
 * INV-1 and a missing item whose path the user saved at before the item was durable (seed 1302,
 * device C; FR-119, decisions F and AA). The user deletes F's file while the device is down. The
 * restarted device lists the vault and finds it gone; the user saves a new file there before the
 * missing item is durable, so the ledger continues F while the device records its own create. The
 * create ends as a conflict copy and the device moves the file to the copy's path. F's missing item
 * is still the user's delete's.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");

interface Options {
  /** The user's delete, made while A is down. */
  readonly deleted?: boolean;
  /** A sends the new file as an edit of F, not as a create. */
  readonly asEdit?: boolean;
  /** A's create was queued for another path. */
  readonly elsewhere?: boolean;
  /** A moves the file to the copy's path. */
  readonly movedToCopy?: boolean;
  /** The user asks to download F again. */
  readonly downloadAgain?: boolean;
}

function explained(options: Options = {}): boolean {
  const w = new World();
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  const deleted = options.deleted ?? true;
  if (deleted) w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: deleted ? null : C1,
    priorLocalHash: deleted ? null : C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  const asEdit = options.asEdit ?? false;
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: asEdit ? { file: F } : { path: options.elsewhere ? Q : P },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: asEdit ? "edit" : "create",
    file: asEdit ? F : null,
    path: P,
    base: asEdit ? R1 : null,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.acknowledge(A, "OC", "conflict-copy", rev("RG1"), C2);
  if (options.movedToCopy ?? true) {
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  }
  if (options.downloadAgain) w.ledger.recordDownloadAgainChoice({ device: A, file: F });
  return w.ledger.unobservedRemovalExplains(A, F, P);
}

describe("INV-1: a missing item of a file deleted while the device was down, and a create at its path", () => {
  test("seed 1302: the user's delete explains the item once the new file stands at the copy's path", () => {
    assert.equal(explained(), true);
  });

  test("still reported: the user deleted nothing", () => {
    assert.equal(explained({ deleted: false }), false);
  });

  test("still reported: the device took the new file as an edit of the file it binds there", () => {
    assert.equal(explained({ asEdit: true }), false);
  });

  test("still reported: the device's create was for another path", () => {
    assert.equal(explained({ elsewhere: true }), false);
  });

  test("still reported: the user's new file still stands at the path", () => {
    assert.equal(explained({ movedToCopy: false }), false);
  });

  test("still reported: the user asked to download the file again", () => {
    assert.equal(explained({ downloadAgain: true }), false);
  });
});
