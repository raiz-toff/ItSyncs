/**
 * Web deletes on the real cores, judged by INV-3 and INV-12 from the operation record the server now
 * commits (FR-022, FR-038, SP-311; owner decision 2026-11-22). Before it, the ledger had no decision
 * for a web delete, so a delete naming the right base was reported `no-base`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type RevisionId, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import type { ActionResult } from "@obsidockd/server-core";
import { SCRIPTED_VAULT, ScriptedRun } from "#src/run.js";

const PATH = "notes/a.md" as VaultPath;

function invariantsOf(run: ScriptedRun): string[] {
  return run.violations.map((violation) => `${violation.invariant} ${violation.message ?? ""}`);
}

/** Device A saves `notes/a.md`, and the run settles, so the server holds it at R1. */
function saved(): { run: ScriptedRun; first: RevisionId } {
  const run = new ScriptedRun();
  run.apply({ kind: "save", device: "A", path: PATH, content: utf8Encode("one"), derived: "none" });
  run.apply({ kind: "settle" });
  const first = run.truth().server.revisions.find((r) => r.path === PATH);
  assert.ok(first !== undefined, "the server holds the save");
  return { run, first: first.revisionId };
}

function webDelete(run: ScriptedRun, base: RevisionId | null): void {
  run.apply({
    kind: "server-origin-change",
    change: { origin: "web", action: "delete", vault: SCRIPTED_VAULT, path: PATH, base },
  });
  run.apply({ kind: "settle" });
}

function deleteRevisions(run: ScriptedRun) {
  return run.truth().server.revisions.filter((r) => r.path === PATH && r.state === "deleted");
}

function lastAnswer(run: ScriptedRun): ActionResult | undefined {
  return run.driver.initiatorAnswers.at(-1)?.result as ActionResult | undefined;
}

test("FR-038, INV-3, INV-12: a web delete naming the current base is recorded with that base and passes", () => {
  const { run, first } = saved();
  webDelete(run, first);
  const [deleted] = deleteRevisions(run);
  assert.ok(deleted !== undefined, "the delete committed");
  assert.equal(deleted.origin, "web");
  const decision = run.ledger.decisionFor(deleted.operationId);
  assert.equal(decision?.device, null, "a decision with no device");
  assert.equal(decision?.outcome, "committed");
  assert.equal(decision?.base, first, "the base the web UI named");
  assert.ok(
    run.truth().server.operationRecords.some((r) => r.operationId === deleted.operationId),
    "the store holds the operation record",
  );
  assert.deepEqual(invariantsOf(run), []);
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  assert.equal(result.status, "passed");
});

test("SP-311: a web delete naming no base is refused, creates no revision and no record, and F stays live", () => {
  const { run } = saved();
  const records = run.truth().server.operationRecords.length;
  webDelete(run, null);
  assert.deepEqual(lastAnswer(run), { kind: "refused", reason: "base-required" });
  assert.deepEqual(deleteRevisions(run), []);
  assert.equal(run.truth().server.operationRecords.length, records, "nothing recorded");
  assert.deepEqual(invariantsOf(run), []);
  assert.equal(run.finish().status, "passed");
});

test("SP-311: a web delete naming a stale base is decided delete-stale, recorded so, and F stays live with the newer content", () => {
  const { run, first } = saved();
  run.apply({
    kind: "save",
    device: "A",
    path: PATH,
    content: utf8Encode("two"),
    derived: "local",
  });
  run.apply({ kind: "settle" });
  webDelete(run, first);
  const answer = lastAnswer(run);
  assert.equal(answer?.kind === "done" ? answer.outcome : answer, "delete-stale");
  assert.deepEqual(deleteRevisions(run), []);
  const stale = run.ledger.log.decisions.at(-1);
  assert.equal(stale?.device, null);
  assert.equal(stale?.outcome, "delete-stale");
  assert.equal(stale?.base, first);
  const latest = run
    .truth()
    .server.revisions.filter((r) => r.path === PATH)
    .sort((a, b) => b.ordinal - a.ordinal)[0];
  assert.equal(latest?.state, "live");
  assert.deepEqual(invariantsOf(run), []);
  assert.equal(run.finish().status, "passed");
});
