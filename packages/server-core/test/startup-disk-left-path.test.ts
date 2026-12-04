/**
 * Constitution, "Checking the disk"; FR-140 (seed 4027). At startup, content a file held at a path before
 * it was deleted or moved from it is a restored old copy: it makes no revision, is listed for the owner,
 * its content is kept, and the journal's state, which has nothing at that path, is put back.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type Operation,
  type RevisionId,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { Harness } from "./support/harness.js";
import { commitsSince, findings, hashOf, journal } from "./support/lane.js";
import { createOp, E1, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const A = "a.md" as VaultPath;
const B = "b.md" as VaultPath;

type Leave = (file: FileId, base: RevisionId) => Operation;

const deleted: Leave = (file, base) => ({
  operationId: opId(2),
  envelope: null,
  kind: "delete",
  file,
  base: { revision: base, epoch: E1 },
  movedOutOfSyncedSet: false,
});

const moved: Leave = (file, base) => ({
  operationId: opId(2),
  envelope: null,
  kind: "move",
  file,
  base: { revision: base, epoch: E1 },
  toPath: B,
});

/** `a.md` held "one" and left its path; `bytes` stand there when the server starts again. */
function restarted(leave: Leave, bytes: string) {
  const h = new Harness().start();
  const a = h.device();
  const [one] = a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results;
  const file = one?.file as FileId;
  const [left] = a.push([leave(file, one?.revision?.revision as RevisionId)]).results;
  assert.equal(left?.outcome, "committed");
  assert.equal(h.store.userRead(VAULT, A), null);
  h.store.userWrite(VAULT, A, text(bytes));
  const entries = journal(h).length;
  const mark = h.effects.length;
  h.restart();
  return { h, file, mark, made: journal(h).length - entries };
}

for (const [name, leave] of [
  ["deleted", deleted],
  ["moved", moved],
] as const) {
  test(`FR-140, seed 4027: content of a ${name} file back at its path makes no revision`, () => {
    const { h, file, mark, made } = restarted(leave, "one");
    assert.equal(made, 0, "no revision");
    assert.deepEqual(
      findings(h).map((r) => [r.category, r.state, r.fileId, r.contentHash]),
      [["restored-old-copy", "flagged", file, hashOf(text("one"))]],
    );
    const [commit] = commitsSince(h, mark).filter((t) => t.pendingPlain !== undefined);
    assert.deepEqual(
      commit?.pendingPlain?.map((c) => [c.action, c.fromPath, c.toPath, c.contentHash]),
      [["remove", A, null, null]],
    );
    assert.equal(h.store.userRead(VAULT, A), null, "the journal has nothing there");
    assert.ok(h.store.contentHeld(VAULT, hashOf(text("one"))), "the content is kept");
    if (leave === moved) assert.deepEqual(h.store.userRead(VAULT, B), text("one"));
    h.restart();
    assert.deepEqual(
      findings(h).map((r) => r.state),
      ["flagged"],
      "no new finding once it is put back",
    );
  });
}

test("near miss: other content at the path is a new file", () => {
  const { h, made } = restarted(deleted, "two");
  assert.equal(made, 1);
  assert.deepEqual(findings(h), []);
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
});
