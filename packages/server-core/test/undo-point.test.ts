/** Undo point protection and deletion (machine-interface section 4.7, data-model 2.15, FR-129). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type FileId, toSeq } from "@obsidockd/protocol";
import type { ServerEffect } from "#src/effects.js";
import { commitsSince, done, facts, journal } from "./support/lane.js";
import { VAULT } from "./support/requests.js";
import { contentOf, World } from "./support/vault-jobs.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** F held "two" when the restore to "one" started, so only the undo point protects "two". */
function restored(): { w: World; f: FileId } {
  const w = new World();
  const f = w.create("f.md", "one");
  const position = w.head();
  w.edit(f, "two");
  done(w.restoreTo(position));
  // The retention floor passes the undo point's position.
  w.h.store.setRetentionFloor(VAULT, toSeq(w.head() + 1n));
  return { w, f };
}

function pointId(w: World): string {
  const point = w.undoPoints()[0];
  assert.ok(point !== undefined, "an undo point exists");
  return point.undoPointId;
}

test("SP-324: past the floor, at the quota and 365 days on, every revision the undo point needs stays readable and the undo succeeds", () => {
  const { w, f } = restored();
  const id = pointId(w);
  const position = w.undoPoints()[0]?.position.seq ?? toSeq(0n);
  w.h.store.setQuota(VAULT, 1);
  w.h.advanceClock(365 * DAY_MS);
  w.h.step({ kind: "timer", purpose: "retention" });
  w.h.pump();
  w.h.store.prunePositionsBelow(VAULT, toSeq(w.head() + 1n));
  assert.equal(w.h.store.releaseContent(VAULT, contentOf("two")), false, "still protected");
  assert.equal(w.h.store.contentHeld(VAULT, contentOf("two")), true, "still readable");
  assert.equal(
    facts(w.h, { positions: [position] }).positionRecords?.length,
    1,
    "its position record is kept",
  );
  assert.deepEqual(
    w.undoPoints().map((p) => p.undoPointId),
    [id],
    "no automatic expiry",
  );
  done(w.owner("undo-vault-restore", id));
  assert.ok(
    w.h.alerts().some((a) => a.kind === "quota" && a.vault === VAULT),
    "the owner is alerted about the quota",
  );
  assert.equal(w.job("undo").state, "finished");
  assert.equal(w.now(f).hash, contentOf("two"), "the undo still succeeds");
  assert.equal(w.undoPoints().length, 1, "reaching the quota removed nothing");
});

test("SP-325: deleting an undo point changes no live file, adds no entry, ends its protection, and a later undo is refused", () => {
  const { w, f } = restored();
  const id = pointId(w);
  assert.equal(w.h.store.releaseContent(VAULT, contentOf("two")), false);
  const entries = journal(w.h);
  const head = w.head();
  const deletes = w.deletes();
  const mark = w.h.effects.length;
  assert.deepEqual(done(w.owner("delete-undo-point", id)), {
    kind: "done",
    outcome: null,
    result: {},
  });
  const commits = commitsSince(w.h, mark);
  assert.equal(commits.length, 1, "one commit");
  assert.deepEqual(commits[0]?.removeUndoPoints, [id]);
  assert.equal(commits[0]?.entry, undefined, "no journal entry");
  assert.equal(commits[0]?.revisions, undefined, "no revision");
  assert.equal(w.head(), head);
  assert.deepEqual(journal(w.h), entries);
  assert.equal(w.deletes(), deletes, "no delete revision");
  assert.deepEqual(w.now(f), { hash: contentOf("one"), path: "f.md", state: "live" });
  assert.deepEqual(w.undoPoints(), []);
  assert.equal(w.h.store.releaseContent(VAULT, contentOf("two")), true, "protection ended");
  assert.deepEqual(w.owner("undo-vault-restore", id), {
    kind: "refused",
    reason: "unknown-target",
  });
});

test("SP-335: deleting the undo point of an undo that has finished 2 of 5 files is refused, and the undo finishes", () => {
  const w = new World();
  const files = ["a.md", "b.md", "c.md", "d.md", "e.md"].map((n) => w.create(n, `${n} one`));
  const position = w.head();
  for (const file of files) w.edit(file, `${file} two`);
  done(w.restoreTo(position));
  const id = pointId(w);
  const original = w.h.perform.bind(w.h);
  let fileCommits = 0;
  w.h.perform = (effect: ServerEffect) => {
    const job = effect.kind === "commit" ? effect.transaction.jobs?.[0] : undefined;
    if (job?.kind === "undo" && job.nextFile !== null && ++fileCommits === 2) {
      w.h.step({
        kind: "owner-action",
        correlation: "delete-during-undo",
        action: { action: "delete-undo-point", vault: VAULT, target: id },
      });
    }
    return original(effect);
  };
  done(w.owner("undo-vault-restore", id));
  w.h.perform = original;
  const answer = w.h.sent.find(
    (m) => m.to === "initiator" && m.correlation === "delete-during-undo",
  );
  assert.deepEqual(answer?.to === "initiator" ? answer.result : null, {
    kind: "refused",
    reason: "undo-point-in-use",
    detail: w.job("undo").jobId,
  });
  assert.deepEqual(
    w.undoPoints().map((p) => p.undoPointId),
    [id],
    "the undo point stays",
  );
  const job = w.job("undo");
  assert.equal(job.state, "finished", "the undo finishes");
  for (const file of files) assert.equal(w.now(file).hash, contentOf(`${file} two`));
});

test("FR-129: deleting the undo point of an unfinished restore is refused and changes nothing", () => {
  const w = new World();
  const f = w.create("f.md", "one");
  const position = w.head();
  w.edit(f, "two");
  const original = w.h.perform.bind(w.h);
  let sent = false;
  w.h.perform = (effect: ServerEffect) => {
    if (!sent && effect.kind === "commit" && effect.transaction.undoPoints !== undefined) {
      sent = true;
      const point = effect.transaction.undoPoints[0];
      w.h.step({
        kind: "owner-action",
        correlation: "delete-during-restore",
        action: { action: "delete-undo-point", vault: VAULT, target: point?.undoPointId ?? null },
      });
    }
    return original(effect);
  };
  done(w.restoreTo(position));
  w.h.perform = original;
  const answer = w.h.sent.find(
    (m) => m.to === "initiator" && m.correlation === "delete-during-restore",
  );
  assert.equal(answer?.to === "initiator" ? answer.result.kind : null, "refused");
  assert.equal(
    answer?.to === "initiator" && answer.result.kind === "refused" ? answer.result.reason : null,
    "undo-point-in-use",
  );
  assert.equal(w.undoPoints().length, 1);
  assert.equal(w.job("restore").state, "finished");
});

test("FR-129: deleting an unknown undo point is refused and commits nothing", () => {
  const { w } = restored();
  const mark = w.h.effects.length;
  assert.deepEqual(w.owner("delete-undo-point", "no-such-point"), {
    kind: "refused",
    reason: "unknown-target",
  });
  assert.deepEqual(commitsSince(w.h, mark), []);
  assert.equal(w.undoPoints().length, 1);
});

test("FR-129: the undo point survives restarts with no automatic expiry", () => {
  const { w } = restored();
  const id = pointId(w);
  w.h.advanceClock(400 * DAY_MS);
  w.h.restart();
  assert.deepEqual(
    w.undoPoints().map((p) => p.undoPointId),
    [id],
  );
  assert.equal(w.h.store.releaseContent(VAULT, contentOf("two")), false);
});
