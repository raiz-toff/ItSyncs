/**
 * A whole-vault restore carries the head the owner saw (FR-126, owner decision V of 2026-11-23). The
 * kernel names the flushed head when the owner acts, on the real cores: the server refuses a restore
 * that names none, and records the named head on the undo point.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Seq, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import type { ActionResult } from "@obsidockd/server-core";
import { ScriptedRun } from "#src/run.js";

const PATH = "notes/a.md" as VaultPath;

function invariantsOf(run: ScriptedRun): string[] {
  return run.violations.map((violation) => `${violation.invariant} ${violation.message ?? ""}`);
}

function save(run: ScriptedRun, text: string): Seq {
  run.apply({ kind: "save", device: "A", path: PATH, content: utf8Encode(text), derived: "none" });
  run.apply({ kind: "settle" });
  return run.head();
}

function lastAnswer(run: ScriptedRun): ActionResult | undefined {
  return run.driver.initiatorAnswers.at(-1)?.result as ActionResult | undefined;
}

function undoPoints(run: ScriptedRun) {
  return [...run.serverTables().undoPoints.values()];
}

test("FR-126: the kernel sends the head read when the owner acts with a whole-vault restore", () => {
  const run = new ScriptedRun();
  const first = save(run, "one");
  const seen = save(run, "two");
  run.apply({ kind: "owner-action", action: "restore-vault", target: `${first}` });
  run.apply({ kind: "settle" });
  assert.equal(lastAnswer(run)?.kind, "done", "the server refuses a restore that names no head");
  const points = undoPoints(run);
  assert.equal(points.length, 1);
  assert.equal(points[0]?.seenHead, seen, "the head when the owner acted");
  assert.equal(points[0]?.position.seq, seen, "nothing was committed in between");
  assert.deepEqual(invariantsOf(run), []);
  assert.equal(run.finish().status, "passed");
});

test("FR-126: a step may name the head, and a step that names none sends a restore the server refuses", () => {
  const run = new ScriptedRun();
  const first = save(run, "one");
  const seen = save(run, "two");
  save(run, "three");
  run.apply({ kind: "owner-action", action: "restore-vault", target: `${first}`, head: null });
  run.apply({ kind: "settle" });
  assert.deepEqual(lastAnswer(run), { kind: "refused", reason: "head-required" });
  assert.deepEqual(undoPoints(run), []);
  run.apply({ kind: "owner-action", action: "restore-vault", target: `${first}`, head: seen });
  run.apply({ kind: "settle" });
  assert.equal(lastAnswer(run)?.kind, "done");
  assert.equal(undoPoints(run)[0]?.seenHead, seen, "the head the step named");
});
