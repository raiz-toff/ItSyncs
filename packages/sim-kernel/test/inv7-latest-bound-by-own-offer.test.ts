/**
 * INV-7 `latest-at-quiescence`, decision AO (2026-11-25): the latest version of a file is reachable
 * when the device's own reconcile offer of exactly its bytes was answered `already-present` with a
 * current-revision binding, and the revision the answer named still holds those bytes, retained
 * and readable, on whichever server file it belongs to (seeds 6, 166, 196, 286, 366, 426, 526, 666,
 * 796, 926, 996, 986). It reuses the conditions of the discharge in `boundByOwnOffer`.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/device.js";
import { A, B, C2, C3, C4, file, op, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/b.md");
const COPY = path("archive/b-RG.md");
const G = file("G");

function latest(w: World, hash: ContentHash, device: DeviceId = A) {
  return checkInv7(w.state, w.ledger).filter(
    (f) =>
      f.clause === "latest-at-quiescence" &&
      f.message.includes(hash) &&
      f.message.startsWith(`device ${device}`),
  );
}

function saved(w: World, device: DeviceId, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device,
    path: Q,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device, path: Q, contentHash: hash });
}

function offered(w: World, device: DeviceId, id: string): void {
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "reconcile-offer",
    file: null,
    path: Q,
    base: null,
    contentHash: C2,
  });
}

function answered(w: World, device: DeviceId, id: string): void {
  w.decide(device, id, "reconcile-offer", "already-present", { file: null, path: COPY, hash: C2 });
  w.acknowledge(device, id, "already-present", rev("RG"), C2);
}

/** A saved C2 as a new file, offered it, and the answer named G's current revision holding C2. */
function bound(w: World): void {
  w.commit({ op: "OG", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  saved(w, A, C2);
  offered(w, A, "OA");
  answered(w, A, "OA");
  w.dev(A).files = [{ path: Q, contentHash: C3 }];
}

describe("INV-7 latest-at-quiescence: bound by the device's own offer", () => {
  test("seed 6 shape: the latest version is live on the file the answer named", () => {
    const w = new World();
    bound(w);
    assert.deepEqual(latest(w, C2), []);
  });

  test("still reported: the named revision is no longer retained", () => {
    const w = new World();
    bound(w);
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.file !== G);
    assert.ok(latest(w, C2).length > 0);
  });

  test("still reported: the bytes cannot be read", () => {
    const w = new World();
    bound(w);
    w.state.server.blobs = w.state.server.blobs.map((b) =>
      b.contentHash === C2 ? { ...b, readable: false } : b,
    );
    assert.ok(latest(w, C2).length > 0);
  });

  test("still reported: the answer was to another device's offer", () => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
    saved(w, A, C2);
    saved(w, B, C2);
    offered(w, B, "OB");
    answered(w, B, "OB");
    w.dev(A).files = [{ path: Q, contentHash: C3 }];
    assert.ok(latest(w, C2, A).length > 0);
  });

  test("still reported: no answer at all", () => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
    saved(w, A, C2);
    offered(w, A, "OA");
    w.dev(A).files = [{ path: Q, contentHash: C3 }];
    assert.ok(latest(w, C2).length > 0);
  });

  test("still reported: a later save is the latest and the ordinary rule judges it", () => {
    const w = new World();
    bound(w);
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C4,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C4 });
    w.dev(A).files = [{ path: Q, contentHash: C3 }];
    assert.ok(latest(w, C4).length > 0, "the later save is not on the server");
    assert.deepEqual(latest(w, C2), [], "the earlier version is no longer the latest");
  });
});
