/** Whole-vault restore (machine-interface section 4.7, data-model 2.15 and 2.16, FR-126, FR-127). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type FileId, toSeq } from "@obsidockd/protocol";
import type { ServerEffect } from "#src/effects.js";
import { jobOperationId, LISTED_REASONS } from "#src/vault-restore.js";
import { commitsSince, done, facts } from "./support/lane.js";
import { VAULT } from "./support/requests.js";
import { contentOf, crashBefore, World } from "./support/vault-jobs.js";

const isFileCommit = (t: { jobs?: readonly { nextFile: string | null; state: string }[] }) =>
  t.jobs?.[0]?.state === "running" && t.jobs[0].nextFile !== null;

test("FR-127: one commit writes the job and the undo point at the head, before any file changes", () => {
  const w = new World();
  const f = w.create("f.md", "one");
  const position = w.head();
  w.edit(f, "two");
  const head = w.head();
  const mark = w.h.effects.length;
  assert.deepEqual(done(w.restoreTo(position)), { kind: "done", outcome: null, result: {} });
  const commits = commitsSince(w.h, mark);
  const start = commits[0];
  assert.equal(start?.entry, undefined, "the start commit adds no journal entry");
  assert.equal(start?.undoPoints?.length, 1);
  assert.equal(start?.jobs?.length, 1);
  const point = start?.undoPoints?.[0];
  const job = start?.jobs?.[0];
  assert.equal(point?.position.seq, head, "the undo point captures the head");
  assert.equal(point?.restorePosition.seq, position);
  assert.equal(point?.restoreJobId, job?.jobId);
  assert.equal(job?.kind, "restore");
  assert.equal(job?.state, "running");
  assert.equal(job?.nextFile, null);
  assert.deepEqual(job?.listed, []);
  const firstRevision = commits.findIndex((t) => (t.revisions?.length ?? 0) > 0);
  assert.ok(firstRevision > 0, "every restored revision follows the start commit");
});

test("FR-126: a changed file returns to its content in one restore revision with a derived operation ID and no operation record", () => {
  const w = new World();
  const f = w.create("f.md", "one");
  const position = w.head();
  w.edit(f, "two");
  w.edit(f, "three");
  done(w.restoreTo(position));
  const job = w.job("restore");
  assert.equal(job.state, "finished");
  assert.equal(job.nextFile, f);
  assert.deepEqual(w.now(f), { hash: contentOf("one"), path: "f.md", state: "live" });
  const written = w.jobRevisions(job, [f]);
  assert.equal(written.length, 1, "exactly one restore revision");
  assert.equal(written[0]?.origin, "restore");
  assert.equal(written[0]?.operationId, jobOperationId(job.jobId, f));
  assert.deepEqual(written[0]?.changes, ["content"]);
  const entry = facts(w.h, { operationId: jobOperationId(job.jobId, f) });
  assert.equal(
    entry.operation,
    null,
    "an owner action commits no operation record (data-model 2.8)",
  );
  const bytes = w.h.store.userRead(VAULT, "f.md" as never);
  assert.equal(
    Buffer.from(bytes ?? new Uint8Array()).toString(),
    "one",
    "the plain file is written",
  );
});

test("FR-126 row 2: a file whose content and path equal the restore position gets no revision", () => {
  const w = new World();
  const f = w.create("f.md", "one");
  const position = w.head();
  const g = w.create("g.md", "gee");
  w.remove(g);
  done(w.restoreTo(position));
  const job = w.job("restore");
  assert.deepEqual(w.jobRevisions(job, [f]), []);
  assert.equal(job.state, "finished");
});

test("SP-316: a file created after the restore position stays live, is listed, and no delete revision exists", () => {
  const w = new World();
  const f = w.create("f.md", "one");
  const position = w.head();
  const g = w.create("g.md", "gee");
  w.edit(f, "two");
  const deletes = w.deletes();
  done(w.restoreTo(position));
  const job = w.job("restore");
  assert.equal(w.now(g).state, "live");
  assert.deepEqual(w.listed(job), [{ fileId: g, reason: LISTED_REASONS.notLiveAtRestorePosition }]);
  assert.equal(w.deletes(), deletes, "no delete revision");
  assert.deepEqual(w.jobRevisions(job, [g]), []);
});

test("FR-126: a file deleted since the restore position comes back with its content and path", () => {
  const w = new World();
  const f = w.create("notes/f.md", "one");
  const position = w.head();
  w.edit(f, "two");
  w.remove(f);
  done(w.restoreTo(position));
  const job = w.job("restore");
  assert.deepEqual(w.now(f), { hash: contentOf("one"), path: "notes/f.md", state: "live" });
  const written = w.jobRevisions(job, [f]);
  assert.equal(written.length, 1);
  assert.equal(written[0]?.state, "live");
  assert.deepEqual(w.listed(job), []);
});

test("SP-333: a file whose folder was renamed returns to its earlier path", () => {
  const w = new World();
  const x = w.create("a/x.md", "ex");
  const position = w.head();
  w.move(x, "b/x.md");
  done(w.restoreTo(position));
  const job = w.job("restore");
  assert.deepEqual(w.now(x), { hash: contentOf("ex"), path: "a/x.md", state: "live" });
  const written = w.jobRevisions(job, [x]);
  assert.equal(written.length, 1);
  assert.deepEqual(written[0]?.changes, ["path"], "the content did not change");
  assert.equal(w.h.store.userRead(VAULT, "a/x.md" as never) !== null, true);
  assert.equal(w.h.store.userRead(VAULT, "b/x.md" as never), null);
});

test("section 4.7: a file whose earlier path another live file holds keeps its path and is listed", () => {
  const w = new World();
  const x = w.create("a/x.md", "ex");
  const position = w.head();
  w.move(x, "b/x.md");
  w.edit(x, "ex two");
  const y = w.create("a/x.md", "why");
  done(w.restoreTo(position));
  const job = w.job("restore");
  assert.deepEqual(w.now(x), { hash: contentOf("ex"), path: "b/x.md", state: "live" });
  assert.deepEqual(w.now(y).path, "a/x.md");
  assert.deepEqual(
    w.listed(job).filter((l) => l.fileId === x),
    [{ fileId: x, reason: LISTED_REASONS.pathNotRestored }],
  );
});

test("FR-133, Table E row 2 (seed 2053): a deleted file whose earlier path and last path other live files hold comes back at a conflict-copy path", () => {
  const w = new World();
  const x = w.create("a/x.md", "ex");
  const position = w.head();
  w.move(x, "b/x.md");
  w.edit(x, "ex two");
  w.remove(x);
  const y = w.create("a/x.md", "why");
  const z = w.create("b/x.md", "zed");
  done(w.restoreTo(position));
  const job = w.job("restore");
  const back = w.now(x);
  assert.equal(back.state, "live");
  assert.equal(back.hash, contentOf("ex"));
  assert.notEqual(back.path, "a/x.md");
  assert.notEqual(back.path, "b/x.md");
  assert.deepEqual(w.now(y), { hash: contentOf("why"), path: "a/x.md", state: "live" });
  assert.deepEqual(w.now(z), { hash: contentOf("zed"), path: "b/x.md", state: "live" });
  assert.deepEqual(
    w.listed(job).filter((l) => l.fileId === x),
    [{ fileId: x, reason: LISTED_REASONS.pathNotRestored }],
  );
});

test("section 4.7 near miss: a deleted file whose earlier path is taken and whose last path is free comes back at its last path", () => {
  const w = new World();
  const x = w.create("a/x.md", "ex");
  const position = w.head();
  w.move(x, "b/x.md");
  w.edit(x, "ex two");
  w.remove(x);
  w.create("a/x.md", "why");
  done(w.restoreTo(position));
  assert.deepEqual(w.now(x), { hash: contentOf("ex"), path: "b/x.md", state: "live" });
});

test("SP-348: content retention removed keeps the live file's content, lists it with the reason, and the job finishes", () => {
  const w = new World();
  const f = w.create("f.md", "old");
  const g = w.create("g.md", "gee");
  const position = w.head();
  w.edit(f, "new");
  w.edit(g, "gee two");
  w.remove(g);
  // Retention passes the position and removes the content F and G held there.
  w.h.store.setRetentionFloor(VAULT, toSeq(w.head() + 1n));
  assert.equal(w.h.store.releaseContent(VAULT, contentOf("old")), true);
  assert.equal(w.h.store.releaseContent(VAULT, contentOf("gee")), true);
  const deletes = w.deletes();
  done(w.restoreTo(position));
  const job = w.job("restore");
  assert.equal(job.state, "finished");
  assert.deepEqual(w.now(f), { hash: contentOf("new"), path: "f.md", state: "live" });
  assert.equal(w.now(g).state, "deleted", "a deleted file stays deleted");
  assert.deepEqual(w.jobRevisions(job, [f, g]), [], "neither gets a revision");
  assert.deepEqual(
    [...w.listed(job)].sort((p, q) => (p.fileId < q.fileId ? -1 : 1)),
    [
      { fileId: f, reason: LISTED_REASONS.contentNotHeld },
      { fileId: g, reason: LISTED_REASONS.contentNotHeld },
    ].sort((p, q) => (p.fileId < q.fileId ? -1 : 1)),
  );
  assert.equal(w.deletes(), deletes);
});

test("section 4.7: content not held still has its path restored, by a revision that changes only the path", () => {
  const w = new World();
  const f = w.create("a/f.md", "old");
  const position = w.head();
  w.edit(f, "new");
  w.move(f, "b/f.md");
  w.h.store.setRetentionFloor(VAULT, toSeq(w.head() + 1n));
  assert.equal(w.h.store.releaseContent(VAULT, contentOf("old")), true);
  done(w.restoreTo(position));
  const job = w.job("restore");
  assert.deepEqual(w.now(f), { hash: contentOf("new"), path: "a/f.md", state: "live" });
  const written = w.jobRevisions(job, [f]);
  assert.equal(written.length, 1);
  assert.deepEqual(written[0]?.changes, ["path"]);
  assert.deepEqual(w.listed(job), [{ fileId: f, reason: LISTED_REASONS.contentNotHeld }]);
});

test("section 4.7: a commit that returns content-gone lists the file and the job moves on", () => {
  const w = new World();
  const f = w.create("f.md", "old");
  const position = w.head();
  w.edit(f, "new");
  w.h.store.setRetentionFloor(VAULT, toSeq(w.head() + 1n));
  // The content goes between the read and the commit, as retention running beside the lane would.
  const original = w.h.perform.bind(w.h);
  w.h.perform = (effect: ServerEffect) => {
    if (effect.kind === "commit" && (effect.transaction.revisions?.length ?? 0) > 0) {
      w.h.store.releaseContent(VAULT, contentOf("old"));
    }
    return original(effect);
  };
  done(w.restoreTo(position));
  w.h.perform = original;
  const job = w.job("restore");
  assert.equal(job.state, "finished");
  assert.equal(job.nextFile, f);
  assert.deepEqual(w.now(f), { hash: contentOf("new"), path: "f.md", state: "live" });
  assert.deepEqual(w.listed(job), [{ fileId: f, reason: LISTED_REASONS.contentNotHeld }]);
});

test("SP-319: an edit acknowledged before the restore reaches F stays current, and the restored content is a conflict copy", () => {
  const w = new World();
  const f = w.create("f.md", "one");
  const position = w.head();
  w.edit(f, "two");
  // B's edit lands in the lane while the restore's start commit is in flight, so it runs first.
  const original = w.h.perform.bind(w.h);
  let sent = false;
  w.h.perform = (effect: ServerEffect) => {
    if (!sent && effect.kind === "commit" && effect.transaction.undoPoints !== undefined) {
      sent = true;
      const body = w.b.pushBody([
        {
          operationId: w.nextOp(),
          envelope: null,
          kind: "edit",
          file: f,
          base: { revision: w.latest(f), epoch: w.b.epoch },
          content: { hash: w.h.hold(Buffer.from("five")), size: 4 },
        },
      ]);
      w.h.step({ kind: "request", connection: "b-edit", token: w.b.token, body });
    }
    return original(effect);
  };
  done(w.restoreTo(position));
  w.h.perform = original;
  const r5 = w.revision(w.latest(f));
  assert.equal(r5.contentHash, contentOf("five"), "R5 stays F's current revision");
  assert.equal(r5.origin, "device");
  const job = w.job("restore");
  const written = w.jobRevisions(job, [f]);
  assert.equal(written.length, 1, "one revision, on the copy");
  const copy = written[0];
  assert.notEqual(copy?.fileId, f);
  assert.equal(copy?.contentHash, contentOf("one"));
  assert.equal(copy?.origin, "restore");
  const copyFile = w.file(copy?.fileId as FileId);
  assert.equal(copyFile.conflictCopyOf?.fileId, f);
});

test("section 4.7: a second restore while one is unfinished is refused", () => {
  const w = new World();
  const f = w.create("f.md", "one");
  const position = w.head();
  w.edit(f, "two");
  const original = w.h.perform.bind(w.h);
  let correlation: string | null = null;
  w.h.perform = (effect: ServerEffect) => {
    if (correlation === null && effect.kind === "commit" && effect.transaction.undoPoints) {
      correlation = "second-restore";
      w.h.step({
        kind: "owner-action",
        correlation,
        action: { action: "restore-vault", vault: VAULT, target: `${position}`, head: w.head() },
      });
    }
    return original(effect);
  };
  done(w.restoreTo(position));
  w.h.perform = original;
  const second = w.h.sent.find((m) => m.to === "initiator" && m.correlation === "second-restore");
  assert.deepEqual(second?.to === "initiator" ? second.result : null, {
    kind: "refused",
    reason: "job-running",
  });
  assert.equal(w.jobs().length, 1);
  assert.equal(w.undoPoints().length, 1);
});

test("section 4.7: a restore position after the head, or not in the history, is refused and changes nothing", () => {
  const w = new World();
  const f = w.create("f.md", "one");
  w.edit(f, "two");
  const head = w.head();
  assert.deepEqual(w.restoreTo(toSeq(head + 5n)), {
    kind: "refused",
    reason: "unknown-target",
    detail: "restore-position",
  });
  assert.deepEqual(w.owner("restore-vault", "not-a-seq", head), {
    kind: "refused",
    reason: "unknown-target",
    detail: "restore-position",
  });
  // The start of a run leaves a gap of sequences no entry ever used (FR-115).
  const unused = toSeq(head - 2n);
  assert.ok(unused > 0n);
  assert.deepEqual(facts(w.h, { positions: [unused] }).positionRecords, []);
  assert.deepEqual(w.restoreTo(unused), {
    kind: "refused",
    reason: "not-in-history",
    detail: "restore-position",
  });
  assert.deepEqual(w.jobs(), []);
  assert.deepEqual(w.undoPoints(), []);
});

/** Five changed files and one created after the position, ready to restore. */
function fiveChanged(w: World): { files: FileId[]; created: FileId; position: bigint } {
  const files = ["a.md", "b.md", "c.md", "d.md", "e.md"].map((name) =>
    w.create(name, `${name} one`),
  );
  const position = w.head();
  for (const file of files) w.edit(file, `${file} two`);
  const created = w.create("new.md", "brand new");
  return { files, created, position };
}

