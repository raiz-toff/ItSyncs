/**
 * FR-030 with decision F (seeds 2319 and 846). The user moved F's file from P to X, and A, which
 * never took the move in, queued a create of it at X. A crashed: the move is judged never taken in,
 * and the file at X becomes a new logical file. The create is then answered with a conflict copy G.
 * What the user does to that file after the restart, a move or a delete, follows the copy.
 *
 * Still reported: a move of G to a path the user moved nothing to; a move or delete of G when the
 * user moved or deleted another file; a second delete; a move the user made of the old file only.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { checkRunInvariants } from "#src/invariants/index.js";
import { A, C1, C2, C3, C4, file, h, op, P, path, rev, World } from "./invariant-fixtures.js";

const C5 = h("c5");
const G = file("G");
const Q = path("inbox-copy.md");
const X = path("archive/a.md");
const Y = path("notes/c.md");
const Z = path("todo.md");
const S = path("notes/s.md");
const RG = rev("RG");

interface Options {
  /** Where the user moves the file after the restart, before the copy is acknowledged. */
  readonly movedTo?: VaultPath | null;
  readonly deleted?: "copy" | "other" | null;
  /** The create was also sent before the crash, with no answer. */
  readonly sentBefore?: boolean;
  /** The server's answer: a conflict copy, or the new file itself. */
  readonly answer?: "conflict-copy" | "create";
  /** A save the device queued behind the create before the crash. */
  readonly queuedBehind?: boolean;
}

function sendCreate(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: X,
    base: null,
    contentHash: C2,
  });
}

function save(w: World, at: VaultPath, hash: typeof C2, prior: typeof C1 | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
}

function copied(options: Options = {}): World {
  const { movedTo = null, deleted = null, answer = "conflict-copy" } = options;
  const w = new World();
  w.ledger.recordUserMove({
    device: A,
    fromPath: P,
    toPath: X,
    leavesSyncedSet: false,
  });
  save(w, X, C2, C1);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: X },
  });
  if (options.sentBefore === true) sendCreate(w);
  if (options.queuedBehind === true) {
    save(w, X, C4, C2);
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE0"),
      contentHash: C4,
      target: { queued: op("OC") },
    });
  }
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  sendCreate(w);
  save(w, S, C3, null);
  if (movedTo !== null) {
    w.ledger.recordUserMove({
      device: A,
      fromPath: X,
      toPath: movedTo,
      leavesSyncedSet: false,
    });
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: "move",
    });
  }
  if (deleted !== null) {
    const at = deleted === "copy" ? (movedTo ?? X) : S;
    w.ledger.recordUserDelete({
      device: A,
      path: at,
      localHash: deleted === "copy" ? C2 : C3,
    });
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: "delete",
    });
  }
  const at = answer === "create" ? X : Q;
  const outcome = answer === "create" ? "committed" : "conflict-copy";
  w.commit({ op: "OC", rev: "RG", kind: answer, hash: C2, file: G, path: at });
  w.decide(A, "OC", "create", outcome, {
    hash: C2,
    revisions: [RG],
    file: null,
    path: X,
  });
  w.acknowledge(A, "OC", outcome, RG, C2);
  return w;
}

function sendEdit(w: World, id: string, hash: typeof C2): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "edit",
    file: G,
    path: null,
    base: RG,
    contentHash: hash,
  });
}

function send(w: World, id: string, kind: "move" | "delete", to: VaultPath | null): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind,
    file: G,
    path: to,
    base: RG,
    contentHash: null,
  });
}

const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);

describe("FR-030, decision F: a conflict copy of a create whose file an unobserved move re-homed", () => {
  test("the copy and its create are explained", () => {
    const w = copied();
    assert.deepEqual(clauses(w), []);
    assert.notEqual(w.ledger.identity.linkOf(G), null);
  });

  test("seed 2319: the user's move of the file after the restart follows the copy", () => {
    const w = copied({ movedTo: Y });
    send(w, "OM", "move", Y);
    assert.deepEqual(clauses(w), []);
  });

  test("seed 2319: the user's delete of the file after the restart follows the copy", () => {
    const w = copied({ movedTo: Y, deleted: "copy" });
    send(w, "OM", "move", Y);
    send(w, "OD", "delete", null);
    assert.deepEqual(clauses(w), []);
    const trace = checkRunInvariants(w.state, w.ledger).filter(
      (f) => f.clause === "untraced-delete" || f.clause === "unknown-derivation",
    );
    assert.deepEqual(trace, []);
  });

  test("still reported: a move of the copy to a path the user moved nothing to", () => {
    const w = copied({ movedTo: Y });
    send(w, "OM", "move", Z);
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });

  test("still reported: a move of the copy to where the user moved nothing after the restart", () => {
    const w = copied();
    send(w, "OM", "move", Y);
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });

  test("still reported: a delete of the copy when the user deleted another file", () => {
    const w = copied({ deleted: "other" });
    send(w, "OD", "delete", null);
    assert.deepEqual(clauses(w), ["G4:unrequested-delete"]);
  });

  test("still reported: a delete of the copy the user never asked for", () => {
    const w = copied({ movedTo: Y });
    send(w, "OD", "delete", null);
    assert.deepEqual(clauses(w), ["G4:unrequested-delete"]);
  });

  test("still reported: one user delete explains one delete of the copy", () => {
    const w = copied({ deleted: "copy" });
    send(w, "OD", "delete", null);
    send(w, "OD2", "delete", null);
    assert.deepEqual(clauses(w), ["G4:unrequested-delete"]);
  });

  for (const answer of ["conflict-copy", "create"] as const) {
    test(`seeds 1402, 2608, 1133: a save of the file after the restart is the new file's edit (${answer})`, () => {
      const w = copied({ answer });
      save(w, X, C5, C2);
      sendEdit(w, "OE", C5);
      assert.deepEqual(clauses(w), []);
    });

    test(`a save queued behind the create before the crash is the new file's edit (${answer})`, () => {
      const w = copied({ answer, queuedBehind: true });
      sendEdit(w, "OE0", C4);
      save(w, X, C5, C4);
      sendEdit(w, "OE", C5);
      assert.deepEqual(clauses(w), []);
    });

    test(`seed 1402: the create was also sent before the crash, with no answer (${answer})`, () => {
      const w = copied({ answer, sentBefore: true });
      save(w, X, C5, C2);
      sendEdit(w, "OE", C5);
      assert.deepEqual(clauses(w), []);
    });

    test(`still reported: the bytes of another local file as an edit of the new file (${answer})`, () => {
      const w = copied({ answer });
      sendEdit(w, "OE", C3);
      assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
    });

    test(`still reported: what the file held before the move, as an edit of the new file (${answer})`, () => {
      const w = copied({ answer });
      sendEdit(w, "OE", C1);
      assert.notDeepEqual(clauses(w), []);
    });
  }

  test("still reported: a save of a new file started where the user moved the file away", () => {
    const w = copied({ movedTo: Y });
    save(w, X, C5, null);
    sendEdit(w, "OE", C5);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("still reported: a create the server committed before the crash is no re-homed file's", () => {
    const w = new World();
    w.ledger.recordUserMove({
      device: A,
      fromPath: P,
      toPath: X,
      leavesSyncedSet: false,
    });
    save(w, X, C2, C1);
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: X },
    });
    sendCreate(w);
    w.commit({
      op: "OC",
      rev: "RG",
      kind: "create",
      hash: C2,
      file: G,
      path: X,
    });
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
    assert.deepEqual(clauses(w), ["G5:unexplained-revision"]);
    assert.equal(w.ledger.identity.linkOf(G), null);
  });
});
