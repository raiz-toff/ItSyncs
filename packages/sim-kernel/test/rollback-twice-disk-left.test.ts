/**
 * INV-2 `rollback-holder`, a plain file a rollback left on disk when the server is restored once more
 * before its disk check took the file in (seeds 4957, 5037 and 5387). The second restore removes no
 * revision of the file, but the plain file is still the removed file's: the disk check's commit of
 * it continues that file, and its holder's bytes are on the server.
 *
 * Near miss: other bytes put at the path between the restores continue nothing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { toSeq, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import { checkInv2 } from "#src/invariants/convergence.js";
import { ScriptedRun } from "#src/run.js";

const PATH = "notes/a.md" as VaultPath;

/** A's saved note is synced; the server is restored to its empty start, then again. */
function restoredTwice(between: (run: ScriptedRun) => void = () => {}): ScriptedRun {
  const run = new ScriptedRun({ twin: false });
  run.apply({ kind: "settle" });
  run.apply({ kind: "save", device: "A", path: PATH, content: utf8Encode("one"), derived: "none" });
  run.apply({ kind: "settle" });
  run.apply({ kind: "rollback-server", toSeq: toSeq(0n) });
  between(run);
  run.apply({ kind: "rollback-server", toSeq: toSeq(0n) });
  run.apply({ kind: "restart", node: "server" });
  run.apply({ kind: "advance", ms: 2_000 });
  return run;
}

function holderFindings(run: ScriptedRun): string[] {
  return checkInv2(run.truth(true), run.ledger)
    .filter((finding) => finding.clause === "rollback-holder")
    .map((finding) => finding.message);
}

test("the plain file is still the removed file's after a second restore", () => {
  const run = restoredTwice();
  const removed = run.ledger.revision(run.ledger.log.rollbacks[0]?.removedRevisions[0] as never);
  assert.ok(removed !== null);
  assert.deepEqual(
    run.ledger.log.diskMutations.map((m) => m.continues),
    [removed.file, removed.file],
  );
  const commits = run.ledger.log.commits
    .flatMap((commit) => commit.revisions)
    .filter((revision) => revision.origin === "server-disk");
  assert.equal(commits.length, 1);
  const logical = run.ledger.identity.linkOf(removed.file);
  assert.ok(logical !== null && commits[0] !== undefined);
  assert.ok(run.ledger.identity.familyOf(logical).has(commits[0].file));
  assert.deepEqual(holderFindings(run), []);
});

test("near miss: other bytes put at the path between the restores continue nothing", () => {
  const run = restoredTwice((x) =>
    x.apply({
      kind: "seed",
      target: { double: "server-store" },
      method: "userWrite",
      args: ["vault-1", PATH, utf8Encode("other bytes on the server's disk")],
    }),
  );
  assert.equal(run.ledger.log.diskMutations.at(-1)?.continues, undefined);
  assert.equal(holderFindings(run).length, 1);
});
