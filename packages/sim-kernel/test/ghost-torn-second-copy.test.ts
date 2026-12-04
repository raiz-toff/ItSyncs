/**
 * FR-125 handled "the same way again" (data-model 3.6; seed 768 at 33 actions, device C; seeds 92,
 * 393, 414). B pulls file G for path Q and starts its write, then crashes. While B is down the
 * user saves a new file at Q. On restart the write finds content that is neither the old nor the
 * new and preserves it as a conflict copy of G: copy file K, linked to the user's file. Before
 * the write finishes the user saves that same local file again. The resumed write expects the
 * bytes K holds, finds other bytes, must not record them as an edit or create, and preserves them
 * as a second conflict copy of G. The user's file already has server file K, so the second copy
 * joins its family as a copy of it.
 *
 * Still reported: the second copy before the first is acknowledged, a second copy naming another
 * file than the first copy named, a save in the delivered copy's own local file, a save on
 * another device, a save after the user deleted the file and started another at Q, and a file
 * with an ordinary server file of its own sent as a conflict copy of an unrelated file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, B, C2, C3, C4, F, file, h, op, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const K = file("K");
const K2 = file("K2");
const Q = path("notes/new.md");
const COPY = path("notes/new-RK.md");
const COPY2 = path("notes/new-RK2.md");
const RG = rev("RG");
const C5 = h("c5");

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => `${finding.invariant} ${finding.clause}`);
}

function save(w: World, device: DeviceId, at: VaultPath, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function sendCopy(w: World, id: string, of: typeof G, hash: ContentHash, readAt = Q): void {
  w.ledger.recordVaultRead({ device: B, path: readAt, contentHash: hash });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op(id),
    kind: "conflict-copy",
    file: of,
    path: null,
    base: of === G ? RG : R1,
    contentHash: hash,
  });
}

/** The user's save C3 over B's started write of G at Q ends as conflict copy K of G. */
function firstCopy(w: World, acknowledged = true): void {
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  w.ledger.recordDelivery({ device: B, file: G, revision: RG, path: Q });
  w.ledger.recordDeviceCrash({ device: B });
  save(w, B, Q, C3);
  w.ledger.recordDeviceRestart(B);
  sendCopy(w, "OC", G, C3);
  w.commit({ op: "OC", rev: "RK", kind: "conflict-copy", hash: C3, file: K, path: COPY });
  w.decide(B, "OC", "conflict-copy", "conflict-copy", {
    base: RG,
    hash: C3,
    revisions: [rev("RK")],
    file: G,
    path: null,
  });
  if (acknowledged) w.acknowledge(B, "OC", "conflict-copy", rev("RK"), C3);
}

test("FR-125: a second copy of the same file carries the user's next save of the same local file", () => {
  const w = new World();
  firstCopy(w);
  save(w, B, Q, C4);
  const saved = w.ledger.identity.occupant(B, Q);
  assert.ok(saved);
  assert.equal(w.ledger.identity.linkOf(K), saved.logical, "the first copy is the user's file");
  sendCopy(w, "OC2", G, C4);
  assert.deepEqual(clauses(w), []);
  w.commit({ op: "OC2", rev: "RK2", kind: "conflict-copy", hash: C4, file: K2, path: COPY2 });
  assert.deepEqual(clauses(w), []);
  const identity = w.ledger.identity;
  assert.equal(identity.fileOf(saved.logical), K, "the user's file keeps its first server file");
  assert.ok(identity.familyOf(saved.logical).has(K2), "the second copy joins its family");
  assert.ok(identity.isConflictCopyFile(K2));
  assert.notEqual(identity.linkOf(K2), identity.linkOf(G));
  assert.deepEqual([...identity.realizedBy(saved.version)], [rev("RK2")]);
});

test("FR-125: a third copy carries the save after that, also one made while B was down again", () => {
  const w = new World();
  firstCopy(w);
  save(w, B, Q, C4);
  sendCopy(w, "OC2", G, C4);
  w.commit({ op: "OC2", rev: "RK2", kind: "conflict-copy", hash: C4, file: K2, path: COPY2 });
  w.acknowledge(B, "OC2", "conflict-copy", rev("RK2"), C4);
  w.ledger.recordDeviceCrash({ device: B });
  save(w, B, Q, C5);
  w.ledger.recordDeviceRestart(B);
  sendCopy(w, "OC3", G, C5);
  assert.deepEqual(clauses(w), []);
});

test("still reported: the second copy sent before the first was acknowledged", () => {
  const w = new World();
  firstCopy(w, false);
  save(w, B, Q, C4);
  sendCopy(w, "OC2", G, C4);
  assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
});

test("still reported: the next save sent as a conflict copy of another file than the first copy named", () => {
  const w = new World();
  firstCopy(w);
  save(w, B, Q, C4);
  sendCopy(w, "OC2", F, C4);
  assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
});

test("still reported: a save the user made in the delivered copy's own local file", () => {
  const w = new World();
  firstCopy(w);
  w.ledger.recordDelivery({ device: B, file: K, revision: rev("RK"), path: COPY });
  w.ledger.recordLocalWrite({ device: B, path: COPY, contentHash: C3 });
  save(w, B, COPY, C4);
  sendCopy(w, "OC2", G, C4, COPY);
  assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
});

test("still reported: a save of the copied file made on another device", () => {
  const w = new World();
  firstCopy(w);
  w.ledger.recordDelivery({ device: A, file: K, revision: rev("RK"), path: COPY });
  w.ledger.recordLocalWrite({ device: A, path: COPY, contentHash: C3 });
  save(w, A, COPY, C4);
  w.ledger.recordVaultRead({ device: A, path: COPY, contentHash: C4 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC2"),
    kind: "conflict-copy",
    file: G,
    path: null,
    base: RG,
    contentHash: C4,
  });
  assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
});

test("still reported: a file the user started at Q after deleting the copied one, while B was up", () => {
  const w = new World();
  firstCopy(w);
  w.ledger.recordUserDelete({ device: B, path: Q, localHash: C3 });
  save(w, B, Q, C4);
  sendCopy(w, "OC2", G, C4);
  assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
});

test("still reported: a file with an ordinary server file of its own sent as a copy of another file", () => {
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  w.ledger.recordDelivery({ device: B, file: G, revision: RG, path: Q });
  w.ledger.recordDeviceCrash({ device: B });
  save(w, B, Q, C3);
  w.ledger.recordDeviceRestart(B);
  w.ledger.recordVaultRead({ device: B, path: Q, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("OY"),
    kind: "create",
    file: null,
    path: Q,
    base: null,
    contentHash: C3,
  });
  w.commit({ op: "OY", rev: "RY", kind: "create", hash: C3, file: K, path: Q });
  w.acknowledge(B, "OY", "committed", rev("RY"), C3);
  assert.deepEqual(clauses(w), []);
  save(w, B, Q, C4);
  sendCopy(w, "OC2", G, C4);
  assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
});
