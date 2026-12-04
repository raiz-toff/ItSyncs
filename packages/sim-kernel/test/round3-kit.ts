/** The rig the round-three review attacks and honest runs share. Everything is the real run. */
import assert from "node:assert/strict";
import type { RevisionId, VaultPath } from "@obsidockd/protocol";
import type { ScriptedRun, Violation } from "#src/run.js";
import { pullRequest } from "./driver-kit.js";
import {
  bytes,
  commitOf,
  EPOCH,
  entry,
  FILE,
  H,
  OP,
  opRecord,
  positionAt,
  REV,
  toCounter,
  toSeq,
  V,
} from "./ghost-attack-kit.js";
import type { SyncedFile } from "./review-fixtures.js";

export type { SyncedFile };
export { pullRequest };

export const P = "notes/a.md" as VaultPath;
export const Q = "notes/b.md" as VaultPath;

/** The synced starting file most runs begin from. */
export const startFile = (text = "ORIGINAL TEXT", path: VaultPath = P): SyncedFile =>
  entry(FILE(11), REV(21), OP(31), path, text);

export interface EditSpec {
  readonly rev: RevisionId;
  readonly text: string;
  readonly seq: bigint;
  readonly base: RevisionId;
  readonly op: ReturnType<typeof OP>;
  readonly expect?: RevisionId;
  readonly ordinal?: number;
  readonly path?: VaultPath;
  readonly kind?: "edit" | "merge" | "create";
  /** False leaves the commit with no operation record at all. */
  readonly record?: boolean;
  readonly opKind?: string;
  readonly outcome?: string;
  readonly origin?: "web" | "api" | "server-disk" | "restore";
}

/** An edit's commit, with an honest operation record unless a test says otherwise. */
export function editTx(file: Pick<SyncedFile, "file" | "path">, spec: EditSpec): unknown {
  const path = spec.path ?? file.path;
  const tx = commitOf({
    seq: spec.seq,
    head: spec.seq - 1n,
    kind: spec.kind ?? "edit",
    file: file.file,
    rev: spec.rev,
    op: spec.op,
    path,
    text: spec.text,
    ordinal: spec.ordinal ?? Number(spec.seq),
    expectLatest: spec.expect ?? spec.base,
    parents: [spec.base],
    operation:
      spec.record === false
        ? null
        : (opRecord(
            spec.op,
            spec.opKind ?? "edit",
            { kind: "file", file: file.file },
            spec.base,
            spec.text,
            spec.rev,
            file.file,
            path,
            spec.seq,
            spec.outcome ?? "committed",
          ) as Record<string, unknown>),
  }) as unknown as { revisions: Record<string, unknown>[] };
  if (spec.origin === undefined) return tx;
  return { ...tx, revisions: tx.revisions.map((r) => ({ ...r, origin: spec.origin })) };
}

/** The user saves on device A and the run settles. */
export function saveStep(run: ScriptedRun, text: string, path: VaultPath = P): void {
  run.apply({ kind: "save", device: "A", path, content: bytes(text), derived: "local" });
  run.apply({ kind: "settle" });
}

/** What the server's plain-file layer would have written, for runs that do not run that lane. */
export function plain(run: ScriptedRun, path: VaultPath, text: string): void {
  run.serverStore.userWrite(V, path, bytes(text));
}

/** Content reaches the store, as a seed. */
export function storeSeed(run: ScriptedRun, text: string): void {
  run.serverStore.storeContent({
    vault: V,
    hash: H(text),
    size: bytes(text).length as never,
    source: { kind: "bytes", bytes: bytes(text) },
  });
}

/** The floor passes this revision and maintenance removes its content. */
export function retire(
  run: ScriptedRun,
  text: string,
  rev: RevisionId,
  seq: bigint,
  floor: bigint,
): void {
  run.retention.addContent(V, { hash: H(text), role: "base", revision: rev, seq: toSeq(seq) });
  run.retention.proposeFloor(V, toSeq(floor));
  run.retention.runMaintenance(V);
}

export interface PageLine {
  readonly seq: bigint;
  readonly kind?: string;
  readonly file: unknown;
  readonly rev: unknown;
  readonly text: string;
  readonly path: string;
  readonly state?: "live" | "deleted";
}

/** A pull response carrying these journal entries. */
export function pageOf(counter: bigint, from: bigint, head: bigint, lines: readonly PageLine[]) {
  return {
    kind: "pull-page",
    version: 1,
    epoch: EPOCH,
    signedEpoch: null,
    requestCounter: toCounter(counter),
    seen: positionAt(head),
    start: positionAt(from),
    end: positionAt(lines.at(-1)?.seq ?? from),
    entries: lines.map((line) => ({
      kind: line.kind ?? "edit",
      seq: toSeq(line.seq),
      file: null,
      revisions: [
        {
          file: line.file,
          revision: { revision: line.rev, epoch: EPOCH },
          hash: H(line.text),
          size: bytes(line.text).length,
          path: line.path,
          state: line.state ?? "live",
          changes: ["content"],
          role: "current",
        },
      ],
      members: [],
      holdId: null,
      autoMerged: false,
      envelope: null,
    })),
    more: false,
    remainingBeforePage: 0,
    head: positionAt(head),
    floor: toSeq(0n),
    continuation: null,
  };
}

/** A queue item, as a device durably records it. */
export function queueItem(
  op: unknown,
  kind: string,
  target: unknown,
  base: unknown,
  hash: unknown,
) {
  return {
    operationId: op,
    position: 1,
    kind,
    status: "pending",
    target,
    base: base === null ? null : { revision: base, epoch: EPOCH },
    contentHash: hash,
    deviceVersionHash: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: 0,
  };
}

export const moveOp = (op: unknown, file: unknown, base: unknown, toPath: string) => ({
  kind: "move",
  operationId: op,
  envelope: null,
  file,
  base: { revision: base, epoch: EPOCH },
  toPath,
});

export const copyOp = (op: unknown, file: unknown, base: unknown, text: string) => ({
  kind: "conflict-copy",
  operationId: op,
  envelope: null,
  file,
  base: { revision: base, epoch: EPOCH },
  content: { hash: H(text), size: bytes(text).length },
});

/** The file row of a conflict copy made from the file `of`. */
export const copyFileRow = (row: Record<string, unknown>, of: unknown, path: string) => ({
  ...row,
  conflictCopyOf: { fileId: of, canonicalKey: path },
});

export function caught(run: ScriptedRun, invariant: string, clause: RegExp): void {
  const result = run.finish();
  const matching = result.violations.filter(
    (violation: Violation) => violation.invariant === invariant && clause.test(violation.message),
  );
  assert.ok(
    matching.length > 0,
    `expected ${invariant} ${clause}, got status ${result.status}: ${JSON.stringify(
      result.violations.map((v) => `${v.invariant} ${v.message.slice(0, 120)}`),
    )}`,
  );
}

export function clean(run: ScriptedRun): void {
  const result = run.finish();
  assert.deepEqual(
    result.violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
  assert.equal(result.status, "passed");
}
