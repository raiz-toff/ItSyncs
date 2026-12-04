/**
 * Decision AS (2026-11-25; seed 708, high-sequence, device C): a delete after the offer follows
 * the file. A device in a cold-start reconcile offers the user's local file, the server commits the
 * offer as a brand-new server file G (Table K row 7, decision P), and the user deletes that local
 * file after the device sent the offer and before the server commits it. The device recorded the
 * delete against the offered file, binds G, and sends the delete as G's. Under decision AS that is
 * a delete of G the user asked for, as a move made then is G's move (decision AL,
 * ghost-new-file-follows-user). The ledger (G4), the INV-3 delete trace and INV-11 all trace it to
 * the user's delete.
 *
 * Still reported: a delete of G when the user deleted the file before the offer was sent (decision
 * P: the offer wins and the file is kept), when the user deleted a different local file at that
 * path, when the device never took the delete in, when the user moved the file on first and
 * deleted it elsewhere, when the user never deleted anything, and a second delete for one ask.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, RevisionId, VaultPath } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, C1, C2, C3, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");
const ELSEWHERE = path("daily/b.md");
const RG = rev("RG");

type Step = "offer" | "delete" | "commit";

interface Shape {
  /** The order of: the device sends the offer, the user deletes the file, the server commits. */
  readonly order: readonly Step[];
  /** The user saved once more after the offer was sent, before deleting. */
  readonly savedAgain?: boolean;
  /** What the user deletes: the offered file at P unless said otherwise. */
  readonly deletes?: "offered" | "another-at-path" | "moved-on" | "nothing";
  /** The device crashed before it queued the delete, so it never took it in (decision F). */
  readonly unobserved?: boolean;
}

function saveAndRead(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
}

function userDeletes(w: World, shape: Shape): void {
  const what = shape.deletes ?? "offered";
  if (what === "nothing") return;
  if (what === "moved-on") {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: ELSEWHERE, leavesSyncedSet: false });
    w.ledger.recordUserDelete({ device: A, path: ELSEWHERE, localHash: C2 });
    return;
  }
  if (what === "another-at-path") {
    // The offered file is moved away and a new file is saved at P; that one is deleted.
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: ELSEWHERE, leavesSyncedSet: false });
    saveAndRead(w, P, C3, null);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    return;
  }
  if (shape.savedAgain === true) saveAndRead(w, P, C3, C2);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: shape.savedAgain ? C3 : C2 });
  if (shape.unobserved === true) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
}

/** A's delete of G, queued, sent and committed. */
function deleteOfG(w: World, id = "OD", revision = "RG2", base: RevisionId = RG): void {
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: G,
    path: P,
    base,
    contentHash: null,
  });
  w.commit({ op: id, rev: revision, kind: "delete", hash: C2, file: G, path: P, state: "deleted" });
  w.decide(A, id, "delete", "committed", { base, file: G, path: P, revisions: [rev(revision)] });
}

/**
 * A saved C2 over F at P and queued it; the web moved the server's F away, so nothing is live at
 * P. A's reconcile offers the queued content at P, the server commits it as new file G, and A
 * sends a delete of G.
 */
function offered(shape: Shape): World {
  const w = new World();
  saveAndRead(w, P, C2, C1);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: F },
  });
  w.commit({ op: "O-web", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  for (const step of shape.order) {
    if (step === "delete") userDeletes(w, shape);
    if (step === "offer") {
      w.ledger.recordOperationSent({
        device: A,
        operationId: op("OF"),
        kind: "reconcile-offer",
        file: null,
        path: P,
        base: null,
        contentHash: C2,
        fromQueuedOperation: true,
      });
    }
    if (step === "commit") {
      w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: P });
      w.acknowledge(A, "OF", "committed", RG, C2);
    }
  }
  return w;
}

/** Every finding about A's delete of G: G4, the INV-3 trace and INV-11. */
function deleteFindings(w: World, id = "OD"): string[] {
  const g4 = w.ledger.identity.findings
    .filter((f) => f.clause === "G4:unrequested-delete" && f.message.includes(id))
    .map((f) => `${f.invariant} ${f.clause}`);
  const inv3 = checkInv3(w.state, w.ledger)
    .filter((f) => f.clause === "untraced-delete")
    .map((f) => `${f.invariant} ${f.clause}`);
  const inv11 = checkInv11(w.state, w.ledger)
    .filter((f) => f.message.includes(id))
    .map((f) => `${f.invariant} ${f.clause}`);
  return [...g4, ...inv3, ...inv11];
}

