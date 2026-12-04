/**
 * FR-143 with Table K (seed 1797, restore, 45 actions, device C): the server answered A's create
 * `already-present`, naming server file H that it had begun itself (a disk check after a rollback)
 * with the same bytes. A binds its local file to H, and the user's move of that file, queued behind
 * the create, is sent as a move of H. It is the user's move.
 *
 * Still reported: the move sent before the answer, with no user move, to another path, of another
 * server file; and a move the user made of another file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, VaultPath } from "@obsidockd/protocol";
import { A, B, C2, C3, file, op, path, rev, World } from "./invariant-fixtures.js";

const H = file("H");
const G = file("G");
const X = path("daily/a.md");
const Y = path("archive/c.md");
const Z = path("todo.md");
const S = path("notes/s.md");
const RH = rev("RH");

interface Options {
  readonly userMove?: "created" | "other" | null;
  readonly answered?: boolean;
  readonly of?: FileId;
  readonly to?: VaultPath;
}

function save(w: World, device: typeof A, at: VaultPath, hash: typeof C2): void {
  w.ledger.recordUserSave({
    device,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device, path: at, contentHash: hash });
}

function creates(w: World, device: typeof A, id: string, at: VaultPath, hash: typeof C2): void {
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
}

function run(options: Options = {}): string[] {
  const { userMove = "created", answered = true, of = H, to = Y } = options;
  const w = new World();
  // Another device's file G and H stand on the server; H holds the bytes A creates.
  save(w, B, S, C3);
  creates(w, B, "OG", S, C3);
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: S });
  save(w, B, X, C2);
  creates(w, B, "OH", X, C2);
  w.commit({ op: "OH", rev: "RH", kind: "create", hash: C2, file: H, path: X });
  save(w, A, X, C2);
  save(w, A, Z, C3);
  creates(w, A, "OC", X, C2);
  if (userMove !== null) {
    const fromPath = userMove === "created" ? X : Z;
    w.ledger.recordUserMove({ device: A, fromPath, toPath: Y, leavesSyncedSet: false });
  }
  if (answered) {
    w.decide(A, "OC", "create", "already-present", {
      file: H,
      path: X,
      hash: C2,
      revisions: [RH],
    });
    w.acknowledge(A, "OC", "already-present", RH, C2);
  }
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: of,
    path: to,
    base: RH,
    contentHash: null,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("seed 1797: the user's move behind a create answered already-present is the named file's", () => {
  assert.deepEqual(run(), []);
});

test("still reported: the create has no answer yet", () => {
  assert.deepEqual(run({ answered: false }), ["G4:no-provenance"]);
});

test("still reported: the user moved nothing", () => {
  assert.deepEqual(run({ userMove: null }), ["G4:no-provenance"]);
});

test("still reported: the user moved another file there", () => {
  assert.deepEqual(run({ userMove: "other" }), ["G4:no-provenance"]);
});

test("still reported: the move is to another path", () => {
  assert.deepEqual(run({ to: path("notes/z.md") }), ["G4:no-provenance"]);
});

test("still reported: the move names another server file", () => {
  assert.deepEqual(run({ of: G }), ["G4:no-provenance"]);
});
