import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type FileId,
  type RevisionId,
  sha256ContentHash,
  toSafeCount,
  toSeq,
  toServerTimeMs,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { byApplyOrder, onPlainResult, type PlainRun, startPlainRun } from "#src/plain-files.js";
import type { PendingPlainChange } from "#src/ports/index.js";
import { deriveFindingId } from "#src/testing/index.js";
import { type Device, Harness } from "./support/harness.js";
import { createOp, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const at = (path: string) => path as VaultPath;

function change(
  seq: bigint,
  ordinal: number,
  path: string,
  state: "pending" | "applied" = "pending",
): PendingPlainChange {
  return {
    vaultId: VAULT,
    seq: toSeq(seq),
    fileId: "AAAAAAAAAAAAAAAAAAAAAA" as FileId,
    ordinal: toSafeCount(ordinal),
    action: "write",
    fromPath: null,
    toPath: at(path),
    contentHash: sha256ContentHash(text(path)),
    state,
    preservedDiskHashes: [],
  };
}

function pendingAt(h: Harness): PendingPlainChange[] {
  return [...h.store.readPending(VAULT)];
}

function retryTimer(h: Harness): void {
  const before = h.timers.length;
  assert.ok(
    h.timers.some((t) => t.purpose === "plain-file-retry"),
    "a retry is scheduled",
  );
  h.step({ kind: "timer", purpose: "plain-file-retry" });
  h.pump();
  assert.ok(h.timers.length >= before);
}

function created(h: Harness, a: Device, path: string, content: string) {
  const hash = h.hold(text(content));
  return a.push([createOp(opId(content.length + 40), path, hash, content.length)]).results[0];
}

// The step runner.

test("data-model 2.14: changes apply in order of seq, then ordinal, skipping applied ones", () => {
  const steps = [
    change(5n, 1, "b"),
    change(9n, 0, "c"),
    change(5n, 0, "a"),
    change(1n, 0, "done", "applied"),
  ];
  assert.deepEqual(
    [...steps].sort(byApplyOrder).map((s) => s.toPath),
    ["done", "a", "b", "c"],
  );
  const started = startPlainRun(steps, false);
  assert.ok(started !== null);
  assert.deepEqual(
    started.run.steps.map((s) => s.toPath),
    ["a", "b", "c"],
  );
  assert.deepEqual(started.plan, [{ kind: "apply-plain-file", step: steps[2] }]);
  assert.equal(startPlainRun([change(1n, 0, "x", "applied")], false), null);
});

test("FR-027: a failed step alerts and the run goes on; a waiting step asks for the timer", () => {
  const started = startPlainRun(
    [change(1n, 0, "a"), change(2n, 0, "b"), change(3n, 0, "c")],
    false,
  );
  let run = started?.run as PlainRun;
  const failed = onPlainResult(run, { kind: "failed", cause: "io" });
  assert.deepEqual(failed.plan[0], {
    kind: "alert",
    alert: { kind: "plain-file-failure", vault: VAULT, path: "a", cause: "io" },
  });
  assert.equal(failed.plan[1]?.kind, "apply-plain-file");
  run = failed.run as PlainRun;
  const waiting = onPlainResult(run, { kind: "waiting" });
  assert.deepEqual(
    waiting.plan.map((e) => e.kind),
    ["apply-plain-file"],
  );
  const done = onPlainResult(waiting.run as PlainRun, { kind: "applied" });
  assert.equal(done.run, null);
  assert.equal(done.retry, true, "the failed and waiting steps need the timer");
});

test("FR-135: at startup an I/O failure alerts as pending-at-startup, and disk-changed keeps its cause", () => {
  const started = startPlainRun([change(1n, 0, "a"), change(2n, 0, "b")], true);
  const io = onPlainResult(started?.run as PlainRun, { kind: "failed", cause: "io" });
  assert.deepEqual(io.plan[0], {
    kind: "alert",
    alert: { kind: "plain-file-failure", vault: VAULT, path: "a", cause: "pending-at-startup" },
  });
  const changed = onPlainResult(io.run as PlainRun, { kind: "failed", cause: "disk-changed" });
  assert.deepEqual(changed.plan[0], {
    kind: "alert",
    alert: { kind: "plain-file-failure", vault: VAULT, path: "b", cause: "disk-changed" },
  });
});

// Through the machine.

test("FR-027: a failed plain-file step never withholds the result, stays pending and is retried", () => {
  const h = new Harness().start();
  const a = h.device();
  h.store.failPlainFile("io", { path: at("a.md") });
  const result = created(h, a, "a.md", "one");
  assert.equal(result?.outcome, "committed", "the result is still sent");
  assert.deepEqual(h.alerts(), [
    { kind: "plain-file-failure", vault: VAULT, path: "a.md", cause: "io" },
  ]);
  assert.equal(pendingAt(h).length, 1);
  assert.equal(
    a.pull().kind,
    "pull-page",
    "a step that failed while running does not close the vault",
  );
  retryTimer(h);
  assert.deepEqual(pendingAt(h), []);
  assert.deepEqual(h.store.userRead(VAULT, at("a.md")), text("one"));
});

test("FR-027: the timer repeats the alert while a step keeps failing", () => {
  const h = new Harness().start();
  const a = h.device();
  h.store.failPlainFile("io", { path: at("a.md"), times: 2 });
  created(h, a, "a.md", "one");
  retryTimer(h);
  assert.equal(h.alerts().length, 2, "the retry alerts again");
  assert.equal(pendingAt(h).length, 1);
  const scheduled = h.timers.filter((t) => t.purpose === "plain-file-retry").length;
  assert.equal(scheduled, 2, "and asks for another retry");
  retryTimer(h);
  assert.deepEqual(pendingAt(h), []);
  assert.equal(h.alerts().length, 2);
});

test("section 4.6: a step behind an unapplied change on its path waits, and the timer applies both in order", () => {
  const h = new Harness().start();
  const a = h.device();
  h.store.failPlainFile("io", { path: at("a.md") });
  const first = created(h, a, "a.md", "one");
  const two = h.hold(text("two"));
  const edit = a.push([
    editOp(opId(2), first?.file as FileId, first?.revision?.revision as RevisionId, two, 3),
  ]).results[0];
  assert.equal(edit?.outcome, "committed");
  const results = h.effects.filter((e) => e.kind === "apply-plain-file").length;
  assert.equal(results, 2);
  assert.equal(pendingAt(h).length, 2, "the second step waited behind the first");
  retryTimer(h);
  assert.deepEqual(pendingAt(h), []);
  assert.deepEqual(h.store.userRead(VAULT, at("a.md")), text("two"));
});

test("FR-137: a file changed on disk is left untouched until a commit preserves its content", () => {
  const h = new Harness().start();
  const a = h.device();
  const first = created(h, a, "a.md", "one");
  h.store.userWrite(VAULT, at("a.md"), text("edited on the server's disk"));
  const two = h.hold(text("two"));
  a.push([editOp(opId(3), first?.file as FileId, first?.revision?.revision as RevisionId, two, 3)]);
  assert.deepEqual(h.alerts().at(-1), {
    kind: "plain-file-failure",
    vault: VAULT,
    path: "a.md",
    cause: "disk-changed",
  });
  assert.deepEqual(h.store.userRead(VAULT, at("a.md")), text("edited on the server's disk"));
  const kept: ContentHash = h.hold(text("edited on the server's disk"));
  const vault = h.store.loadBoot().vaults[0];
  h.store.commit({
    vault: VAULT,
    expect: { head: vault?.head ?? toSeq(0n), files: [] },
    preserveDisk: [{ path: at("a.md"), hash: kept }],
  });
  retryTimer(h);
  assert.deepEqual(h.store.userRead(VAULT, at("a.md")), text("two"), "released once preserved");
});

test("FR-141: a file missing beside an open missing finding is written again, ending the finding", () => {
  const h = new Harness().start();
  const a = h.device();
  const first = created(h, a, "a.md", "one");
  h.store.userRemove(VAULT, at("a.md"));
  const vault = h.store.loadBoot().vaults[0];
  h.store.commit({
    vault: VAULT,
    expect: { head: vault?.head ?? toSeq(0n), files: [] },
    findings: [
      {
        findingId: deriveFindingId(VAULT, at("a.md"), "missing", null, 1),
        occurrence: toSafeCount(1),
        vaultId: VAULT,
        category: "missing",
        path: at("a.md"),
        fileId: first?.file as FileId,
        contentHash: null,
        baseRevision: first?.revision?.revision as RevisionId,
        unavailableReason: "missing",
        state: "flagged",
        foundAt: toServerTimeMs(1),
      },
    ],
  });
  const two = h.hold(text("two"));
  a.push([editOp(opId(4), first?.file as FileId, first?.revision?.revision as RevisionId, two, 3)]);
  assert.deepEqual(h.store.userRead(VAULT, at("a.md")), text("two"));
  assert.deepEqual(
    h.store.findingRecords(VAULT).map((f) => f.state),
    ["resolved"],
  );
});

test("FR-142: an edit landing while a step runs survives, and the owner is told", () => {
  const h = new Harness().start();
  const a = h.device();
  const first = created(h, a, "a.md", "one");
  h.store.landEditAfterCheck(VAULT, at("a.md"), text("landed mid-step"));
  const two = h.hold(text("two"));
  const edit = a.push([
    editOp(opId(5), first?.file as FileId, first?.revision?.revision as RevisionId, two, 3),
  ]).results[0];
  assert.equal(edit?.outcome, "committed");
  assert.deepEqual(h.store.userRead(VAULT, at("a.md")), text("landed mid-step"));
  assert.equal(h.alerts().at(-1)?.kind, "plain-file-failure");
  assert.equal(pendingAt(h).length, 1, "the step stays pending");
});
