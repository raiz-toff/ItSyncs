/**
 * INV-7 `unacknowledged-lost`, the discharge of 2026-11-22: a version, "sent or not, whose bytes a
 * reconcile binds by matching bytes to a server file whose current revision holds exactly those
 * bytes" (15 full-length `recovery` seeds, among them 6, 166, 196, 256; the clone device D's offer
 * was answered `already-present` naming the conflict copy another device's offer had made).
 *
 * The discharge follows the sentence: the device's own offer of those bytes, answered
 * `already-present` with a current-revision binding, naming a revision that holds exactly those
 * bytes and is still retained with readable bytes. The file the answer named may belong to any
 * family. Every near miss is still reported.
 *
 * Decisions AP and AW (seed 626): the answer a clone's source had before the copy is the clone's too,
 * for the version the clone inherited from the one the source offered.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/device.js";
import { A, B, C2, C3, C4, file, op, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/b.md");
const COPY = path("archive/b-RG.md");
const G = file("G");
const H = file("H");

function lost(w: World, hash: ContentHash, device: DeviceId = A) {
  return checkInv7(w.state, w.ledger).filter(
    (f) =>
      f.clause === "unacknowledged-lost" &&
      f.message.includes(hash) &&
      f.message.startsWith(`device ${device}`),
  );
}

/** Another logical file G holds C2 as its current revision at COPY (a conflict copy's file). */
function serverHoldsC2(w: World): void {
  w.commit({ op: "OG", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
}

/** The user saves `hash` as a new file at Q on `device`, and the device reads it. */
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

function offered(w: World, device: DeviceId, id: string, hash: ContentHash): void {
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "reconcile-offer",
    file: null,
    path: Q,
    base: null,
    contentHash: hash,
  });
}

function answered(
  w: World,
  device: DeviceId,
  id: string,
  revisionName: string,
  extra: { revisionHash?: ContentHash } = {},
): void {
  w.decide(device, id, "reconcile-offer", "already-present", { file: null, path: COPY, hash: C2 });
  w.acknowledge(device, id, "already-present", rev(revisionName), C2, extra);
}

/** A saved C2, offered it, and the server answered with G's current revision. A's file now holds C3. */
function boundOffer(w: World): void {
  serverHoldsC2(w);
  saved(w, A, C2);
  offered(w, A, "OA", C2);
  answered(w, A, "OA", "RG");
  w.dev(A).files = [{ path: Q, contentHash: C3 }];
}

