/**
 * INV-7's store-destruction exemption for a version the server never committed (2026-11-22).
 *
 * Seed 626: bytes the server holds only from an upload that no revision uses do not count as a
 * server copy (decision E's rule, `committedBefore`), so a superseded version whose upload finished
 * but never committed is exempt when its store is destroyed.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import type { UserSave } from "#src/ghost/ledger.js";
import { checkInv7 } from "#src/invariants/device.js";
import { versionLossExempt } from "#src/invariants/shared.js";
import { A, C1, C2, C3, file, op, P, path, R1, World } from "./invariant-fixtures.js";

/** A saves C2 over C1, reads, stages, records and sends it as an edit of F. No decision follows. */
function sent(w: World): UserSave {
  const version = w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordContentStaged({ device: A, contentHash: C2 });
  w.recordEdit(A, C2, "O2");
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O2"),
    kind: "edit",
    file: file("F"),
    path: P,
    base: R1,
    contentHash: C2,
  });
  return version;
}

function saveOver(w: World, hash: ContentHash, from: ContentHash | null): UserSave {
  return w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: C2,
  });
}

/** A crashes and its store is destroyed after its upload of C2 finished. */
function destroyedAfterUpload(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.recordStoreDestroyed({
    device: A,
    localFiles: [{ path: P, contentHash: C3 }],
    storeHashes: [C2],
    serverDurableHashes: [C1, C2],
  });
  w.dev(A).files = [{ path: P, contentHash: C3 }];
}

function lost(w: World, hash: ContentHash) {
  return checkInv7(w.state, w.ledger).filter(
    (f) => f.clause === "unacknowledged-lost" && f.message.includes(hash),
  );
}

describe("INV-7 store destruction: uploaded bytes no revision used are no server copy", () => {
  test("seed 626 shape: superseded by a derived save, uploaded, never committed, store destroyed", () => {
    const w = new World();
    const version = sent(w);
    saveOver(w, C3, C2);
    destroyedAfterUpload(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    assert.deepEqual(lost(w, C2), []);
  });

  test("exempt: the same bytes committed only on another file's revision before the loss (seed 896)", () => {
    const w = new World();
    const version = sent(w);
    w.commit({
      op: "O9",
      rev: "R9",
      kind: "create",
      hash: C2,
      file: file("G"),
      path: path("x.md"),
    });
    saveOver(w, C3, C2);
    destroyedAfterUpload(w);
    // Another logical file's revision is no copy of this version (INV-2: bytes only an unrelated
    // file holds do not count), so the destroyed store held its only copy.
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    assert.deepEqual(lost(w, C2), []);
  });

  test("still reported: not superseded before the loss", () => {
    const w = new World();
    const version = sent(w);
    destroyedAfterUpload(w);
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
    assert.ok(lost(w, C2).length > 0);
  });
});

/**
 * Seed 776: A records a create of C2, the user replaces the file with unrelated bytes C3, and A
 * crashes and loses its store before C3 is recorded. FR-042: a lost store loses every version the
 * server had not committed, so for such a version any later save of different bytes to the same
 * file on the same device before the loss supersedes it, derived or not (2026-11-22).
 */
describe("INV-7 store destruction: a version the server never committed, saved over before the loss", () => {
  /** Not derived from C2: the user put unrelated bytes in the file. */
  function savedOverUnrelated(w: World, server: ContentHash[]): UserSave {
    const version = sent(w);
    saveOver(w, C3, null);
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [{ path: P, contentHash: C3 }],
      storeHashes: [C2],
      serverDurableHashes: server,
    });
    w.ledger.recordDeviceRestart(A);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    return version;
  }

  test("seed 776 shape: replaced by unrelated bytes, never committed, store destroyed", () => {
    const w = new World();
    const version = savedOverUnrelated(w, [C1]);
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    assert.deepEqual(lost(w, C2), []);
  });

  test("still reported: the server committed those bytes before the loss", () => {
    const w = new World();
    const version = sent(w);
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    saveOver(w, C3, null);
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [{ path: P, contentHash: C3 }],
      storeHashes: [C2],
      serverDurableHashes: [C1, C2],
    });
    w.ledger.recordDeviceRestart(A);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
    // Decision AE (2026-11-23) changed this test, which expected a finding here: the result was
    // lost to the crash and the server holds the version on its own file (INV-7 rule 3 as
    // extended). It is still reported once the server no longer retains that revision.
    assert.deepEqual(lost(w, C2), []);
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the same bytes saved again are no replacement", () => {
    const w = new World();
    const version = sent(w);
    saveOver(w, C2, null);
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [{ path: P, contentHash: C1 }],
      storeHashes: [C2],
      serverDurableHashes: [C1],
    });
    w.ledger.recordDeviceRestart(A);
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
  });

  test("still reported (SP-338): an unrelated save on another device supersedes nothing", () => {
    const w = new World();
    const version = sent(w);
    w.ledger.recordUserSave({
      device: "B",
      path: P,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: C1,
    });
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [{ path: P, contentHash: C1 }],
      storeHashes: [C2],
      serverDurableHashes: [C1],
    });
    w.ledger.recordDeviceRestart(A);
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
    assert.ok(lost(w, C2).length > 0);
  });
});
