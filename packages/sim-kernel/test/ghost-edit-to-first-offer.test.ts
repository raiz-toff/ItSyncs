/**
 * G3 for FR-068 under owner decision J (seed 578 at 235 actions, device A). A device holds a
 * queued create of a file the user saved at D and has saved again since. A cold-start reconcile
 * offers the local file at D with its newest bytes, and the server commits it as server file G1.
 * The web then moves G1 away, the user saves the file once more, and the frozen queued create goes
 * out at D with the older bytes: Table K row 7 commits a second server file G2 there. The device
 * bound the local file to G1, the file made from what it holds, so it sends the user's later save
 * as G1's edit and fetches G2 as a file of its own. Both hold the same work and nothing is lost.
 * The ledger made the local file G2's at that commit, so the edit of G1 was a conflicting link;
 * now the local file stays G1's and G2 only joins the family.
 *
 * Still a conflicting link: an edit of G1 with a version saved in another local file (seed 938 is
 * that shape: a stale binding receives another file's bytes), the two offers in two reconciles,
 * the older bytes offered first, and another device's edit.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, B, C2, C3, C4, file, h, op, path, rev, World } from "./invariant-fixtures.js";

const G1 = file("G1");
const G2 = file("G2");
const D = path("daily/b.md");
const Q = path("notes/moved.md");
const ELSE = path("archive/b.md");
const C5 = h("c5");

function save(w: World, at: VaultPath, hash: ContentHash, prior: ContentHash | null) {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
}

function offer(w: World, id: string, hash: ContentHash): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "reconcile-offer",
    file: null,
    path: D,
    base: null,
    contentHash: hash,
    fromQueuedOperation: true,
  });
}

interface Options {
  /** The reconcile finishes and another begins between the two offers. */
  readonly twoReconciles?: boolean;
  /** The frozen older bytes are offered first and make G1; the newest bytes make G2. */
  readonly olderFirst?: boolean;
}

/**
 * The user saves C2 and then C3 at D on A; A's queued create holds C2. A reconcile begins and A
 * offers the file twice at D: once with C3 and once with the frozen C2. The first offer commits
 * G1, the web moves G1 to Q, the user saves C4, and the second offer commits G2 at D.
 */
function offeredTwice(options: Options = {}): World {
  const w = new World();
  save(w, D, C2, null);
  w.ledger.recordVaultRead({ device: A, path: D, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: D },
  });
  save(w, D, C3, C2);
  w.ledger.recordVaultRead({ device: A, path: D, contentHash: C3 });
  w.ledger.recordReconcileStarted(A);
  const [first, second] = options.olderFirst ? [C2, C3] : [C3, C2];
  offer(w, "OF1", first);
  w.commit({ op: "OF1", rev: "RG1", kind: "create", hash: first, file: G1, path: D });
  w.commit({ op: "O-mv", rev: "RM", kind: "move", hash: first, file: G1, path: Q, origin: "web" });
  save(w, D, C4, C3);
  if (options.twoReconciles) {
    w.ledger.recordReconcileFinished(A);
    w.ledger.recordReconcileStarted(A);
  }
  offer(w, "OF2", second);
  w.commit({ op: "OF2", rev: "RG2", kind: "create", hash: second, file: G2, path: D });
  w.ledger.recordReconcileFinished(A);
  return w;
}

/** A device reads `at` and durably queues, then sends, the bytes as an edit of G1. */
function editOfFirst(w: World, at: VaultPath, hash: ContentHash, device: DeviceId = A): void {
  w.ledger.recordVaultRead({ device, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device,
    operationId: op("OE"),
    contentHash: hash,
    target: { file: G1 },
  });
  w.ledger.recordOperationSent({
    device,
    operationId: op("OE"),
    kind: "edit",
    file: G1,
    path: null,
    base: rev("RM"),
    contentHash: hash,
  });
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("FR-068, decision J: a later save of the local file a reconcile offered twice goes to the first file", () => {
  test("seed 578: the edit of the first file carries the save made after its offer", () => {
    const w = offeredTwice();
    assert.ok(w.ledger.identity.explanationOf(rev("RG1")) !== null);
    assert.ok(w.ledger.identity.explanationOf(rev("RG2")) !== null);
    assert.deepEqual(clauses(w), []);
    const logical = w.ledger.identity.linkOf(G1);
    assert.ok(logical !== null);
    assert.equal(w.ledger.identity.occupant(A, D)?.logical, logical, "the local file stays G1's");
    assert.notEqual(w.ledger.identity.linkOf(G2), logical);
    assert.ok(w.ledger.identity.familyOf(logical).has(G2), "G2 joins the family");
    editOfFirst(w, D, C4);
    assert.deepEqual(clauses(w), []);
    w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C4, file: G1, path: Q });
    assert.equal(w.ledger.identity.explanationOf(rev("RE")), "device-operation");
    assert.deepEqual(clauses(w), []);
  });

  test("a save made after the second file was committed goes there too", () => {
    const w = offeredTwice();
    save(w, D, C5, C4);
    editOfFirst(w, D, C5);
    assert.deepEqual(clauses(w), []);
  });
});

describe("near misses: an edit of the first file with these bytes is still a conflicting link", () => {
  test("seed 938 shape: the bytes were saved in another local file", () => {
    const w = offeredTwice();
    save(w, ELSE, C5, null);
    editOfFirst(w, ELSE, C5);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("the two offers were sent in two reconciles", () => {
    const w = offeredTwice({ twoReconciles: true });
    editOfFirst(w, D, C4);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("the older bytes were offered first: the local file is the second file's", () => {
    const w = offeredTwice({ olderFirst: true });
    const before = clauses(w);
    editOfFirst(w, D, C4);
    assert.deepEqual(clauses(w), [...before, "G3:conflicting-link"]);
  });

  test("another device sends the edit", () => {
    const w = offeredTwice();
    w.ledger.recordUserSave({
      device: B,
      path: D,
      contentHash: C4,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    editOfFirst(w, D, C4, B);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });
});