describe("INV-7: bound by the device's own offer to a file of another family", () => {
  test("seed 6 shape: the answer named another file's current revision with the very bytes", () => {
    const w = new World();
    boundOffer(w);
    const ack = w.ledger.log.acknowledgements.find((a) => a.operationId === op("OA"));
    assert.equal(ack?.binding, "current-revision");
    const version = w.ledger.versions(A).find((v) => v.contentHash === C2);
    assert.ok(version);
    assert.ok(!w.ledger.identity.familyOf(version.logical).has(G), "G is not in its own family");
    assert.deepEqual(lost(w, C2), []);
  });

  test("still reported: the revision named does not hold those bytes (the answer claims it does)", () => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "conflict-copy", hash: C3, file: G, path: COPY });
    saved(w, A, C2);
    offered(w, A, "OA", C2);
    answered(w, A, "OA", "RG", { revisionHash: C2 });
    w.dev(A).files = [{ path: Q, contentHash: C3 }];
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the answer names a revision that does not hold those bytes, honestly", () => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "conflict-copy", hash: C3, file: G, path: COPY });
    saved(w, A, C2);
    offered(w, A, "OA", C2);
    answered(w, A, "OA", "RG", { revisionHash: C3 });
    w.dev(A).files = [{ path: Q, contentHash: C3 }];
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the named revision was not the file's current one when the answer came", () => {
    const w = new World();
    serverHoldsC2(w);
    w.commit({ op: "OG2", rev: "RG2", kind: "edit", hash: C4, file: G, path: COPY });
    saved(w, A, C2);
    offered(w, A, "OA", C2);
    answered(w, A, "OA", "RG");
    w.dev(A).files = [{ path: Q, contentHash: C3 }];
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the named revision is no longer retained", () => {
    const w = new World();
    boundOffer(w);
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.file !== G);
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the bytes of the named revision cannot be read", () => {
    const w = new World();
    boundOffer(w);
    w.state.server.blobs = w.state.server.blobs.map((b) =>
      b.contentHash === C2 ? { ...b, readable: false } : b,
    );
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the bytes are on the server only in a file no answer named", () => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "conflict-copy", hash: C3, file: G, path: COPY });
    w.commit({ op: "OH", rev: "RH", kind: "create", hash: C2, file: H, path: path("other.md") });
    saved(w, A, C2);
    offered(w, A, "OA", C2);
    // The answer named G, whose current revision holds other bytes; no answer names H.
    answered(w, A, "OA", "RG", { revisionHash: C3 });
    w.dev(A).files = [{ path: Q, contentHash: C3 }];
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: no answer to this device's offer exists, another file holds the bytes", () => {
    const w = new World();
    serverHoldsC2(w);
    saved(w, A, C2);
    offered(w, A, "OA", C2);
    w.dev(A).files = [{ path: Q, contentHash: C3 }];
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: the offer was made by another device", () => {
    const w = new World();
    serverHoldsC2(w);
    saved(w, A, C2);
    saved(w, B, C2);
    offered(w, B, "OB", C2);
    answered(w, B, "OB", "RG");
    w.dev(A).files = [{ path: Q, contentHash: C3 }];
    assert.ok(lost(w, C2, A).length > 0);
  });

  test("still reported: a different save of the user after the answer then vanishes", () => {
    const w = new World();
    boundOffer(w);
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C4,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C4 });
    assert.ok(lost(w, C4).length > 0);
    assert.deepEqual(lost(w, C2), []);
  });

  test("still reported: the same bytes saved again after the answer, as a new file, then vanish", () => {
    const w = new World();
    boundOffer(w);
    const second = path("archive/c.md");
    w.ledger.recordUserSave({
      device: A,
      path: second,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: second, contentHash: C2 });
    assert.equal(lost(w, C2).length, 1);
  });
});

const CLONE = "D" as DeviceId;

/** A saved and offered C2 and is cloned as D, whose vault holds C2 at Q too; D's file now holds C3. */
function cloned(shape: {
  readonly answer?: "before" | "after" | "none";
  readonly clone?: boolean;
  readonly seeded?: ContentHash;
}): World {
  const { answer = "before", clone = true, seeded = C2 } = shape;
  const w = new World();
  serverHoldsC2(w);
  saved(w, A, C2);
  offered(w, A, "OA", C2);
  if (answer === "before") answered(w, A, "OA", "RG");
  w.state.devices.push({
    device: CLONE,
    files: [],
    bindings: [],
    items: [],
    queue: [],
    staged: [],
    removals: [],
  });
  w.ledger.recordClonedStore(CLONE, []);
  if (clone) w.ledger.recordClonedQueue(A, CLONE, []);
  else w.ledger.recordClonedQueue(B, CLONE, []);
  w.ledger.recordSeedFile({ device: CLONE, path: Q, contentHash: seeded });
  if (answer === "after") answered(w, A, "OA", "RG");
  w.dev(CLONE).files = [{ path: Q, contentHash: C4 }];
  w.dev(A).files = [{ path: Q, contentHash: C2 }];
  return w;
}

describe("INV-7: bound by the offer of the device it was cloned from", () => {
  test("seed 626: the source had the answer before the copy", () => {
    assert.deepEqual(lost(cloned({}), C2, CLONE), []);
  });

  for (const [name, shape] of [
    ["the answer came after the copy", { answer: "after" }],
    ["no answer came", { answer: "none" }],
    ["it is the clone of another device", { clone: false }],
  ] as const) {
    test(`still reported: ${name}`, () => {
      assert.equal(lost(cloned(shape), C2, CLONE).length, 1);
    });
  }

  test("still reported: the clone's file holds other bytes than the offered ones", () => {
    assert.equal(lost(cloned({ seeded: C3 }), C3, CLONE).length, 1);
  });
});
