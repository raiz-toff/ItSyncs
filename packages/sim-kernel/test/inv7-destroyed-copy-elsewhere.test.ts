/**
 * INV-7 exemption 1, seed 896 (recovery, 20 actions, device C). The user saved a new file at X on
 * A; A read and staged it. Another device saved the same bytes as a separate logical file, which the
 * server committed as file G at another path. The user then saved over the version on A, derived
 * from it, and A's store was destroyed. The server holds those bytes only as a revision of G, which
 * is no copy of A's file (reading 1 discharges only a copy on the version's own family), so the
 * destroyed store held the only copy of A's version and the user had moved on: exemption 1.
 *
 * Still reported: the version not superseded before the loss, and a store that did not hold it.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import type { UserSave } from "#src/ghost/ledger.js";
import { versionLossExempt } from "#src/invariants/shared.js";
import { A, C2, C3, file, op, path, World } from "./invariant-fixtures.js";

const X = path("inbox.md");
const Q = path("daily/q.md");
const G = file("G");

function lostVersion(
  w: World,
  options: { superseded?: boolean; storeHashes?: readonly ContentHash[] } = {},
): UserSave {
  const { superseded = true, storeHashes = [C2] } = options;
  const version = w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C2 });
  w.ledger.recordContentStaged({ device: A, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: X },
  });
  // The same bytes, committed as another logical file at another path.
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  if (superseded) {
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
  }
  w.ledger.recordStoreDestroyed({
    device: A,
    localFiles: [{ path: X, contentHash: superseded ? C3 : C2 }],
    storeHashes: [...storeHashes],
    serverDurableHashes: [C2],
  });
  return version;
}

describe("INV-7 exemption 1: the server's copy belongs to another logical file (seed 896)", () => {
  test("exempt: superseded by a derived save, and the destroyed store held the only copy of it", () => {
    const w = new World();
    const version = lostVersion(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
  });

  test("still reported: the version not superseded before the store loss", () => {
    const w = new World();
    const version = lostVersion(w, { superseded: false });
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
  });

  test("still reported: the destroyed store did not hold the version's bytes", () => {
    const w = new World();
    const version = lostVersion(w, { storeHashes: [] });
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
  });
});