function outcome(w: World, files: readonly FileId[]) {
  return files.map((file) => w.now(file));
}

test("SP-317, SP-336: a restore that crashed after 2 of 5 files finishes with one revision per file and the same list as a run with no crash", () => {
  const twin = new World();
  const plain = fiveChanged(twin);
  done(twin.restoreTo(toSeq(plain.position)));
  const expected = twin.job("restore");

  const w = new World();
  const { files, created, position } = fiveChanged(w);
  const head = w.head();
  let fileCommits = 0;
  crashBefore(
    w,
    (t) => isFileCommit(t) && ++fileCommits === 3,
    () => w.restoreTo(toSeq(position)),
  );
  const job = w.job("restore");
  assert.equal(job.state, "finished", "the restore finished after the restart");
  for (const file of files) {
    assert.equal(w.jobRevisions(job, [file]).length, 1, `one restore revision for ${file}`);
  }
  assert.deepEqual(outcome(w, files), outcome(twin, plain.files), "the same contents and paths");
  assert.deepEqual(w.listed(job), twin.listed(expected), "the same list");
  assert.deepEqual(w.listed(job), [
    { fileId: created, reason: LISTED_REASONS.notLiveAtRestorePosition },
  ]);
  const points = w.undoPoints();
  assert.equal(points.length, 1);
  assert.equal(points[0]?.position.seq, head, "the undo point still describes the state before");
});

