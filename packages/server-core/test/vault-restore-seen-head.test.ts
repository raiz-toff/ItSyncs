/**
 * A whole-vault restore carries the head the owner saw when choosing it, and each file is decided
 * through Table E on its revision at that head (machine-interface section 4.7, FR-038, FR-126,
 * owner decision V of 2026-11-23). The undo point is still written at the head when the restore
 * starts (FR-127).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type FileId, type Seq, toSeq } from "@obsidockd/protocol";
import type { Revision } from "#src/ports/index.js";
import { LISTED_REASONS } from "#src/vault-restore.js";
import { commitsSince, done, journal } from "./support/lane.js";
import { contentOf, World } from "./support/vault-jobs.js";

/** F and G hold "one" and "gee" at `position`, F is "two" at `seen`, the head the owner saw. */
function chosen(): { w: World; f: FileId; g: FileId; position: Seq; seen: Seq } {
  const w = new World();
  const f = w.create("f.md", "one");
  const g = w.create("g.md", "gee");
  const position = w.head();
  w.edit(f, "two");
  w.edit(g, "gee two");
  return { w, f, g, position, seen: w.head() };
}

/** The revisions the restore job wrote, on these files or on copies of them. */
function written(w: World, files: readonly FileId[]): Revision[] {
  return w.jobRevisions(w.job("restore"), files);
}

test("FR-126: the undo point is at the head when the restore starts and records the head the owner saw", () => {
  const { w, f, position, seen } = chosen();
  w.edit(f, "three", w.b);
  const head = w.head();
  const mark = w.h.effects.length;
  done(w.restoreTo(position, seen));
  const point = commitsSince(w.h, mark)[0]?.undoPoints?.[0];
  assert.equal(point?.position.seq, head, "the undo point captures B's edit (FR-127)");
  assert.equal(point?.seenHead, seen);
  assert.equal(point?.restorePosition.seq, position);
  assert.deepEqual(w.undoPoints()[0]?.seenHead, seen, "and the store keeps it");
});

test("FR-126: a file unchanged since the head the owner saw is restored in one revision", () => {
  const { w, f, g, position, seen } = chosen();
  // Another file changes after the owner looked, so the undo point is above the seen head.
  w.edit(f, "three", w.b);
  done(w.restoreTo(position, seen));
  assert.deepEqual(w.now(g), { hash: contentOf("gee"), path: "g.md", state: "live" });
  const revisions = written(w, [g]);
  assert.equal(revisions.length, 1, "exactly one restore revision");
  assert.equal(revisions[0]?.fileId, g);
  assert.equal(revisions[0]?.origin, "restore");
  assert.deepEqual(revisions[0]?.changes, ["content"]);
  // F, changed since, is decided apart in the same job: it keeps B's edit.
  assert.equal(w.now(f).hash, contentOf("three"));
});

test("FR-126: a file changed after the head the owner saw keeps its newer content, and the restored content is a conflict copy in the same step", () => {
  const { w, f, position, seen } = chosen();
  assert.equal(w.edit(f, "three", w.b).outcome, "committed");
  const newer = w.latest(f);
  const mark = w.h.effects.length;
  done(w.restoreTo(position, seen));
  const job = w.job("restore");
  assert.equal(job.state, "finished");
  assert.equal(w.latest(f), newer, "B's edit stays F's current revision");
  assert.deepEqual(w.now(f), { hash: contentOf("three"), path: "f.md", state: "live" });
  const revisions = written(w, [f]);
  assert.equal(revisions.length, 1, "one revision, on the copy");
  const copy = revisions[0] as Revision;
  assert.notEqual(copy.fileId, f);
  assert.equal(copy.contentHash, contentOf("one"));
  assert.equal(copy.origin, "restore");
  assert.equal(w.file(copy.fileId).conflictCopyOf?.fileId, f);
  assert.equal(w.now(copy.fileId).state, "live");
  const step = commitsSince(w.h, mark).filter((t) =>
    t.revisions?.some((r) => r.revisionId === copy.revisionId),
  );
  assert.equal(step.length, 1);
  assert.equal(step[0]?.jobs?.[0]?.nextFile, f, "the copy commits with the file's step of the job");
  assert.equal(journal(w.h).at(-1)?.kind === "delete", false);
  assert.deepEqual(w.listed(job), []);
});

test("FR-126 near miss: the same edit committed before the head the owner saw is replaced in one revision, with no copy", () => {
  const { w, f, position } = chosen();
  assert.equal(w.edit(f, "three", w.b).outcome, "committed");
  done(w.restoreTo(position, w.head()));
  assert.deepEqual(w.now(f), { hash: contentOf("one"), path: "f.md", state: "live" });
  const revisions = written(w, [f]);
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0]?.fileId, f, "the owner saw that edit and chose to restore over it");
});

test("FR-126: a file deleted after the head the owner saw is revived with the restored content and path", () => {
  const { w, f, position, seen } = chosen();
  assert.equal(w.remove(f).outcome, "committed");
  assert.equal(w.now(f).state, "deleted");
  done(w.restoreTo(position, seen));
  assert.deepEqual(w.now(f), { hash: contentOf("one"), path: "f.md", state: "live" });
  const revisions = written(w, [f]);
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0]?.fileId, f);
  assert.equal(revisions[0]?.state, "live");
  assert.deepEqual(w.listed(w.job("restore")), []);
});

