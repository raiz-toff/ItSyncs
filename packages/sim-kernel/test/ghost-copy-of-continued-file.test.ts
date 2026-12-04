/**
 * FR-030 and owner decision G through a continued file (seed 738 at full length, device A).
 * A local file of logical file L stood through an exclusion and, once the folder is included
 * again, is queued as a create (decision I). The user saves it twice more; the device queues both
 * saves behind the create. The create commits as a new server file G, which the ledger makes the
 * local file's own from then on, and the first queued save goes to G as its edit. The user then
 * deletes the local file; the device queues the delete behind the second save. That save is
 * answered with a conflict copy H of G, so the save after it and the delete follow H, as behind
 * any conflict copy. The ledger keeps the queued saves under L and the delete under G's logical
 * file, and traces both to H through G.
 *
 * Still reported: an edit of H with a version saved before the one G started from, another
 * device's save, a delete of H when the user deleted another local file, a delete the device
 * never took in, and a second delete from one ask.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId } from "@obsidockd/protocol";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, B, C1, C2, C3, C4, F, file, h, op, P, path, rev, World } from "./invariant-fixtures.js";

const X = path("archive/a.md");
const Y = path("notes/b.md");
const COPY = path("archive/a-RH.md");
const OTHER = path("notes/other.md");
const G = file("G");
const H = file("H");
const C5 = h("c5");
const C6 = h("c6");

const clauses = (w: World) => w.ledger.identity.findings.map((finding) => finding.clause);

function saveAt(w: World, hash: ContentHash, prior: ContentHash, device: DeviceId = A) {
  return w.ledger.recordUserSave({
    device,
    path: X,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
}

/** The device reads the local file at X and queues the bytes behind its queued create. */
function queueBehindCreate(w: World, hash: ContentHash, id: string): void {
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: hash,
    target: { queued: op("OC") },
  });
}

interface Options {
  /** When the user deletes the local file at X on A. */
  readonly ask?: "behind" | "none";
  /** A crashed before it queued the user's delete. */
  readonly unobserved?: boolean;
}

/**
 * F's local copy is taken to X under A's rule, the server file moves on, the rule ends, and A
 * queues the local file as a create with C1. The user saves C3 and C4, both queued behind it. The
 * create commits as G; C3 is answered with a conflict copy H of G, acknowledged.
 */
function copiedBehindContinuation(options: Options = {}): World {
  const w = new World();
  const ask = options.ask ?? "behind";
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: X });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: X });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C1 });
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C2, path: X });
  w.commit({ op: "OW", rev: "RW", kind: "move", hash: C2, path: Y });
  w.ledger.endCause(rule);
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C1 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C1,
    target: { path: X },
  });
  saveAt(w, C3, C1);
  queueBehindCreate(w, C3, "OS1");
  saveAt(w, C4, C3);
  queueBehindCreate(w, C4, "OS2");
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: X,
    base: null,
    contentHash: C1,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: C1, file: G, path: X });
  w.decide(A, "OC", "create", "committed", { file: G, path: X, hash: C1, revisions: [rev("RG")] });
  w.acknowledge(A, "OC", "committed", rev("RG"), C1);
  if (ask === "behind") {
    w.ledger.recordUserDelete({ device: A, path: X, localHash: C4 });
    if (options.unobserved) {
      w.ledger.recordDeviceCrash({ device: A });
      w.ledger.judgeUnobserved(A);
    } else {
      w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
    }
  }
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OS1"),
    kind: "conflict-copy",
    file: G,
    path: null,
    base: rev("RG"),
    contentHash: C3,
  });
  w.commit({ op: "OS1", rev: "RH", kind: "conflict-copy", hash: C3, file: H, path: COPY });
  w.decide(A, "OS1", "conflict-copy", "conflict-copy", {
    base: rev("RG"),
    hash: C3,
    file: G,
    path: X,
    revisions: [rev("RH")],
  });
  w.acknowledge(A, "OS1", "conflict-copy", rev("RH"), C3);
  return w;
}

function editOfCopy(w: World, hash: ContentHash, id = "OS2", device: DeviceId = A): void {
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "edit",
    file: H,
    path: null,
    base: rev("RH"),
    contentHash: hash,
  });
}

function deleteOfCopy(w: World, id = "OD", revision = "RD"): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: H,
    path: COPY,
    base: rev("RH"),
    contentHash: null,
  });
  w.commit({
    op: id,
    rev: revision,
    kind: "delete",
    hash: C3,
    file: H,
    path: COPY,
    state: "deleted",
  });
  w.decide(A, id, "delete", "committed", {
    base: rev("RH"),
    file: H,
    path: COPY,
    revisions: [rev(revision)],
  });
}

describe("FR-030 through a continued file: what was queued behind the copied save follows the copy", () => {
  test("seed 738: the save queued after the copied one goes to the copy", () => {
    const w = copiedBehindContinuation({ ask: "none" });
    assert.deepEqual(clauses(w), []);
    editOfCopy(w, C4);
    assert.deepEqual(clauses(w), []);
  });

  test("seed 738: the user's delete of that local file, queued behind the copied save, deletes the copy", () => {
    const w = copiedBehindContinuation();
    editOfCopy(w, C4);
    deleteOfCopy(w);
    assert.deepEqual(clauses(w), []);
    assert.deepEqual(checkInv3(w.state, w.ledger), []);
  });

  test("one delete of the user's explains one delete of the copy", () => {
    const w = copiedBehindContinuation();
    deleteOfCopy(w);
    assert.deepEqual(clauses(w), []);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OD2"),
      kind: "delete",
      file: H,
      path: COPY,
      base: rev("RD"),
      contentHash: null,
    });
    assert.deepEqual(clauses(w), ["G4:unrequested-delete"]);
  });
});

describe("near misses: still reported", () => {
  test("an edit of the copy with the version the new file started from", () => {
    const w = copiedBehindContinuation({ ask: "none" });
    editOfCopy(w, C1, "OX");
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("an edit of the copy with a version saved in another local file", () => {
    const w = copiedBehindContinuation({ ask: "none" });
    w.ledger.recordUserSave({
      device: A,
      path: OTHER,
      contentHash: C5,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: OTHER, contentHash: C5 });
    editOfCopy(w, C5, "OX");
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("another device's save sent to the copy", () => {
    const w = copiedBehindContinuation({ ask: "none" });
    w.ledger.recordUserSave({
      device: B,
      path: P,
      contentHash: C6,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: B, path: P, contentHash: C6 });
    editOfCopy(w, C6, "OX", B);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("a delete of the copy the user never asked for", () => {
    const w = copiedBehindContinuation({ ask: "none" });
    deleteOfCopy(w);
    assert.deepEqual(clauses(w), ["G4:unrequested-delete"]);
  });

  test("decision F: a delete the device never took in asks for nothing", () => {
    const w = copiedBehindContinuation({ unobserved: true });
    deleteOfCopy(w);
    assert.deepEqual(clauses(w), ["G4:unrequested-delete"]);
  });

  test("the user deleted another local file", () => {
    const w = copiedBehindContinuation({ ask: "none" });
    w.ledger.recordUserSave({
      device: A,
      path: OTHER,
      contentHash: C5,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordUserDelete({ device: A, path: OTHER, localHash: C5 });
    deleteOfCopy(w);
    assert.deepEqual(clauses(w), ["G4:unrequested-delete"]);
  });
});
