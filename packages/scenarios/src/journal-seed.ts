/**
 * Seeding a long journal after the baseline, for a scenario that needs thousands of entries (SP-058).
 *
 * Creating that many files through a device would make the scenario about pushing, so the entries
 * are built by the server's own journal code and committed as seed steps, exactly as the baseline
 * commits F's create: each one is an edit of F at the next sequence, chained from the previous
 * check, with its revision and operation record. The content stays C1, so the server's plain file
 * already holds it and needs no change, and a device that pulls the entries has nothing to download.
 * Each entry is one seed step. The ledger accepts every entry because the harness seeded it (G8).
 */
import {
  type HistoryCheck,
  operationIdFromBytes,
  type RevisionId,
  revisionIdFromBytes,
  type Seq,
  toByteSize,
  toSafeCount,
  toSeq,
  utf8Encode,
} from "@obsidockd/protocol";
import type { File, OperationRecord, Revision } from "@obsidockd/server-core";
import {
  buildEntry,
  buildRevision,
  nextCheck,
  positionRecord,
  presentable,
} from "@obsidockd/server-core/journal";
import type { ScriptedRun } from "@obsidockd/sim-kernel";
import { type Baseline, buildBaselineRevision } from "./baseline.js";

/** A 16-byte ID: a tag byte, then the index, so seeded IDs never meet the baseline's. */
function seededId(tag: number, index: number): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes[0] = tag;
  new DataView(bytes.buffer).setUint32(1, index);
  return bytes;
}

/** What the journal looks like after the seeded edits. */
export interface SeededJournal {
  readonly head: Seq;
  readonly headCheck: HistoryCheck;
  /** F's current revision after the last edit. */
  readonly revision: RevisionId;
}

/**
 * Commits `count` edits of the baseline's F, each at the next sequence after the head, through the
 * server store's seeding steps. The devices are not told: each one finds the entries when it pulls.
 */
export function seedEditsOfF(run: ScriptedRun, baseline: Baseline, count: number): SeededJournal {
  const { vault, epoch, file, path, contentHash } = baseline;
  const bytes = utf8Encode(baseline.content);
  const size = toByteSize(bytes.length);
  const canonicalKey = run.paths.canonicalKey(path);

  let head = baseline.head;
  let headCheck = baseline.headCheck;
  const created = buildBaselineRevision(run);
  let latest: Revision = created.revision;
  let latestFile: File = created.file;

  for (let index = 1; index <= count; index++) {
    const seq = toSeq(head + 1n);
    const operationId = operationIdFromBytes(seededId(0xe0, index));
    const { revision, file: record } = buildRevision({
      vault,
      before: latestFile,
      latest,
      revisionId: revisionIdFromBytes(seededId(0xe1, index)),
      fileId: file,
      path,
      canonicalKey,
      contentHash,
      size,
      state: "live",
      changes: ["content"],
      origin: "device",
      operationId,
      seq,
      base: latest.revisionId,
    });
    const entry = buildEntry({
      vault,
      seq,
      kind: "edit",
      fileId: file,
      operationId,
      revisions: [revision],
    });
    const check = nextCheck(headCheck, presentable(entry, [revision], epoch));
    const operation: OperationRecord = {
      vaultId: vault,
      operationId,
      kind: "edit",
      target: { kind: "file", file },
      base: latest.revisionId,
      contentHash,
      outcome: "committed",
      result: {
        file,
        currentPath: path,
        contentHash,
        revision: revision.revisionId,
        position: { seq, check },
      },
      decidedAtHead: head,
    };
    run.seedServerCommit({
      vault,
      expect: { head, files: [{ file, latestRevision: latest.revisionId }] },
      vaultUpdate: {
        nextSeq: toSeq(seq + 1n),
        head: seq,
        headCheck: check,
        entryCount: toSafeCount(Number(seq - baseline.head) + 1),
      },
      entry,
      revisions: [revision],
      files: [record],
      position: positionRecord(vault, seq, check),
      operation,
    });
    head = seq;
    headCheck = check;
    latest = revision;
    latestFile = record;
  }
  return { head, headCheck, revision: latest.revisionId };
}