test("FR-126: a file deleted when the owner looked and brought back with new content since keeps that content, and the restored content is a conflict copy", () => {
  const w = new World();
  const f = w.create("f.md", "one");
  const position = w.head();
  w.edit(f, "two");
  assert.equal(w.remove(f).outcome, "committed");
  const seen = w.head();
  // B never saw the delete and edits the file, which revives it (Table E row 2).
  const revived = w.edit(f, "three", w.b);
  assert.equal(revived.outcome, "revived");
  done(w.restoreTo(position, seen));
  assert.equal(w.now(f).hash, contentOf("three"), "the newer content stays");
  const revisions = written(w, [f]);
  assert.equal(revisions.length, 1);
  assert.notEqual(revisions[0]?.fileId, f);
  assert.equal(revisions[0]?.contentHash, contentOf("one"));
});

test("FR-126: a file that already holds the restore-position content gets no revision, whatever changed since the head the owner saw", () => {
  const { w, f, position, seen } = chosen();
  // After the owner looked, B's edit returns F to the content the restore would give it.
  assert.equal(w.edit(f, "one", w.b).outcome, "committed");
  const current = w.latest(f);
  done(w.restoreTo(position, seen));
  assert.equal(w.latest(f), current);
  assert.deepEqual(written(w, [f]), []);
  assert.deepEqual(w.listed(w.job("restore")), []);
});

test("FR-030: a live conflict copy that already holds the restored content is enough, and no second copy is made", () => {
  const { w, f, position, seen } = chosen();
  assert.equal(w.edit(f, "three", w.b).outcome, "committed");
  done(w.restoreTo(position, seen));
  const first = written(w, [f]);
  assert.equal(first.length, 1);
  const copy = first[0]?.fileId as FileId;
  // The owner restores again from the same view: F is still newer, and the copy still holds "one".
  const revisions = journal(w.h).length;
  done(w.restoreTo(position, seen));
  assert.equal(journal(w.h).length, revisions, "the second restore adds no entry for F");
  assert.equal(w.now(f).hash, contentOf("three"));
  assert.equal(w.now(copy).hash, contentOf("one"));
  assert.equal(w.jobs().filter((j) => j.kind === "restore").length, 2);
});

test("section 4.7: a file moved after the head the owner saw keeps its path and is listed", () => {
  const w = new World();
  const x = w.create("a/x.md", "ex");
  const position = w.head();
  w.edit(x, "ex two");
  const seen = w.head();
  assert.equal(w.move(x, "b/x.md").outcome, "committed");
  done(w.restoreTo(position, seen));
  assert.deepEqual(w.now(x), { hash: contentOf("ex"), path: "b/x.md", state: "live" });
  assert.deepEqual(w.listed(w.job("restore")), [
    { fileId: x, reason: LISTED_REASONS.pathNotRestored },
  ]);
});

test("FR-126: a file created after the head the owner saw stays live and is listed, and one deleted before the undo point is left deleted", () => {
  const { w, f, position, seen } = chosen();
  const late = w.create("late.md", "late");
  const gone = w.create("gone.md", "gone");
  assert.equal(w.remove(gone).outcome, "committed");
  const deletes = w.deletes();
  done(w.restoreTo(position, seen));
  const job = w.job("restore");
  assert.equal(job.state, "finished");
  assert.equal(w.now(late).state, "live");
  assert.equal(w.now(gone).state, "deleted");
  assert.equal(w.now(f).hash, contentOf("one"));
  assert.deepEqual(w.listed(job), [
    { fileId: late, reason: LISTED_REASONS.notLiveAtRestorePosition },
  ]);
  assert.equal(w.deletes(), deletes, "no delete revision (FR-126)");
});

test("FR-126: a whole-vault restore that names no head is refused and changes nothing", () => {
  const { w, f, position } = chosen();
  const entries = journal(w.h).length;
  assert.deepEqual(w.owner("restore-vault", `${position}`), {
    kind: "refused",
    reason: "head-required",
  });
  assert.deepEqual(w.owner("restore-vault", `${position}`, null), {
    kind: "refused",
    reason: "head-required",
  });
  assert.deepEqual(w.jobs(), []);
  assert.deepEqual(w.undoPoints(), []);
  assert.equal(journal(w.h).length, entries);
  assert.equal(w.now(f).hash, contentOf("two"), "the core never fills the head in from its facts");
});

test("FR-126: a head the vault has not reached, or one before the restore position, is refused and changes nothing", () => {
  const { w, position } = chosen();
  const head = w.head();
  assert.deepEqual(w.restoreTo(position, toSeq(head + 1n)), {
    kind: "refused",
    reason: "unknown-target",
    detail: "seen-head",
  });
  assert.deepEqual(w.restoreTo(position, toSeq(position - 1n)), {
    kind: "refused",
    reason: "unknown-target",
    detail: "seen-head",
  });
  assert.deepEqual(w.jobs(), []);
  assert.deepEqual(w.undoPoints(), []);
});
