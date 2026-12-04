/**
 * Decision AS with decision I (seed 2570, mixed, 73 actions, device A): a pulled move took held file
 * F's local copy into a folder A excludes, and the server file then left that folder. The folder is
 * included again, so A queues the local file as a create (decision I). The user saves in it and
 * deletes it, and A then fetches F to where the server has it. The create commits as G, and the
 * save and the delete queued behind it are G's. A's own write of F elsewhere is no change to the
 * local file the user deleted.
 *
 * Still reported: no user delete, a second delete for the one user delete, a delete of the old
 * server file too, a delete of another file, and the user moving the fetched file on, or onto
 * the very path.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FileId } from "@obsidockd/protocol";
import { A, C1, C2, C3, C4, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const X = path("archive/a.md");
const Y = path("notes/b.md");
const Z = path("notes/z.md");
const ON = path("notes/on.md");
const G = file("G");
const H = file("H");

interface Options {
  readonly userDelete?: boolean;
  /** What happens to F on A after the delete, before the create commits. */
  readonly after?: "fetched" | "user-moved" | "moved-on" | "nothing";
}

function world(options: Options = {}): World {
  const { userDelete = true, after = "fetched" } = options;
  const w = new World();
  w.commit({ op: "OH", rev: "RH", kind: "create", hash: C4, file: H, path: Z });
  w.ledger.recordDelivery({ device: A, file: H, revision: rev("RH"), path: Z });
  w.ledger.recordLocalWrite({ device: A, path: Z, contentHash: C4 });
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
  w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: C3,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C3 });
  if (userDelete) w.ledger.recordUserDelete({ device: A, path: X, localHash: C3 });
  if (after !== "nothing") {
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("RW"), path: Y });
    w.ledger.recordLocalWrite({ device: A, path: Y, contentHash: C2 });
  }
  if (after === "user-moved" || after === "moved-on") {
    const toPath = after === "moved-on" ? ON : X;
    w.ledger.recordUserMove({ device: A, fromPath: Y, toPath, leavesSyncedSet: false });
  }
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
  return w;
}

function sendEdit(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OS"),
    kind: "edit",
    file: G,
    path: null,
    base: rev("RG"),
    contentHash: C3,
  });
}

function sendDelete(w: World, id: string, target: FileId): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: target,
    path: null,
    base: rev(target === G ? "RG" : target === H ? "RH" : "RW"),
    contentHash: null,
  });
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);
const REPORTED = "G4:unrequested-delete";

describe("a delete behind a create, the old server file then written elsewhere (seed 2570)", () => {
  test("the save and the delete queued behind the create are the new file's", () => {
    const w = world();
    sendEdit(w);
    sendDelete(w, "OD", G);
    assert.deepEqual(clauses(w), []);
  });

  test("as before: the same with nothing written elsewhere", () => {
    const w = world({ after: "nothing" });
    sendEdit(w);
    sendDelete(w, "OD", G);
    assert.deepEqual(clauses(w), []);
  });

  test("still reported: the user never deleted it", () => {
    const w = world({ userDelete: false });
    sendDelete(w, "OD", G);
    assert.ok(clauses(w).includes(REPORTED));
  });

  test("still reported: the one user delete used twice", () => {
    const w = world();
    sendDelete(w, "OD", G);
    sendDelete(w, "OD2", G);
    assert.deepEqual(clauses(w), [REPORTED]);
  });

  test("still reported: a delete of the old server file too", () => {
    const w = world();
    sendDelete(w, "OD", G);
    sendDelete(w, "OD2", F);
    assert.deepEqual(clauses(w), [REPORTED]);
  });

  test("still reported: a delete of another file", () => {
    const w = world();
    sendDelete(w, "OD", H);
    assert.deepEqual(clauses(w), [REPORTED]);
  });

  test("at full length: the user deletes the fetched file too, and its delete is sent first", () => {
    const w = world();
    w.ledger.recordUserDelete({ device: A, path: Y, localHash: C2 });
    sendDelete(w, "OD", F);
    sendDelete(w, "OD2", G);
    assert.deepEqual(clauses(w), []);
    sendDelete(w, "OD3", F);
    assert.deepEqual(clauses(w), [REPORTED]);
  });

  test("still reported: both deletes, sent in that order, for the one user delete", () => {
    const w = world();
    sendDelete(w, "OD", F);
    sendDelete(w, "OD2", G);
    assert.deepEqual(clauses(w), [REPORTED]);
  });

  for (const after of ["moved-on", "user-moved"] as const) {
    test(`still reported: the user then moved the fetched file (${after})`, () => {
      const w = world({ after });
      sendDelete(w, "OD", G);
      assert.ok(clauses(w).includes(REPORTED));
    });
  }
});
