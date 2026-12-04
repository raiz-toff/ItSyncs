/** Undoing a whole-vault restore (machine-interface section 4.7, data-model 2.16 and 6, FR-128). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type FileId, type Seq, toSeq } from "@obsidockd/protocol";
import { jobOperationId, LISTED_REASONS, undoCopyOperationId } from "#src/vault-restore.js";
import { commitsSince, done, journal } from "./support/lane.js";
import { E1, VAULT } from "./support/requests.js";
import { contentOf, crashBefore, World } from "./support/vault-jobs.js";

/** F changed after `position`, then the vault restored to `position`. */
function restored(): { w: World; f: FileId; position: Seq } {
  const w = new World();
  const f = w.create("f.md", "one");
  const position = w.head();
  w.edit(f, "two");
  done(w.restoreTo(position));
  assert.equal(w.now(f).hash, contentOf("one"));
  return { w, f, position };
}

function undo(w: World) {
  const point = w.undoPoints()[0];
  assert.ok(point !== undefined, "an undo point exists");
  return w.owner("undo-vault-restore", point.undoPointId);
}

test("SP-320: an undo returns every changed file to its undo-point content and path by new revisions, rewrites nothing and keeps the epoch", () => {
  const w = new World();
  const f = w.create("a/f.md", "one");
  const x = w.create("a/x.md", "ex");
  const position = w.head();
  w.edit(f, "two");
  w.move(x, "b/x.md");
  done(w.restoreTo(position));
  assert.equal(w.now(x).path, "a/x.md");
  const before = journal(w.h);
  const deletes = w.deletes();
  assert.deepEqual(done(undo(w)), { kind: "done", outcome: null, result: {} });
  const job = w.job("undo");
  assert.equal(job.state, "finished");
  assert.deepEqual(w.now(f), { hash: contentOf("two"), path: "a/f.md", state: "live" });
  assert.deepEqual(w.now(x), { hash: contentOf("ex"), path: "b/x.md", state: "live" });
  for (const file of [f, x]) {
    const written = w.jobRevisions(job, [file]);
    assert.equal(written.length, 1, "one undo revision");
    assert.equal(written[0]?.origin, "restore");
  }
  const after = journal(w.h);
  assert.deepEqual(after.slice(0, before.length), before, "earlier entries are unchanged");
  assert.equal(w.h.store.loadBoot().meta.currentEpoch, E1, "the epoch stays E1");
  assert.equal(w.deletes(), deletes, "no delete revision");
  assert.equal(w.undoPoints().length, 1, "the undo point stays until the owner deletes it");
});

test("SP-321: a file created after the restore finished stays live, is listed, and no delete revision exists", () => {
  const { w, f } = restored();
  const h2 = w.create("h.md", "aitch");
  const deletes = w.deletes();
  done(undo(w));
  const job = w.job("undo");
  assert.equal(w.now(h2).state, "live");
  assert.deepEqual(w.listed(job), [{ fileId: h2, reason: LISTED_REASONS.notLiveAtUndoPoint }]);
  assert.equal(w.deletes(), deletes);
  assert.equal(w.now(f).hash, contentOf("two"));
});

test("SP-322, SP-339: content matching neither side is kept as a conflict copy in the same commit, under its own operation ID", () => {
  const { w, f } = restored();
  w.edit(f, "nine", w.b);
  const mark = w.h.effects.length;
  done(undo(w));
  const job = w.job("undo");
  assert.deepEqual(w.now(f), { hash: contentOf("two"), path: "f.md", state: "live" });
  const copies = w.undoCopies(job, [f]);
  assert.equal(copies.length, 1, "one conflict copy");
  const copy = copies[0];
  assert.equal(copy?.contentHash, contentOf("nine"), "C9 stays reachable");
  assert.equal(w.file(copy?.fileId as FileId).conflictCopyOf?.fileId, f);
  const written = w.jobRevisions(job, [f]);
  assert.equal(written.length, 1);
  const commit = commitsSince(w.h, mark).find((t) =>
    (t.revisions ?? []).some((r) => r.revisionId === copy?.revisionId),
  );
  assert.deepEqual(
    commit?.revisions?.map((r) => r.revisionId).sort(),
    [copy?.revisionId, written[0]?.revisionId].sort(),
    "the copy and the replacing revision commit in one atomic step",
  );
  assert.equal(copy?.operationId, undoCopyOperationId(job.jobId, f));
  assert.equal(written[0]?.operationId, jobOperationId(job.jobId, f));
  assert.notEqual(copy?.operationId, written[0]?.operationId, "two different operation IDs");
  // The copy is the undo's own work, so it is not listed for review.
  assert.deepEqual(w.listed(job), []);
});

test("FR-128: content equal to the restore-position content is replaced with no conflict copy", () => {
  const { w, f } = restored();
  done(undo(w));
  const job = w.job("undo");
  assert.deepEqual(w.undoCopies(job, [f]), []);
  assert.equal(w.now(f).hash, contentOf("two"));
});

test("SP-334: a file the restore did not change keeps a later edit and gets no conflict copy", () => {
  const w = new World();
  const f = w.create("f.md", "one");
  const g = w.create("g.md", "gee");
  const position = w.head();
  w.edit(f, "two");
  done(w.restoreTo(position));
  w.edit(g, "nine", w.b);
  done(undo(w));
  const job = w.job("undo");
  assert.equal(w.now(g).hash, contentOf("nine"));
  assert.deepEqual(w.jobRevisions(job, [g]), []);
  assert.deepEqual(w.undoCopies(job, [g]), []);
});

