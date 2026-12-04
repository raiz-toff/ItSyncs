/**
 * Operations recorded on a queued create behind two renames, while another device edits the file
 * before the first rename, a folder move, commits (FR-026; simulator seed 21920 with more renames).
 * The second rename takes the folder move's revision of the file as its base, because that revision
 * is at the path the user moved it from, and the queue drains. The user's delete and save behind it
 * never saw the other device's content, so they keep the base they were made on: the delete is
 * answered `delete-stale` and the file comes back, and the save ends as a conflict copy. The real
 * machines drive every run, and every invariant is checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_CONTENT } from "#src/baseline.js";
import { contentHash, journalHeadReached, World } from "#src/world.js";

const X = "notes/x.md";
const FOLDER = "notes";
const MOVED = "archive";
const LAST = "archive/y.md";
const MINE = "a new note";
const THEIRS = "the other device's edit";
const LATER = "a later save";

/**
 * A creates x, renames its folder and renames x again before the answer to the create arrives, and
 * B edits x meanwhile. `behind` is what A's user does to the file after that.
 */
function unseenEdit(behind: (world: World) => void): World {
  const world = new World({ baseline: true });
  const head = world.run.head() as bigint;
  world.network.fault(
    { channel: "response", to: "A", kind: "push-result", nth: 2 },
    { kind: "delay", byMs: 5_000 },
  );
  world.deviceA.create(X, MINE);
  world.settleUntil(journalHeadReached(head + 1n));
  world.deviceA.moveFolder(FOLDER, MOVED);
  world.deviceA.move(`${MOVED}/x.md`, LAST);
  behind(world);
  world.advance(1_000);
  world.deviceB.edit(X, THEIRS);
  world.advance(1_000);
  world.expect.serverFile(X).toHold(THEIRS);
  world.settle();
  return world;
}

function sent(world: World, kind: string): { readonly operationId: string }[] {
  return world.run.ledger.log.sent.filter((s) => s.device === "A" && s.kind === kind);
}

function finishClean(world: World): void {
  world.expect.queue("A").toHaveLength(0);
  world.expect.queue("B").toHaveLength(0);
  assert.deepEqual(
    world.finish().violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
}

test("near miss: with nothing behind it, the second rename commits and carries the other edit", () => {
  const world = unseenEdit(() => {});
  world.expect.serverFile(LAST).toHold(THEIRS);
  world.expect.deviceFile("A", LAST).toHold(THEIRS);
  world.expect.deviceFile("B", LAST).toHold(THEIRS);
  world.expect.serverFile(`${MOVED}/a.md`).toHold(BASELINE_CONTENT);
  finishClean(world);
});

test("FR-026: a save behind the second rename ends as a conflict copy, never over the other edit", () => {
  const world = unseenEdit((w) => w.deviceA.edit(LAST, LATER));
  const moves = sent(world, "move");
  assert.equal(moves.length, 1, "the second rename is sent");
  world.expect.outcome(moves[0]?.operationId ?? "", "committed");
  world.expect.serverFile(LAST).toHold(THEIRS);
  world.expect.deviceFile("A", LAST).toHold(THEIRS);
  world.expect.deviceFile("B", LAST).toHold(THEIRS);
  world.expect.that("the save is a file of its own", (truth) => {
    const files = new Map(truth.server.revisions.map((r) => [r.file as string, r]));
    const copies = [...files.values()].filter((r) => r.state === "live" && r.path !== LAST);
    return copies.filter((r) => /^archive\/y-.*\.md$/.test(r.path as string)).length === 1;
  });
  world.expect.revisionsHolding(LATER).toHaveLength(1);
  finishClean(world);
});

test("FR-026: a delete behind the second rename does not delete the other edit: the file comes back", () => {
  const world = unseenEdit((w) => w.deviceA.remove(LAST));
  const deletes = sent(world, "delete");
  assert.equal(deletes.length, 1, "the user's delete is sent");
  world.expect.outcome(deletes[0]?.operationId ?? "", "delete-stale");
  world.expect.serverFile(LAST).toHold(THEIRS);
  world.expect.deviceFile("A", LAST).toHold(THEIRS);
  world.expect.deviceFile("B", LAST).toHold(THEIRS);
  finishClean(world);
});

test("FR-026: a save and then a delete behind the second rename: the other edit stays", () => {
  const world = unseenEdit((w) => {
    w.deviceA.edit(LAST, LATER);
    w.deviceA.remove(LAST);
  });
  world.expect.serverFile(LAST).toHold(THEIRS);
  world.expect.deviceFile("A", LAST).toHold(THEIRS);
  world.expect.deviceFile("B", LAST).toHold(THEIRS);
  finishClean(world);
});

test("FR-026: a folder rename, a rename, a save and a delete behind it: the whole queue drains", () => {
  const world = unseenEdit((w) => {
    w.deviceA.moveFolder(MOVED, "daily");
    w.deviceA.edit("daily/y.md", "one");
    w.deviceA.move("daily/y.md", "inbox.md");
    w.deviceA.edit("inbox.md", "two");
    w.deviceA.edit("inbox.md", "three");
    w.deviceA.remove("inbox.md");
  });
  assert.equal(sent(world, "folder-move").length, 2);
  assert.equal(sent(world, "delete").length, 1);
  world.expect.that("the other edit is live, at one path", (truth) => {
    const files = new Map(truth.server.revisions.map((r) => [r.file as string, r]));
    const theirs = [...files.values()].filter((r) => r.contentHash === contentHash(THEIRS));
    return theirs.length === 1 && theirs[0]?.state === "live";
  });
  finishClean(world);
});
