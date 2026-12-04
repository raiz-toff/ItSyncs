/**
 * The ledger finds the live file at a path from an index it keeps as each file's line changes
 * (T262), and answers exactly as a scan of every line in the ledger's own order: the first file whose
 * current revision is live at the path. Two files can claim one path in a faulty run, so the order
 * counts. Checked through commits that create, move and delete files, and rollbacks that cut lines.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, RevisionId, Seq, VaultPath } from "@obsidockd/protocol";
import { GhostLedger } from "#src/ghost/ledger.js";
import { check, E1, file, h, op, path, rev } from "./invariant-fixtures.js";

function numbers(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

test("the live revision at a path is the one a scan of every line in order finds", () => {
  const next = numbers(59);
  const ledger = new GhostLedger();
  const files: FileId[] = [];
  const committed: RevisionId[] = [];
  const paths = Array.from({ length: 6 }, (_, k) => path(`p/${k}.md`));
  let seq = 0n;
  for (let step = 0; step < 600; step += 1) {
    if (next() % 25 === 0 && committed.length > 0) {
      // A rollback removes some of the revisions committed so far.
      const removed = committed.filter(() => next() % 4 === 0);
      ledger.recordRollback({
        removedRevisions: removed,
        removedHashes: [],
        removedUndoPoints: [],
      });
    } else {
      seq += 1n;
      const target = file(`F${next() % 15}`);
      if (!files.includes(target)) files.push(target);
      const revisionId = rev(`R${step}`);
      committed.push(revisionId);
      ledger.recordCommit({
        epoch: E1,
        seq: seq as Seq,
        check: check(`c${step}`),
        kind: "edit",
        operationId: op(`O${step}`),
        revisions: [
          {
            revisionId,
            file: target,
            ordinal: step + 1,
            contentHash: h(`c${step % 3}`),
            path: paths[next() % paths.length] as VaultPath,
            state: next() % 4 === 0 ? "deleted" : "live",
            origin: "web",
            role: "current",
            conflictCopyOf: null,
          },
        ],
        plainChangePaths: [],
      });
    }
    for (const at of paths) {
      let scanned = null;
      for (const candidate of files) {
        const current = ledger.lineOf(candidate).at(-1);
        if (current?.path === at && current.state === "live") {
          scanned = current;
          break;
        }
      }
      assert.equal(ledger.liveRevisionAt(at), scanned, `${at} after step ${step}`);
    }
  }
});