test("SP-337: a file returned to its undo-point content and then deleted comes back live with that content and path", () => {
  const { w, f } = restored();
  w.edit(f, "two");
  w.remove(f);
  const deletes = w.deletes();
  done(undo(w));
  assert.deepEqual(w.now(f), { hash: contentOf("two"), path: "f.md", state: "live" });
  assert.equal(w.deletes(), deletes);
});

test("SP-333: undoing a restore that moved a renamed folder's file puts it back at its later path", () => {
  const w = new World();
  const x = w.create("a/x.md", "ex");
  const position = w.head();
  w.move(x, "b/x.md");
  done(w.restoreTo(position));
  assert.equal(w.now(x).path, "a/x.md");
  done(undo(w));
  assert.equal(w.now(x).path, "b/x.md");
  assert.equal(w.h.store.userRead(VAULT, "b/x.md" as never) !== null, true);
});

test("SP-342: a file moved after the restore keeps its path, is listed, and gets no revision", () => {
  const w = new World();
  const x = w.create("b/x.md", "ex");
  const position = w.head();
  w.move(x, "a/x.md");
  done(w.restoreTo(position));
  assert.equal(w.now(x).path, "b/x.md");
  w.move(x, "c/x.md");
  done(undo(w));
  const job = w.job("undo");
  assert.equal(w.now(x).path, "c/x.md");
  assert.deepEqual(w.jobRevisions(job, [x]), []);
  assert.deepEqual(w.listed(job), [{ fileId: x, reason: LISTED_REASONS.pathNotRestored }]);
});

test("SP-323: an undo that crashed after 2 of 5 files finishes with exactly one undo revision per file", () => {
  const w = new World();
  const files = ["a.md", "b.md", "c.md", "d.md", "e.md"].map((n) => w.create(n, `${n} one`));
  const position = w.head();
  for (const file of files) w.edit(file, `${file} two`);
  done(w.restoreTo(position));
  const point = w.undoPoints()[0];
  let fileCommits = 0;
  crashBefore(
    w,
    (t) => {
      const job = t.jobs?.[0];
      return job?.kind === "undo" && job.nextFile !== null && ++fileCommits === 3;
    },
    () => w.owner("undo-vault-restore", point?.undoPointId ?? null),
  );
  const job = w.job("undo");
  assert.equal(job.state, "finished");
  for (const file of files) {
    assert.equal(w.jobRevisions(job, [file]).length, 1, `one undo revision for ${file}`);
    assert.equal(w.now(file).hash, contentOf(`${file} two`));
  }
});

test("SP-326: an undo point whose position is no longer in the history is refused with the reason, and stays", () => {
  const { w, f } = restored();
  const point = w.undoPoints()[0];
  assert.ok(point !== undefined);
  // A server restore replaced the history at that position: its record now carries another check.
  const head = w.head();
  const other = w.h.store.readOpFacts({
    vault: VAULT,
    operationId: "AAAAAAAAAAAAAAAAAAAAAA" as never,
    file: null,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
    positions: [head],
  }).positionRecords?.[0];
  assert.ok(other !== undefined && other.check !== point.position.check);
  const replaced = w.h.store.commit({
    vault: VAULT,
    expect: { head, files: [] },
    position: { vaultId: VAULT, seq: point.position.seq, check: other.check },
  });
  assert.equal(typeof replaced, "object");
  const entries = journal(w.h).length;
  assert.deepEqual(undo(w), {
    kind: "refused",
    reason: "not-in-history",
    detail: point.undoPointId,
  });
  assert.equal(journal(w.h).length, entries, "no revision");
  assert.deepEqual(
    w.jobs().map((j) => j.kind),
    ["restore"],
  );
  assert.equal(w.undoPoints().length, 1, "the undo point stays");
  assert.equal(w.now(f).hash, contentOf("one"));
});

test("section 4.7: an undo of an unknown undo point, or while a job is unfinished, is refused", () => {
  const { w } = restored();
  assert.deepEqual(w.owner("undo-vault-restore", "no-such-point"), {
    kind: "refused",
    reason: "unknown-target",
  });
  const point = w.undoPoints()[0];
  const original = w.h.perform.bind(w.h);
  let asked = false;
  w.h.perform = (effect) => {
    if (!asked && effect.kind === "commit" && effect.transaction.jobs?.[0]?.kind === "undo") {
      asked = true;
      w.h.step({
        kind: "owner-action",
        correlation: "second-undo",
        action: { action: "undo-vault-restore", vault: VAULT, target: point?.undoPointId ?? null },
      });
    }
    return original(effect);
  };
  done(undo(w));
  w.h.perform = original;
  const second = w.h.sent.find((m) => m.to === "initiator" && m.correlation === "second-undo");
  assert.deepEqual(second?.to === "initiator" ? second.result : null, {
    kind: "refused",
    reason: "job-running",
  });
  assert.equal(w.jobs().filter((j) => j.kind === "undo").length, 1);
});

test("FR-128: the undo's revisions are new revisions, so the restore's revisions stay in the history", () => {
  const { w, f, position } = restored();
  const restoreJob = w.job("restore");
  const restoredRevision = w.jobRevisions(restoreJob, [f])[0];
  done(undo(w));
  assert.ok(restoredRevision !== undefined);
  assert.equal(w.revision(restoredRevision.revisionId).contentHash, contentOf("one"));
  assert.ok(toSeq(position) < w.head());
});
