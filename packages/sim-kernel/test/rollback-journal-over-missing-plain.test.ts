/**
 * INV-1 `plain-file`, seed 7 (restore profile). A rollback puts back the server's tables and leaves
 * its plain files as they are. When a commit had removed a file's plain file (a delete) and the
 * rollback takes that commit out of the journal, the restored journal holds a live file at a path
 * whose plain file is already gone. The server's disk check rightly reports it as missing, and the
 * rollback step made that difference, so the harness records it as a disk change at that moment
 * (`absent`), as it records the plain files a rollback leaves behind that the journal never held.
 *
 * Still reported: a plain file missing with no rollback and no recorded disk change. Nothing is
 * recorded for a path the restored journal does not hold live, one whose plain file is still on
 * disk, or one the journal already held live while its plain file was absent.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { toSeq, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import { ScriptedRun } from "#src/run.js";
import { A, assertFinding, C2, P, World } from "./invariant-fixtures.js";

const PATH = "notes/a.md" as VaultPath;

/** A saves the file (head 1) and deletes it (head 2), which removes its plain file. */
function savedThenDeleted(): ScriptedRun {
  const run = new ScriptedRun({ twin: false });
  run.apply({ kind: "settle" });
  run.apply({
    kind: "save",
    device: A,
    path: PATH,
    content: utf8Encode("one"),
    derived: "none",
  });
  run.apply({ kind: "settle" });
  run.apply({ kind: "delete", device: A, path: PATH });
  run.apply({ kind: "settle" });
  return run;
}

function rollBackTo(run: ScriptedRun, head: bigint): void {
  run.apply({ kind: "rollback-server", toSeq: toSeq(head) });
  run.apply({ kind: "restart", node: "server" });
  run.apply({ kind: "advance", ms: 2_000 });
}

const plainFileViolations = (run: ScriptedRun) =>
  run
    .finish()
    .violations.filter((v) => v.message.startsWith("plain-file"))
    .map((v) => v.message);

test("seed 7 shape: a rollback restores a live entry whose plain file the delete removed, and it is explained", () => {
  const run = savedThenDeleted();
  assert.deepEqual(run.truth(true).server.plainFiles, [], "the delete removed the plain file");
  rollBackTo(run, 1n);
  const [rollback] = run.ledger.log.rollbacks;
  assert.ok(rollback !== undefined);
  assert.deepEqual(
    run.ledger.log.diskMutations.map((m) => [m.path, m.disk, m.at > rollback.at]),
    [[PATH, { kind: "absent" }, true]],
  );
  assert.deepEqual(plainFileViolations(run), []);
});

test("near miss: a rollback to a head where the journal holds nothing live there records nothing", () => {
  const run = savedThenDeleted();
  rollBackTo(run, 0n);
  assert.deepEqual(run.ledger.log.diskMutations, []);
  assert.deepEqual(plainFileViolations(run), []);
});

test("near miss: a rollback whose restored live file still has its plain file records nothing", () => {
  const run = new ScriptedRun({ twin: false });
  run.apply({ kind: "settle" });
  run.apply({
    kind: "save",
    device: A,
    path: PATH,
    content: utf8Encode("one"),
    derived: "none",
  });
  run.apply({ kind: "settle" });
  rollBackTo(run, 1n);
  assert.deepEqual(run.ledger.log.diskMutations, []);
  assert.deepEqual(plainFileViolations(run), []);
});

test("near miss: a plain file missing with no rollback and no recorded disk change is reported", () => {
  const w = new World();
  w.state.server.plainFiles = [];
  w.state.server.diskFindings = [
    { path: P, category: "missing", contentHash: null, state: "flagged" },
  ] as never;
  assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /no disk change/);
});

test("near miss: a disk change recorded as absent does not excuse a path that holds other bytes", () => {
  const w = new World();
  w.ledger.recordDiskMutation({ path: P, disk: { kind: "absent" } });
  w.state.server.plainFiles = [{ path: P, kind: "file", contentHash: C2 }];
  w.state.server.diskFindings = [
    { path: P, category: "missing", contentHash: null, state: "flagged" },
  ] as never;
  assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /no longer holds/);
});
