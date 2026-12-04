/**
 * Owner decisions H and I (2026-11-22 and 23) in the ledger (seed 81, mixed, 92 actions, device A).
 * A held file F is moved by another device into a folder this device excludes. The device applies
 * the pulled move: it moves the local file there and ends its syncing; the local copy stays
 * (decision H). The user then saves that local file. When the folder is included again the device
 * fetches F and treats the local file as the user's own: it is sent as a create, and later saves as
 * edits of the file that create made (decision I). From the user's first save under the rule the
 * local file is a logical file of its own, in F's family.
 *
 * Still reported: the same create and edit when the folder was never excluded, when the user's
 * save was made before the pulled move, and an edit of F carrying the local file's bytes.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { A, C1, C2, C3, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const X = path("archive/a.md");
const G = file("G");

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

function save(w: World, at: typeof P, hash: ContentHash, from: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

/** Another device's move of F into `archive/` commits, is delivered to A, and A applies it. */
function pulledMove(w: World, hash: ContentHash = C1): void {
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: X });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: X });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: hash });
}

/** The device reads the local file at X and sends it as a create, committed as server file G. */
function createOfLocalFile(w: World, hash: ContentHash): void {
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: hash,
    target: { path: X },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: X,
    base: null,
    contentHash: hash,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash, file: G, path: X });
  w.decide(A, "OC", "create", "committed", { file: G, path: X, hash, revisions: [rev("RG")] });
  w.acknowledge(A, "OC", "committed", rev("RG"), hash);
}

/** The user's next save of the local file, sent as an edit of G. */
function laterEditOfG(w: World): void {
  save(w, X, C3, C2);
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: X,
    base: rev("RG"),
    contentHash: C3,
  });
}

test("decisions H and I: a file saved after a pulled move took it into an excluded folder is the user's own, sent as a create", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  save(w, X, C2, C1);
  w.ledger.endCause(rule);
  createOfLocalFile(w, C2);
  laterEditOfG(w);
  assert.deepEqual(clauses(w), []);
  assert.equal(w.ledger.identity.linkOf(G) === w.ledger.identity.linkOf(F), false);
  assert.ok(w.ledger.identity.linkOf(G) !== null, "G is the local file's own server file");
});

test("still reported: the same create and edit when the folder was never excluded", () => {
  const w = new World();
  pulledMove(w);
  save(w, X, C2, C1);
  createOfLocalFile(w, C2);
  laterEditOfG(w);
  assert.notDeepEqual(clauses(w), []);
});

test("still reported: the user's save was made before the pulled move", () => {
  const w = new World();
  save(w, P, C2, C1);
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w, C2);
  w.ledger.endCause(rule);
  createOfLocalFile(w, C2);
  assert.notDeepEqual(clauses(w), []);
});

test("still reported: the save was made after the folder was included again", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  w.ledger.endCause(rule);
  save(w, X, C2, C1);
  createOfLocalFile(w, C2);
  laterEditOfG(w);
  assert.notDeepEqual(clauses(w), []);
});

test("still reported: the device sends the local file's bytes as an edit of the server file", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  pulledMove(w);
  save(w, X, C2, C1);
  w.ledger.endCause(rule);
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: X,
    base: rev("RM"),
    contentHash: C2,
  });
  assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
});

test("still reported: the device moved the file there with no pulled move behind it", () => {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C1 });
  save(w, X, C2, C1);
  w.ledger.endCause(rule);
  createOfLocalFile(w, C2);
  laterEditOfG(w);
  assert.notDeepEqual(clauses(w), []);
});
