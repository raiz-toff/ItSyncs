/**
 * Decision H with FR-030 in the ledger (seed 2338, device A). A conflict copy of F is acknowledged:
 * the local file becomes the copy's, and what the user had saved in it since stays queued, for the
 * copy. The device writes F's content again in a file of its own. Its move then takes that file into
 * a folder it excludes: nothing is queued of it, so the user's save there under the rule starts a
 * file of the user's own, though the ledger keeps the copy's queued saves under F's logical file.
 *
 * Near misses: the queued content is of F's own file; the copy was never acknowledged; the copy's own
 * file is the one moved into the folder.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const X = path("archive/a.md");
const COPY = path("notes/a-copy.md");
const COPY_X = path("archive/a-copy.md");
const G = file("G");
const C4 = `sha256:${"4".repeat(64)}` as typeof C1;
const C5 = `sha256:${"5".repeat(64)}` as typeof C1;

function ownFileStarted(how: "copy" | "own" | "unacknowledged" | "copy-moved"): boolean {
  const w = new World();
  w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  const save = (at: typeof P, hash: typeof C1, over: typeof C1) =>
    w.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash: hash,
      derivedFromHash: over,
      priorLocalHash: over,
    });
  const queue = (at: typeof P, hash: typeof C1, id: string, target: typeof F) => {
    w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op(id),
      contentHash: hash,
      target: { file: target },
    });
  };
  save(P, C2, C1);
  w.sendConflictCopy(A, "OK", C2, R1);
  w.commit({ op: "OK", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OK", "conflict-copy", "conflict-copy", {
    base: R1,
    hash: C2,
    revisions: [rev("RG")],
  });
  if (how !== "unacknowledged") w.acknowledge(A, "OK", "conflict-copy", rev("RG"), C2);
  w.ledger.recordDelivery({ device: A, file: G, revision: rev("RG"), path: COPY });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: COPY, contentHash: C2 });
  if (how !== "own") {
    save(COPY, C4, C2);
    queue(COPY, C4, "OE", how === "unacknowledged" ? F : G);
  }
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  let held = C1;
  if (how === "own") {
    save(P, C5, C1);
    queue(P, C5, "OE", F);
    held = C5;
  }
  if (how === "copy-moved") {
    w.commit({ op: "OM", rev: "RM", kind: "move", hash: C2, file: G, path: COPY_X });
    w.ledger.recordDelivery({ device: A, file: G, revision: rev("RM"), path: COPY_X });
    w.ledger.recordLocalMove({ device: A, fromPath: COPY, toPath: COPY_X, contentHash: C4 });
    const before = w.ledger.identity.occupant(A, COPY_X)?.logical;
    save(COPY_X, C3, C4);
    return w.ledger.identity.occupant(A, COPY_X)?.logical !== before;
  }
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: X });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: X });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: held });
  save(X, C3, held);
  return w.ledger.identity.occupant(A, X)?.logical !== w.ledger.identity.linkOf(F);
}

test("what is queued is the adopted copy's: the save under the rule starts the user's own file (seed 2338)", () => {
  assert.equal(ownFileStarted("copy"), true);
});

test("near miss: what is queued is of the file itself, saved since: the save is the server file's", () => {
  assert.equal(ownFileStarted("own"), false);
});

test("near miss: the copy was not acknowledged to the device: the save is the server file's", () => {
  assert.equal(ownFileStarted("unacknowledged"), false);
});

test("near miss: the copy's own file is the one moved into the folder, with content queued", () => {
  assert.equal(ownFileStarted("copy-moved"), false);
});
