/**
 * Decision AT (2026-11-25; seed 950 at 180 actions, device A). FR-125: B pulls file G for path Q
 * and its write starts; while B is down the user saves a new file at Q. On restart B preserves
 * that content as a conflict copy of G, which carries the user's own file, so the copy's server
 * file K is that file's. After the copy is sent the user moves the local file from Q to T. On
 * acknowledgement B writes the copy's bytes afresh at K's path and sends a create for the file at
 * T, so the server holds the same bytes twice. The duplicate is accepted: no content is lost, and
 * the user's file continues where the user moved it, as a new server file in the same family.
 *
 * Still reported: the same create with no user move, a move made before the copy was sent, a create
 * at a path the user did not move the file to, one before the copy was acknowledged, one carrying
 * another file's version, a second such create, and a plain second create of the copied bytes.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { B, C2, C3, file, op, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const K = file("K");
const N = file("N");
const N2 = file("N2");
const Q = path("notes/new.md");
const T = path("notes/moved.md");
const ELSEWHERE = path("notes/elsewhere.md");
const COPY = path("notes/new-RK.md");
const RG = rev("RG");

interface Options {
  /** When the user moves the file from Q to T. */
  readonly move?: "after-copy-sent" | "before-copy-sent" | "never";
  /** The move takes the file into a folder B excludes, which B includes again before the create. */
  readonly intoExcluded?: boolean;
  /** Whether the copy was acknowledged to B before the create is sent. */
  readonly acknowledged?: boolean;
  /** Where the create is sent. */
  readonly createAt?: VaultPath;
  /** The create carries a file the user saved anew at the create's path, with the same bytes. */
  readonly otherFile?: boolean;
}

function moved(w: World, from: VaultPath, to: VaultPath, leavesSyncedSet = false): void {
  w.ledger.recordUserMove({ device: B, fromPath: from, toPath: to, leavesSyncedSet });
}

function create(w: World, id: string, at: VaultPath): void {
  w.ledger.recordVaultRead({ device: B, path: at, contentHash: C3 });
  w.ledger.recordEditRecorded({
    device: B,
    operationId: op(id),
    contentHash: C3,
    target: { path: at },
  });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op(id),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: C3,
  });
}

function movedAwayAfterCopy(options: Options = {}): World {
  const { move = "after-copy-sent", acknowledged = true, otherFile = false } = options;
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  w.ledger.recordDelivery({ device: B, file: G, revision: RG, path: Q });
  w.ledger.recordDeviceCrash({ device: B });
  w.ledger.recordUserSave({
    device: B,
    path: Q,
    contentHash: C3,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordDeviceRestart(B);
  w.ledger.recordVaultRead({ device: B, path: Q, contentHash: C3 });
  if (move === "before-copy-sent") moved(w, Q, T);
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("OC"),
    kind: "conflict-copy",
    file: G,
    path: null,
    base: RG,
    contentHash: C3,
  });
  if (move === "after-copy-sent") moved(w, Q, T, options.intoExcluded ?? false);
  w.commit({ op: "OC", rev: "RK", kind: "conflict-copy", hash: C3, file: K, path: COPY });
  if (acknowledged) {
    w.decide(B, "OC", "conflict-copy", "conflict-copy", {
      base: RG,
      hash: C3,
      revisions: [rev("RK")],
    });
    w.acknowledge(B, "OC", "conflict-copy", rev("RK"), C3);
    // B writes the copy's bytes afresh at the copy's path.
    w.ledger.recordDelivery({ device: B, file: K, revision: rev("RK"), path: COPY });
    w.ledger.recordLocalWrite({ device: B, path: COPY, contentHash: C3 });
  }
  const at = options.createAt ?? (move === "never" ? Q : T);
  if (otherFile) {
    w.ledger.recordUserSave({
      device: B,
      path: at,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  }
  create(w, "ON", at);
  w.commit({ op: "ON", rev: "RN", kind: "create", hash: C3, file: N, path: at });
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);
const explained = (w: World, revision = "RN") =>
  w.ledger.identity.explanationOf(rev(revision)) !== null;

describe("decision AT: the user moved the file away after its torn-write conflict copy was sent", () => {
  test("the create where the user moved the file is a new server file in the copy's family", () => {
    const w = movedAwayAfterCopy();
    assert.deepEqual(clauses(w), []);
    assert.ok(explained(w, "RK"));
    assert.ok(explained(w));
    const copied = w.ledger.identity.linkOf(K);
    assert.ok(copied !== null);
    assert.notEqual(copied, w.ledger.identity.linkOf(G), "the copy is the user's file, not G");
    assert.ok(w.ledger.identity.familyOf(copied).has(N));
    assert.equal(w.ledger.identity.occupant(B, T)?.logical, w.ledger.identity.linkOf(N));
  });

  test("seed 950 shape: the move took the file into an excluded folder that was included again", () => {
    const w = movedAwayAfterCopy({ intoExcluded: true });
    assert.deepEqual(clauses(w), []);
    assert.ok(explained(w));
    const copied = w.ledger.identity.linkOf(K);
    assert.ok(copied !== null && w.ledger.identity.familyOf(copied).has(N));
  });

  test("the user's next save of the moved file is the new server file's edit", () => {
    const w = movedAwayAfterCopy();
    w.ledger.recordUserSave({
      device: B,
      path: T,
      contentHash: C2,
      derivedFromHash: C3,
      priorLocalHash: C3,
    });
    w.ledger.recordVaultRead({ device: B, path: T, contentHash: C2 });
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("OE"),
      kind: "edit",
      file: N,
      path: null,
      base: rev("RN"),
      contentHash: C2,
    });
    w.commit({ op: "OE", rev: "RN2", kind: "edit", hash: C2, file: N, path: T });
    assert.deepEqual(clauses(w), []);
    assert.ok(explained(w, "RN2"));
  });

  test("still reported: no user move, a second create of the copied bytes where the file was saved", () => {
    const w = movedAwayAfterCopy({ move: "never" });
    assert.equal(explained(w), false);
  });

  test("still reported: the user moved the file before the copy was sent", () => {
    const w = movedAwayAfterCopy({ move: "before-copy-sent" });
    assert.equal(explained(w), false);
  });

  test("still reported: a create at a path the user did not move the file to", () => {
    const w = movedAwayAfterCopy({ createAt: ELSEWHERE });
    assert.ok(clauses(w).includes("G4:no-provenance"));
    assert.equal(explained(w), false);
  });

  test("still reported: the create is sent before the copy is acknowledged", () => {
    const w = movedAwayAfterCopy({ acknowledged: false });
    assert.equal(explained(w), false);
  });

  test("near miss: another file the user saved at the path is its own new file, outside the family", () => {
    const w = movedAwayAfterCopy({ createAt: ELSEWHERE, otherFile: true });
    assert.deepEqual(clauses(w), []);
    const copied = w.ledger.identity.linkOf(K);
    assert.ok(copied !== null);
    assert.ok(!w.ledger.identity.familyOf(copied).has(N));
  });

  test("still reported: a second create of the same bytes after the accepted one", () => {
    const w = movedAwayAfterCopy();
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("ON2"),
      kind: "create",
      file: null,
      path: ELSEWHERE,
      base: null,
      contentHash: C3,
    });
    w.commit({ op: "ON2", rev: "RN2", kind: "create", hash: C3, file: N2, path: ELSEWHERE });
    assert.ok(explained(w));
    assert.equal(explained(w, "RN2"), false);
  });
});
