/**
 * Builders for the foundation-review regressions: real commit transactions, a seeded baseline and an
 * honest scripted device and server. Everything goes through the kernel's real doubles and codec.
 */
import type { DeviceInput } from "@obsidockd/device-core";
import {
  authTagFromBytes,
  type ContentHash,
  type EpochId,
  type FileId,
  fileIdFromBytes,
  historyCheckFromBytes,
  type OperationId,
  operationIdFromBytes,
  type RevisionId,
  revisionIdFromBytes,
  sha256ContentHash,
  toCounter,
  toSafeCount,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { CommitTransaction, ServerInput, ServerMeta } from "@obsidockd/server-core";
import type { ScriptedRun } from "#src/run.js";
import { type EffectBody, scriptedMachine } from "./driver-kit.js";

export const V = "vault-1";
export const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
export const X = "notes/x.md" as VaultPath;
export const Y = "notes/y.md" as VaultPath;

export const bytes = (text: string): Uint8Array => utf8Encode(text);
export const H = (text: string): ContentHash => sha256ContentHash(utf8Encode(text));
const id16 = (n: number): Uint8Array => new Uint8Array(16).fill(n);
export const OP = (n: number): OperationId => operationIdFromBytes(id16(n));
export const FILE = (n: number): FileId => fileIdFromBytes(id16(n));
export const REV = (n: number): RevisionId => revisionIdFromBytes(id16(n));
export const CHECK = (n: number) => historyCheckFromBytes(new Uint8Array(32).fill((n % 250) + 1));

export const META: ServerMeta = {
  currentEpoch: EPOCH,
  secretGeneration: toSafeCount(1),
  secretReplaced: false,
  syncHold: null,
  evidenceAcceptPending: false,
  devicesSuspendedSince: null,
};

export const silent = () => scriptedMachine<DeviceInput & ServerInput>(() => []).machine;

export interface RevisionSpec {
  readonly rev: RevisionId;
  readonly file: FileId;
  readonly op: OperationId;
  readonly hash: ContentHash;
  readonly seq: bigint;
  readonly ordinal: number;
  readonly path: VaultPath;
  readonly role?: "current" | "device-version" | "merged";
  readonly parents?: readonly RevisionId[];
}

export function revisionRow(spec: RevisionSpec) {
  return {
    revisionId: spec.rev,
    fileId: spec.file,
    parents: spec.parents ?? [],
    contentHash: spec.hash,
    size: 1,
    path: spec.path,
    canonicalKey: spec.path,
    state: "live",
    changes: ["content"],
    origin: "device",
    operationId: spec.op,
    seq: toSeq(spec.seq),
    fileOrdinal: toSafeCount(spec.ordinal),
    role: spec.role ?? "current",
    envelope: null,
  };
}

export function fileRow(file: FileId, rev: RevisionId, path: VaultPath) {
  return {
    fileId: file,
    vaultId: V,
    path,
    canonicalKey: path,
    state: "live",
    latestRevision: rev,
    latestContentRevision: rev,
    latestPathRevision: rev,
    conflictCopyOf: null,
    lastAppliedRevision: null,
  };
}

export interface CommitSpec {
  readonly seq: bigint;
  readonly head: bigint;
  readonly file: FileId;
  readonly rev: RevisionId;
  readonly op: OperationId;
  readonly path: VaultPath;
  readonly text: string;
  readonly kind?: "create" | "edit" | "merge";
  readonly ordinal?: number;
  readonly expectLatest?: RevisionId | "absent";
  readonly parents?: readonly RevisionId[];
  /** Extra revisions in the same entry, such as a merge's device version. */
  readonly before?: readonly RevisionSpec[];
  readonly role?: "current" | "device-version" | "merged";
  readonly nextSeq?: bigint;
  /** The operation record. A commit carries an honest one unless a test says otherwise. */
  readonly operation?: Record<string, unknown> | null;
}

/** The operation record an honest server writes in the same commit as the entry (FR-022). */
function operationRecordOf(spec: CommitSpec): Record<string, unknown> {
  const kind = spec.kind ?? "create";
  const outcomes: Record<string, string> = { merge: "merged", "conflict-copy": "conflict-copy" };
  return {
    vaultId: V,
    operationId: spec.op,
    kind,
    target:
      kind === "create" ? { kind: "path", path: spec.path } : { kind: "file", file: spec.file },
    base: spec.parents?.[0] ?? null,
    contentHash: H(spec.text),
    outcome: outcomes[kind] ?? "committed",
    result: { revision: spec.rev, file: spec.file, currentPath: spec.path },
    decidedAtHead: toSeq(spec.seq),
  };
}

/** One journal entry changing one file, with everything a commit must carry. */
export function commitOf(spec: CommitSpec): CommitTransaction {
  const seq = toSeq(spec.seq);
  const hash = H(spec.text);
  const revisions = [
    ...(spec.before ?? []).map(revisionRow),
    revisionRow({
      rev: spec.rev,
      file: spec.file,
      op: spec.op,
      hash,
      seq: spec.seq,
      ordinal: spec.ordinal ?? 1,
      path: spec.path,
      ...(spec.role === undefined ? {} : { role: spec.role }),
      ...(spec.parents === undefined ? {} : { parents: spec.parents }),
    }),
  ];
  return {
    vault: V,
    expect: {
      head: toSeq(spec.head),
      files: [{ file: spec.file, latestRevision: spec.expectLatest ?? "absent" }],
    },
    vaultUpdate: {
      nextSeq: toSeq(spec.nextSeq ?? spec.seq + 1n),
      head: seq,
      headCheck: CHECK(Number(spec.seq % 200n)),
      entryCount: toSafeCount(1),
    },
    entry: {
      vaultId: V,
      seq,
      kind: spec.kind ?? "create",
      fileId: null,
      revisions: revisions.map((revision) => revision.revisionId),
      members: [],
      operationId: spec.op,
      autoMerged: false,
      holdId: null,
      envelope: null,
    },
    revisions,
    files: [fileRow(spec.file, spec.rev, spec.path)],
    position: { vaultId: V, seq, check: CHECK(Number(spec.seq % 200n)) },
    ...(spec.operation === null ? {} : { operation: spec.operation ?? operationRecordOf(spec) }),
  } as unknown as CommitTransaction;
}

export interface SyncedFile {
  readonly file: FileId;
  readonly rev: RevisionId;
  readonly op: OperationId;
  readonly path: VaultPath;
  readonly text: string;
}

export function deviceState(cursor: bigint) {
  return {
    storeStamp: new Uint8Array(16).fill(7),
    epoch: { epoch: EPOCH, tag: "x" },
    lineage: null,
    // The device machine reads its state only when the counter is a `bigint` (FR-058).
    counter: toCounter(0n),
    coldStart: null,
    cursor: { seq: toSeq(cursor) },
    seen: null,
    outstanding: null,
    lastPull: null,
    firstPullPending: false,
  } as never;
}

export function bindingOf(entry: SyncedFile, seq: bigint) {
  return {
    fileId: entry.file,
    path: entry.path,
    canonicalKey: entry.path,
    base: { revision: entry.rev, epoch: EPOCH },
    baseHash: H(entry.text),
    heldContentSeq: toSeq(seq),
    lastAck: null,
    appliedSeq: toSeq(seq),
    needsCurrent: false,
    pending: null,
  } as never;
}

/** Every listed file synced to the server and to device A, with one journal entry each. */
export function seedBaseline(run: ScriptedRun, files: readonly SyncedFile[]): void {
  const server = run.serverStore;
  const { vault } = run.deviceDoubles("A");
  files.forEach((entry, index) => {
    const content = bytes(entry.text);
    const hash = H(entry.text);
    server.storeContent({
      vault: V,
      hash,
      size: content.length as never,
      source: { kind: "bytes", bytes: content },
    });
    run.seedServerCommit(
      commitOf({
        seq: BigInt(index + 1),
        head: BigInt(index),
        file: entry.file,
        rev: entry.rev,
        op: entry.op,
        path: entry.path,
        text: entry.text,
      }),
    );
    server.userWrite(V, entry.path, content);
    vault.seedFile(entry.path, content);
  });
  const head = BigInt(files.length);
  run.seedDeviceCommit("A", {
    state: deviceState(head),
    putBindings: files.map((entry) => bindingOf(entry, head)),
  });
}

export function writeIntent(path: VaultPath, contentHash: ContentHash, expected: ContentHash) {
  return {
    intentId: toSafeCount(1),
    action: "write",
    path,
    toPath: null,
    contentHash,
    expectedSource: expected,
    expectedTarget: "absent",
    started: true,
    nextStep: toSafeCount(0),
    awaitingCopy: false,
    waiting: false,
    steps: null,
  };
}

const REPORT = {
  queueLength: 1,
  blockedCount: 0,
  heldCount: 0,
  missingCount: 0,
  lastErrorCode: null,
  protocolVersion: 1,
  softwareVersion: "t",
};

export function pushOf(operation: Record<string, unknown>, counter = 1n) {
  return {
    version: 1,
    kind: "push",
    vault: V,
    epoch: null,
    nonce: { lineage: null, counter: toCounter(counter) },
    cursor: null,
    seen: null,
    report: REPORT,
    operations: [operation],
  };
}

export function positionAt(seq: bigint) {
  return {
    seq: toSeq(seq),
    check: CHECK(Number(seq % 200n)),
    epoch: EPOCH,
    tag: authTagFromBytes(new Uint8Array(32).fill(6)),
  };
}

export function pushResult(seq: bigint, result: Record<string, unknown>, counter = 1n) {
  return {
    kind: "push-result",
    version: 1,
    epoch: EPOCH,
    signedEpoch: null,
    requestCounter: toCounter(counter),
    seen: positionAt(seq),
    results: [result],
  };
}

export const answer = (connection: unknown, response: unknown): EffectBody => ({
  kind: "send",
  lane: "write",
  message: { to: "connection", connection, response },
});