test("SP-336: a restore that listed G and crashed before its next file keeps G listed and matches a run with no crash", () => {
  const twin = new World();
  const plain = fiveChanged(twin);
  done(twin.restoreTo(toSeq(plain.position)));
  const expected = twin.job("restore");

  const w = new World();
  const { files, created, position } = fiveChanged(w);
  let listedSeen = false;
  crashBefore(
    w,
    (t) => {
      // The next commit of the job after G was listed: its next file, or its finish.
      if (t.jobs === undefined) return false;
      if (listedSeen) return true;
      listedSeen = (t.jobs?.[0]?.listed ?? []).some((l) => l.fileId === created);
      return false;
    },
    () => w.restoreTo(toSeq(position)),
  );
  const job = w.job("restore");
  assert.equal(job.state, "finished");
  assert.deepEqual(w.listed(job), twin.listed(expected));
  assert.deepEqual(outcome(w, files), outcome(twin, plain.files));
});

test("SP-318: a crash before the undo point flushed leaves no undo point and no restored file", () => {
  const w = new World();
  const f = w.create("f.md", "one");
  const position = w.head();
  w.edit(f, "two");
  crashBefore(
    w,
    (t) => t.undoPoints !== undefined,
    () => w.restoreTo(position),
  );
  assert.deepEqual(w.undoPoints(), []);
  assert.deepEqual(w.jobs(), []);
  assert.equal(w.now(f).hash, contentOf("two"));
});