const NO_DELETE = [
  "INV-3 G4:unrequested-delete",
  "INV-3 untraced-delete",
  "INV-11 unknown-derivation",
];

describe("decision AS: a delete of the offered file made after the offer was sent follows the file", () => {
  test("seed 708: offer sent, the user deletes the file, the offer commits: the delete is G's", () => {
    const w = offered({ order: ["offer", "delete", "commit"] });
    assert.ok(w.ledger.identity.explanationOf(RG) !== null, "the offer is accepted, as before");
    deleteOfG(w);
    assert.deepEqual(deleteFindings(w), []);
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
    assert.notEqual(
      w.ledger.identity.linkOf(G),
      w.ledger.identity.linkOf(F),
      "G3 stays one-to-one",
    );
  });

  test("seed 708: the user saved once more after the offer, then deleted: the delete is G's", () => {
    const w = offered({ order: ["offer", "delete", "commit"], savedAgain: true });
    deleteOfG(w);
    assert.deepEqual(deleteFindings(w), []);
  });

  test("the delete stays taken in at the device's next crash once the device queued G's delete", () => {
    const w = offered({ order: ["offer", "delete", "commit"] });
    w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    deleteOfG(w);
    assert.deepEqual(deleteFindings(w), []);
  });
});

describe("decision AS near misses: still reported", () => {
  test("decision P: the user deleted the file before the offer was sent; the offer wins", () => {
    const w = offered({ order: ["delete", "offer", "commit"] });
    assert.ok(w.ledger.identity.explanationOf(RG) !== null, "the offer is accepted (decision P)");
    deleteOfG(w);
    assert.deepEqual(deleteFindings(w), NO_DELETE);
  });

  test("the user deleted a different local file at that path", () => {
    const w = offered({ order: ["offer", "delete", "commit"], deletes: "another-at-path" });
    deleteOfG(w);
    assert.deepEqual(deleteFindings(w), NO_DELETE);
  });

  test("the user moved the file on first and deleted it elsewhere", () => {
    const w = offered({ order: ["offer", "delete", "commit"], deletes: "moved-on" });
    deleteOfG(w);
    assert.deepEqual(deleteFindings(w), NO_DELETE);
  });

  test("the device never took the delete in: it crashed before the offer committed", () => {
    const w = offered({ order: ["offer", "delete", "commit"], unobserved: true });
    deleteOfG(w);
    assert.deepEqual(deleteFindings(w).slice(0, 1), ["INV-3 G4:unrequested-delete"]);
  });

  test("the device never took the delete in: it crashed with no delete of G queued", () => {
    const w = offered({ order: ["offer", "delete", "commit"] });
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    deleteOfG(w);
    assert.deepEqual(deleteFindings(w).slice(0, 1), ["INV-3 G4:unrequested-delete"]);
  });

  test("the user never deleted anything", () => {
    const w = offered({ order: ["offer", "delete", "commit"], deletes: "nothing" });
    deleteOfG(w);
    assert.deepEqual(deleteFindings(w), NO_DELETE);
  });

  test("one ask explains one delete: the same delete does not also delete the old file", () => {
    const w = offered({ order: ["offer", "delete", "commit"] });
    deleteOfG(w);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OD2"),
      kind: "delete",
      file: F,
      path: Q,
      base: rev("RM"),
      contentHash: null,
    });
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      ["G4:unrequested-delete"],
    );
  });
});

/**
 * FR-085 with decision AS (seed 3127, restore, device C): the server committed the offer once as G,
 * and the ledger had the user's local file go on as G's logical file. A rollback removed G whole
 * before its answer reached the device, the user deleted the local file, and the device, still
 * unanswered, sent the same offer again: the server committed it a second time, as G2. The device
 * recorded the delete against the offered file, binds G2 and sends the delete as G2's. The user's
 * delete is the one of the local file the first commit had renamed, made after the device took the
 * file up, so it is G2's.
 */
