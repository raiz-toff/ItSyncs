import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type Operation,
  type OperationId,
  type RevisionId,
  type Seq,
  toSafeCount,
  toSeq,
  utf8Encode,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import type { ServerEffect } from "#src/effects.js";
import { serverMachine } from "#src/machine.js";
import type { PendingPlainChange } from "#src/ports/index.js";
import {
  advanceTimerWork,
  beginTimerWork,
  type PlainRetryJob,
  type RetentionJob,
  runsWhileHeld,
  scheduleTimer,
  type TimerJob,
} from "#src/timer-work.js";
import { type Device, Harness } from "./support/harness.js";
import { createOp, E1, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const at = (path: string) => path as VaultPath;
const V1 = "vault-1" as VaultId;
const V2 = "vault-2" as VaultId;

function change(vault: VaultId, seq: bigint, path: string): PendingPlainChange {
  return {
    vaultId: vault,
    seq: toSeq(seq),
    fileId: "AAAAAAAAAAAAAAAAAAAAAA" as FileId,
    ordinal: toSafeCount(0),
    action: "write",
    fromPath: null,
    toPath: at(path),
    contentHash: "sha256-unused" as never,
    state: "pending",
    preservedDiskHashes: [],
  };
}

// The pure lane work.

test("section 4.3: only device-state evaluation runs while the server is held", () => {
  assert.equal(runsWhileHeld("device-state"), true);
  assert.equal(runsWhileHeld("retention"), false);
  assert.equal(runsWhileHeld("plain-file-retry"), false);
});

test("schedule-timer asks the driver for a later timer input of one purpose", () => {
  assert.deepEqual(scheduleTimer("retention", 3_600_000), {
    kind: "schedule-timer",
    purpose: "retention",
    delayMs: 3_600_000,
  });
});

test("FR-012: retention runs one run-retention per vault, in order, and only then ends", () => {
  const begun = beginTimerWork("retention", [V1, V2]);
  assert.deepEqual(begun.plan, [{ kind: "run-retention", vault: V1 }]);
  assert.equal(begun.rearmRetention, undefined, "not before every vault ran");
  const second = advanceTimerWork(begun.job as TimerJob, "run-retention", null);
  assert.deepEqual(second.plan, [{ kind: "run-retention", vault: V2 }]);
  assert.notEqual(second.job, null);
  const done = advanceTimerWork(second.job as TimerJob, "run-retention", null);
  assert.equal(done.job, null);
  assert.deepEqual(done.plan, []);
  assert.equal(done.rearmRetention, true, "the next retention timer may be requested");
});

test("FR-012: retention with no serving vault runs nothing and ends at once", () => {
  const done = beginTimerWork("retention", []);
  assert.equal(done.job, null);
  assert.deepEqual(done.plan, []);
  assert.equal(done.rearmRetention, true);
});

test("FR-012: retention ignores a result it did not ask for, so it never skips a vault", () => {
  const job: RetentionJob = { job: "retention", vaults: [V1, V2], index: 0 };
  for (const effect of ["read-pending", "commit", "apply-plain-file"]) {
    const same = advanceTimerWork(job, effect, null);
    assert.equal(same.job, job, effect);
    assert.deepEqual(same.plan, [], effect);
  }
});

test("FR-027: the retry reads each vault's pending changes in turn", () => {
  const begun = beginTimerWork("plain-file-retry", [V1, V2]);
  assert.deepEqual(begun.plan, [{ kind: "read-pending", vault: V1 }]);
  const next = advanceTimerWork(begun.job as TimerJob, "read-pending", []);
  assert.deepEqual(next.plan, [{ kind: "read-pending", vault: V2 }], "an empty vault is skipped");
  const done = advanceTimerWork(next.job as TimerJob, "read-pending", []);
  assert.equal(done.job, null);
  assert.equal(done.retryPlainFiles, false, "nothing pending, so no further retry");
});

test("FR-027: the retry with no serving vault asks for no further retry", () => {
  const done = beginTimerWork("plain-file-retry", []);
  assert.equal(done.job, null);
  assert.deepEqual(done.plan, []);
  assert.equal(done.retryPlainFiles, false);
});

test("FR-027: a retried step that fails alerts the owner again, as io, and asks for another retry", () => {
  const begun = beginTimerWork("plain-file-retry", [V1]);
  const run = advanceTimerWork(begun.job as TimerJob, "read-pending", [
    change(V1, 7n, "a.md"),
    change(V1, 8n, "b.md"),
  ]);
  assert.equal(run.plan[0]?.kind, "apply-plain-file");
  const failed = advanceTimerWork(run.job as TimerJob, "apply-plain-file", {
    kind: "failed",
    cause: "io",
  });
  assert.deepEqual(failed.plan[0], {
    kind: "alert",
    alert: { kind: "plain-file-failure", vault: V1, path: "a.md", cause: "io" },
  });
  assert.equal(failed.plan[1]?.kind, "apply-plain-file", "the run goes on to the next step");
  const done = advanceTimerWork(failed.job as TimerJob, "apply-plain-file", { kind: "applied" });
  assert.equal(done.job, null);
  assert.equal(done.retryPlainFiles, true);
});

test("FR-027: a retried step that waits asks for another retry without an alert", () => {
  const begun = beginTimerWork("plain-file-retry", [V1]);
  const run = advanceTimerWork(begun.job as TimerJob, "read-pending", [change(V1, 7n, "a.md")]);
  const done = advanceTimerWork(run.job as TimerJob, "apply-plain-file", { kind: "waiting" });
  assert.equal(done.job, null);
  assert.deepEqual(done.plan, []);
  assert.equal(done.retryPlainFiles, true);
});

test("FR-027: the retry ignores a result it cannot read", () => {
  const reading: PlainRetryJob = {
    job: "plain-retry",
    vaults: [V1],
    index: 0,
    run: null,
    retry: false,
  };
  assert.equal(advanceTimerWork(reading, "read-pending", null).job, reading);
  assert.equal(advanceTimerWork(reading, "run-retention", []).job, reading);
  const run = advanceTimerWork(reading, "read-pending", [change(V1, 7n, "a.md")]);
  const applying = run.job as TimerJob;
  assert.equal(advanceTimerWork(applying, "apply-plain-file", { kind: "lost" }).job, applying);
  assert.equal(advanceTimerWork(applying, "read-pending", []).job, applying);
});

// Through the machine.

function timers(h: Harness, purpose: string): number[] {
  return h.timers.filter((t) => t.purpose === purpose).map((t) => t.delayMs);
}

function fire(h: Harness, purpose: "retention" | "plain-file-retry"): ServerEffect[] {
  const mark = h.effects.length;
  h.step({ kind: "timer", purpose });
  h.pump();
  return h.effects.slice(mark);
}

test("schedule-timer: without a configured interval the machine requests no retention timer", () => {
  const h = new Harness().start();
  assert.deepEqual(timers(h, "retention"), []);
  const ran = fire(h, "retention");
  assert.deepEqual(
    ran.map((e) => e.kind),
    ["run-retention"],
    "a retention timer the driver delivers still runs",
  );
  assert.deepEqual(timers(h, "retention"), [], "and requests no further one");
});

test("schedule-timer: reaching serving requests one retention timer, and each run requests the next", () => {
  const h = new Harness({ retentionIntervalMs: 3_600_000 }).start();
  assert.deepEqual(timers(h, "retention"), [3_600_000]);
  const ran = fire(h, "retention");
  assert.deepEqual(
    ran.map((e) => e.kind),
    ["run-retention", "schedule-timer"],
  );
  const retained = ran[0];
  assert.ok(retained?.kind === "run-retention");
  assert.equal(retained.vault, VAULT);
  assert.equal(retained.lane, "write");
  assert.deepEqual(timers(h, "retention"), [3_600_000, 3_600_000]);
  fire(h, "retention");
  assert.deepEqual(timers(h, "retention"), [3_600_000, 3_600_000, 3_600_000]);
});

test("schedule-timer: a fired retention timer is requested again once, and other timers stay requested", () => {
  const h = new Harness({ retentionIntervalMs: 1_000 }).start();
  const state = h.state;
  assert.deepEqual(state.timersScheduled, ["retention"]);
  h.state = { ...state, timersScheduled: ["retention", "plain-file-retry"] };
  const mark = h.timers.length;
  const effects = h.step({ kind: "timer", purpose: "retention" });
  h.pump();
  assert.equal(effects[0]?.kind, "run-retention");
  assert.equal(h.timers.length, mark + 1, "the fired timer is requested again, once");
  assert.deepEqual([...h.state.timersScheduled].sort(), ["plain-file-retry", "retention"]);
});

test("schedule-timer: an invalid interval is treated as none", () => {
  for (const interval of [0, -5, 1.5, Number.NaN]) {
    const h = new Harness({ retentionIntervalMs: interval }).start();
    assert.deepEqual(timers(h, "retention"), [], String(interval));
  }
});

test("FR-124: retention is lane work, so a request waits until run-retention returns", () => {
  const h = new Harness().start();
  const b = h.device("device-b");
  const retain = h.step({ kind: "timer", purpose: "retention" });
  assert.deepEqual(
    retain.map((e) => e.kind),
    ["run-retention"],
  );
  const queued = h.step({
    kind: "request",
    connection: "pull",
    token: b.token,
    body: b.pullBody(),
  });
  assert.deepEqual(queued, [], "nothing leaves the lane while run-retention is in flight");
  assert.equal(h.state.write.waiting.length, 1);
  h.pump();
  const lane = h.effects.filter((e) => e.lane === "write");
  const retainedAt = lane.findIndex((e) => e.kind === "run-retention");
  const pullAt = lane.findIndex((e, i) => i > retainedAt && e.kind === "authenticate");
  assert.ok(pullAt > retainedAt, "the pull starts after retention finished");
});

test("FR-124: a retention timer waits behind a request already in the lane", () => {
  const h = new Harness().start();
  const b = h.device("device-b");
  const first = h.step({ kind: "request", connection: "pull", token: b.token, body: b.pullBody() });
  assert.equal(first[0]?.kind, "authenticate");
  assert.deepEqual(h.step({ kind: "timer", purpose: "retention" }), []);
  assert.equal(h.state.write.waiting.length, 1);
  h.pump();
  const kinds = h.effects.filter((e) => e.lane === "write").map((e) => e.kind);
  assert.ok(kinds.lastIndexOf("send") < kinds.indexOf("run-retention"));
});

test("section 4.3: while held, a retention or retry timer does nothing and can be requested again", () => {
  const h = new Harness({ retentionIntervalMs: 1_000 }).start();
  for (const purpose of ["retention", "plain-file-retry"] as const) {
    const held = {
      ...h.state,
      phase: { kind: "held" as const, epoch: E1, reason: "wrong-volume" as const },
      timersScheduled: ["retention" as const, "plain-file-retry" as const],
    };
    const out = serverMachine.step(held, { kind: "timer", purpose }, h.env);
    assert.deepEqual(out.effects, [], purpose);
    assert.deepEqual(out.state.lastNote, { note: "ignored", reason: "not-allowed-while-held" });
    assert.equal(out.state.timersScheduled.includes(purpose), false, `${purpose} has fired`);
  }
});

test("section 4.3: starting under a hold requests no retention timer", () => {
  const h = new Harness({ retentionIntervalMs: 1_000 });
  h.evidence.reportProblem("wrong-volume");
  h.start();
  assert.equal(h.state.phase.kind, "held");
  assert.deepEqual(timers(h, "retention"), []);
  assert.deepEqual(h.state.timersScheduled, []);
});

/** Compacts the store whenever retention runs, as the retention feature's store would. */
class CompactingHarness extends Harness {
  readonly removed: number[] = [];

  override perform(effect: ServerEffect): unknown {
    if (effect.kind === "run-retention") this.removed.push(this.store.compact(effect.vault));
    return super.perform(effect);
  }
}

function moveOp(id: OperationId, file: FileId, base: RevisionId, toPath: string): Operation {
  return {
    operationId: id,
    envelope: null,
    kind: "move",
    file,
    base: { revision: base, epoch: E1 },
    toPath: at(toPath),
  };
}

function committed(a: Device, operation: Operation) {
  const result = a.push([operation]).results[0];
  assert.equal(result?.outcome, "committed");
  return result as NonNullable<typeof result> & { revision: { revision: RevisionId } };
}

test("FR-012: the retention timer compacts only edits a later entry of their file supersedes", () => {
  const h = new CompactingHarness().start();
  const a = h.device("device-a");
  const b = h.device("device-b");
  const content = (value: string) => ({ hash: h.hold(text(value)), size: value.length });

  const one = content("one");
  const created = committed(a, createOp(opId(1), "notes/f.md", one.hash, one.size));
  const file = created.file as FileId;
  const two = content("two");
  const edited = committed(a, editOp(opId(2), file, created.revision.revision, two.hash, 3));
  const three = content("three");
  const again = committed(a, editOp(opId(3), file, edited.revision.revision, three.hash, 5));
  const moved = committed(a, moveOp(opId(4), file, again.revision.revision, "notes/g.md"));
  const other = content("other");
  const lone = committed(a, createOp(opId(5), "notes/h.md", other.hash, other.size));
  const four = content("four");
  committed(a, editOp(opId(6), lone.file as FileId, lone.revision.revision, four.hash, 4));

  fire(h, "retention");
  assert.deepEqual(h.removed, [2], "only the two superseded edits are removed");

  const seqOf = (r: { position?: { seq: Seq } }) => r.position?.seq;
  const pages = b.pullAll();
  const entries = pages.flatMap((page) => page.entries);
  assert.deepEqual(
    entries.map((e) => e.kind),
    ["create", "move", "create", "edit"],
    "creates, moves and the last edit survive, in order",
  );
  for (const removed of [edited, again]) {
    assert.equal(
      entries.some((e) => e.seq === seqOf(removed)),
      false,
      "the removed entries are the edits that the later edit and the move supersede",
    );
  }
  assert.equal(entries[1]?.seq, seqOf(moved));
  assert.equal(entries[1]?.revisions[0]?.hash, three.hash, "the move carries the edit's content");
  assert.deepEqual(h.store.userRead(VAULT, at("notes/g.md")), text("three"));
  assert.equal(h.store.userRead(VAULT, at("notes/f.md")), null);

  fire(h, "retention");
  assert.deepEqual(h.removed, [2, 0], "a second run finds nothing more it may remove");
});

test("FR-027: each failed retry alerts the owner again and asks for exactly one more retry", () => {
  const h = new Harness().start();
  const a = h.device();
  h.store.failPlainFile("io", { path: at("a.md"), times: 3 });
  const hash = h.hold(text("one"));
  assert.equal(a.push([createOp(opId(1), "a.md", hash, 3)]).results[0]?.outcome, "committed");
  const failure = { kind: "plain-file-failure", vault: VAULT, path: "a.md", cause: "io" };
  assert.deepEqual(h.alerts(), [failure]);
  assert.deepEqual(timers(h, "plain-file-retry"), [60_000]);

  for (let retry = 1; retry <= 2; retry++) {
    const ran = fire(h, "plain-file-retry");
    assert.deepEqual(
      ran.map((e) => e.kind),
      ["read-pending", "apply-plain-file", "schedule-timer", "alert"],
      `retry ${retry}`,
    );
    assert.equal(h.alerts().length, 1 + retry, "the alert repeats on every failed retry");
    assert.deepEqual(h.alerts().at(-1), failure);
    assert.equal(timers(h, "plain-file-retry").length, 1 + retry, "one more retry is requested");
    assert.equal(h.store.readPending(VAULT).length, 1, "the change stays pending");
  }

  const last = fire(h, "plain-file-retry");
  assert.deepEqual(
    last.map((e) => e.kind),
    ["read-pending", "apply-plain-file"],
  );
  assert.equal(h.alerts().length, 3, "an applied step alerts no more");
  assert.equal(timers(h, "plain-file-retry").length, 3, "and asks for no further retry");
  assert.deepEqual(h.store.readPending(VAULT), []);
  assert.deepEqual(h.store.userRead(VAULT, at("a.md")), text("one"));
});

test("FR-027: a retry with nothing pending reads, alerts nothing and requests nothing", () => {
  const h = new Harness().start();
  const ran = fire(h, "plain-file-retry");
  assert.deepEqual(
    ran.map((e) => e.kind),
    ["read-pending"],
  );
  assert.deepEqual(h.alerts(), []);
  assert.deepEqual(timers(h, "plain-file-retry"), []);
});

test("FR-027: a retry that fires while another is requested still requests only one more", () => {
  const h = new Harness().start();
  const a = h.device();
  h.store.failPlainFile("io", { path: at("a.md"), times: 2 });
  a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]);
  assert.deepEqual(h.state.timersScheduled, ["plain-file-retry"]);
  fire(h, "plain-file-retry");
  assert.deepEqual(h.state.timersScheduled, ["plain-file-retry"]);
  assert.equal(timers(h, "plain-file-retry").length, 2);
});