test("SP-318: a crash after the undo point flushed and before the first file finishes the restore at restart", () => {
  const w = new World();
  const f = w.create("f.md", "one");
  const position = w.head();
  w.edit(f, "two");
  crashBefore(
    w,
    (t) => isFileCommit(t),
    () => w.restoreTo(position),
  );
  assert.equal(w.undoPoints().length, 1, "the undo point exists");
  const job = w.job("restore");
  assert.equal(job.state, "finished", "the restore finished");
  assert.equal(w.now(f).hash, contentOf("one"));
  assert.equal(w.jobRevisions(job, [f]).length, 1);
});

test("section 4.7: other lane inputs run between the files of a job", () => {
  const w = new World();
  const files = ["a.md", "b.md", "c.md"].map((name) => w.create(name, `${name} one`));
  const position = w.head();
  for (const file of files) w.edit(file, `${file} two`);
  const original = w.h.perform.bind(w.h);
  let fileCommits = 0;
  let pulled = false;
  w.h.perform = (effect: ServerEffect) => {
    if (effect.kind === "commit" && isFileCommit(effect.transaction)) {
      fileCommits++;
      if (fileCommits === 1 && !pulled) {
        pulled = true;
        w.h.step({ kind: "request", connection: "a-pull", token: w.a.token, body: w.a.pullBody() });
      }
    }
    return original(effect);
  };
  done(w.restoreTo(position));
  w.h.perform = original;
  const order = w.h.effects
    .filter(
      (e) =>
        (e.kind === "commit" && isFileCommit(e.transaction)) ||
        (e.kind === "send" && e.message.to === "connection" && e.message.connection === "a-pull"),
    )
    .map((e) => e.kind);
  assert.deepEqual(order, ["commit", "send", "commit", "commit"]);
});