const G2 = file("G2");

interface Again {
  /** The rollback removes G before the second commit. */
  readonly rolledBack?: boolean;
  /** The first commit's answer reached the device before the rollback: it bound G. */
  readonly answered?: boolean;
  /** When the user deletes the local file. */
  readonly deletes?: "between" | "before-offer" | "never";
  /** The second commit is of another operation that offers the same bytes. */
  readonly otherOperation?: boolean;
}

function committedAgain(shape: Again): World {
  const w = new World();
  saveAndRead(w, P, C2, C1);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: F },
  });
  w.commit({ op: "O-web", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  const when = shape.deletes ?? "between";
  if (when === "before-offer") w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  const offer = (id: string) =>
    w.ledger.recordOperationSent({
      device: A,
      operationId: op(id),
      kind: "reconcile-offer",
      file: null,
      path: P,
      base: null,
      contentHash: C2,
      fromQueuedOperation: true,
    });
  offer("OF");
  w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: P });
  if (shape.answered === true) w.acknowledge(A, "OF", "committed", RG, C2);
  if (shape.rolledBack !== false) {
    w.ledger.recordRollback({ removedRevisions: [RG], removedHashes: [], removedUndoPoints: [] });
    const server = w.state.server;
    server.revisions = server.revisions.filter((r) => r.revisionId !== RG);
    server.journal = server.journal.filter((e) => e.operationId !== op("OF"));
    server.operationRecords = server.operationRecords.filter((r) => r.operationId !== op("OF"));
    server.plainFiles = server.plainFiles.filter((f) => f.path !== P);
  }
  if (when === "between") w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  const second = shape.otherOperation === true ? "OF2" : "OF";
  if (shape.otherOperation === true) offer(second);
  w.commit({ op: second, rev: "RH", kind: "create", hash: C2, file: G2, path: P });
  w.acknowledge(A, second, "committed", rev("RH"), C2);
  return w;
}

/** A's delete of G2, queued, sent and committed. */
function deleteOfG2(w: World): void {
  w.ledger.recordPathOperationQueued({ device: A, files: [G2], queued: [], kind: "delete" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OD"),
    kind: "delete",
    file: G2,
    path: P,
    base: rev("RH"),
    contentHash: null,
  });
  w.commit({ op: "OD", rev: "RH2", kind: "delete", hash: C2, file: G2, path: P, state: "deleted" });
  w.decide(A, "OD", "delete", "committed", {
    base: rev("RH"),
    file: G2,
    path: P,
    revisions: [rev("RH2")],
  });
}

describe("seed 3127: an offer a rollback made the server commit twice, the file deleted between", () => {
  test("the delete of the second file is the user's", () => {
    const w = committedAgain({});
    assert.ok(w.ledger.identity.explanationOf(rev("RH")) !== null, "the second commit is accepted");
    deleteOfG2(w);
    assert.deepEqual(deleteFindings(w), []);
    // The fixture numbers the second commit past the removed one, which G8 notes; nothing else.
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause).filter((c) => c !== "G8:sequence-jump"),
      [],
    );
  });

  test("still reported: the user never deleted the file", () => {
    const w = committedAgain({ deletes: "never" });
    deleteOfG2(w);
    assert.deepEqual(deleteFindings(w), NO_DELETE);
  });

  test("still reported (decision P): the user deleted the file before the offer was sent", () => {
    const w = committedAgain({ deletes: "before-offer" });
    deleteOfG2(w);
    assert.deepEqual(deleteFindings(w), NO_DELETE);
  });

  test("still reported: the first answer had reached the device, which bound the first file", () => {
    const w = committedAgain({ answered: true });
    deleteOfG2(w);
    assert.deepEqual(deleteFindings(w).slice(0, 1), ["INV-3 G4:unrequested-delete"]);
  });

  test("still reported: no rollback removed the first file", () => {
    const w = committedAgain({ rolledBack: false, otherOperation: true });
    deleteOfG2(w);
    assert.notDeepEqual(deleteFindings(w), []);
  });

  test("still reported: the second file was made by another operation", () => {
    const w = committedAgain({ otherOperation: true });
    deleteOfG2(w);
    assert.notDeepEqual(deleteFindings(w), []);
  });
});
