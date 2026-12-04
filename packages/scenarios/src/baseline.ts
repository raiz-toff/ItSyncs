/**
 * The spec's baseline (T084): server epoch E1, vault V with its journal head at 100, devices A and B
 * paired, online and synced with an empty queue and their cursor at 100, and file F (`F1`, at
 * `notes/a.md`) at revision R1 holding content C1.
 *
 * Everything is built by the server's own journal code: the revision, entry and file come from the
 * revision builders, the history check at 100 from the real chain, and every epoch, lineage and
 * position a device holds is tagged by the run's own crypto port for that device. So the starting
 * state passes Table R checks 4a and 4b for real, and A's next edit commits as R2 at sequence 101.
 *
 * The journal holds one entry, F's create at sequence 100, chained straight from `check(0)`. The
 * spec fixes the head, not how many entries came before it, and a sequence may rise by more than
 * one. The ledger accepts the jump because the harness seeded it (G8).
 *
 * Timing. The server applies a restart gap of at least 2^32 to every vault it finds at startup
 * (startup step 4). The baseline is a running server whose next sequence is 101, so the vault is
 * seeded once the server serves, and the server reads it from its store on the next request, as it
 * does for any vault. The devices are left down until their stores and vaults are seeded, so each
 * one boots into the synced state. Every seed is a step of the schedule, so a baseline run replays
 * exactly.
 */
import {
  type ContentHash,
  type Counter,
  type DeviceId,
  type DeviceSyncState,
  type EpochId,
  type FileId,
  fileIdFromBytes,
  type HistoryCheck,
  type LineageId,
  lineageIdFromBytes,
  type OperationId,
  operationIdFromBytes,
  type RevisionId,
  revisionIdFromBytes,
  type Seq,
  sha256ContentHash,
  toByteSize,
  toCounter,
  toSafeCount,
  toSeq,
  toServerTimeMs,
  utf8Encode,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import type {
  DeviceRecord,
  EpochRecord,
  LineageRecord,
  OperationRecord,
  PendingPlainChange,
} from "@obsidockd/server-core";
import {
  type Audience,
  type BuiltRevision,
  buildEntry,
  buildRevision,
  genesis,
  genesisPosition,
  nextCheck,
  positionRecord,
  presentable,
  signEpoch,
  signLineage,
  signPosition,
} from "@obsidockd/server-core/journal";
import { SCRIPTED_EPOCH, SCRIPTED_VAULT, type ScriptedRun } from "@obsidockd/sim-kernel";

/** The spec's baseline, by the names the spec gives it. */
export interface Baseline {
  /** E1. */
  readonly epoch: EpochId;
  /** V. */
  readonly vault: VaultId;
  /** The journal head, and every device's cursor. */
  readonly head: Seq;
  /** The history check at the head, from the real chain. */
  readonly headCheck: HistoryCheck;
  /** The devices paired and synced, A and B unless the world names others. */
  readonly devices: readonly DeviceId[];
  /** F's file ID, F1. */
  readonly file: FileId;
  /** F's path. */
  readonly path: VaultPath;
  /** F's current revision, R1. */
  readonly revision: RevisionId;
  /** C1, F's content at R1. */
  readonly content: string;
  readonly contentHash: ContentHash;
  /** The seeded operation that created F at R1. */
  readonly operation: OperationId;
  /** Each device's current lineage. */
  readonly lineages: ReadonlyMap<DeviceId, LineageId>;
}

/** E1 is the epoch the scripted server starts in. */
export const BASELINE_EPOCH: EpochId = SCRIPTED_EPOCH;
export const BASELINE_HEAD: Seq = toSeq(100n);
export const BASELINE_PATH = "notes/a.md" as VaultPath;
/** C1. */
export const BASELINE_CONTENT = "content one";

const id16 = (byte: number): Uint8Array => new Uint8Array(16).fill(byte);

/** F1. */
export const BASELINE_FILE: FileId = fileIdFromBytes(id16(0xf1));
/** R1. */
export const BASELINE_REVISION: RevisionId = revisionIdFromBytes(id16(0xa1));
/** The operation that created F, which the harness seeded (G5). */
export const BASELINE_OPERATION: OperationId = operationIdFromBytes(id16(0x0f));

/** The counter each device last used, which the server recorded as its last accepted. */
const BASELINE_COUNTER: Counter = toCounter(1n);

function lineageOf(index: number): LineageId {
  return lineageIdFromBytes(id16(0x10 + index));
}

function storeStampOf(index: number): Uint8Array {
  return id16(0x50 + index);
}

/** The server's record of a paired device that has synced to the head. */
function deviceRecordOf(device: DeviceId, lineage: LineageId): DeviceRecord {
  return {
    deviceId: device,
    vaultId: SCRIPTED_VAULT,
    currentLineage: lineage,
    lastCounter: BASELINE_COUNTER,
    lastRequestDigest: null,
    lastDeclaredCursor: BASELINE_HEAD,
    reconcileOpen: false,
    cursorAdvancedAt: null,
    lastAckAt: null,
    report: null,
    lastContactAt: null,
    lastRejection: null,
    flags: [],
  };
}

/** F's create at R1, as the server's revision builder makes it. */
export function buildBaselineRevision(run: ScriptedRun): BuiltRevision {
  const bytes = utf8Encode(BASELINE_CONTENT);
  return buildRevision({
    vault: SCRIPTED_VAULT,
    before: null,
    latest: null,
    revisionId: BASELINE_REVISION,
    fileId: BASELINE_FILE,
    path: BASELINE_PATH,
    canonicalKey: run.paths.canonicalKey(BASELINE_PATH),
    contentHash: sha256ContentHash(bytes),
    size: toByteSize(bytes.length),
    state: "live",
    changes: ["content", "path"],
    origin: "device",
    operationId: BASELINE_OPERATION,
    seq: BASELINE_HEAD,
    base: null,
  });
}

/**
 * Seeds the baseline into a run whose devices have not started (`deferDeviceStart`). Returns once
 * every device has booted into it and the run has settled. Only `devices` are paired and started:
 * any other device of the run stays a spare that has never started.
 */
export function seedBaseline(
  run: ScriptedRun,
  devices: readonly DeviceId[] = run.devices,
): Baseline {
  if (!run.deferDeviceStart) {
    throw new RangeError("the baseline is seeded before the devices start (deferDeviceStart)");
  }
  const vault = SCRIPTED_VAULT;
  const epoch = BASELINE_EPOCH;
  const path = BASELINE_PATH;
  const bytes = utf8Encode(BASELINE_CONTENT);
  const contentHash = sha256ContentHash(bytes);
  const size = toByteSize(bytes.length);
  const lineages = new Map(devices.map((device, index) => [device, lineageOf(index)]));

  // The server reaches `serving` with no vault, so the vault gets no restart gap.
  run.apply({ kind: "settle" });

  // F's create at the head, built and chained by the server's own code.
  const { revision, file } = buildBaselineRevision(run);
  const entry = buildEntry({
    vault,
    seq: BASELINE_HEAD,
    kind: "create",
    operationId: BASELINE_OPERATION,
    revisions: [revision],
  });
  const headCheck = nextCheck(genesis(vault), presentable(entry, [revision], epoch));
  const operation: OperationRecord = {
    vaultId: vault,
    operationId: BASELINE_OPERATION,
    kind: "create",
    target: { kind: "path", path },
    base: null,
    contentHash,
    outcome: "committed",
    result: {
      file: BASELINE_FILE,
      currentPath: path,
      contentHash,
      revision: BASELINE_REVISION,
      position: { seq: BASELINE_HEAD, check: headCheck },
    },
    decidedAtHead: BASELINE_HEAD,
  };
  const plain: PendingPlainChange = {
    vaultId: vault,
    seq: BASELINE_HEAD,
    fileId: BASELINE_FILE,
    ordinal: toSafeCount(0),
    action: "write",
    fromPath: null,
    toPath: path,
    contentHash,
    state: "pending",
    preservedDiskHashes: [],
  };
  const firstEpoch: EpochRecord = {
    epoch,
    status: "current",
    origin: "issued",
    cause: "first-start",
    createdAt: toServerTimeMs(0),
  };

  // The server: the vault opened at check(0) under E1, each device paired, then F committed.
  const server = run.serverStore;
  const head0 = toSeq(0n);
  run.seedServerCommit({
    vault,
    expect: { head: head0, files: [] },
    vaultUpdate: {
      nextSeq: toSeq(1n),
      head: head0,
      headCheck: genesis(vault),
      entryCount: toSafeCount(0),
    },
    position: genesisPosition(vault),
    epochs: [firstEpoch],
  });
  for (const device of devices) {
    const lineage = lineages.get(device) as LineageId;
    const record: LineageRecord = { lineage, deviceId: device, epoch, status: "current" };
    run.seedServerCommit({
      vault,
      expect: { head: head0, files: [] },
      device: deviceRecordOf(device, lineage),
      lineages: [record],
    });
    run.auth.bindLineage(device, lineage);
  }
  // Write order (O2): the blob, then the journal commit, then the plain file.
  server.storeContent({ vault, hash: contentHash, size, source: { kind: "bytes", bytes } });
  run.seedServerCommit({
    vault,
    expect: { head: head0, files: [{ file: BASELINE_FILE, latestRevision: "absent" }] },
    vaultUpdate: {
      nextSeq: toSeq(BASELINE_HEAD + 1n),
      head: BASELINE_HEAD,
      headCheck,
      entryCount: toSafeCount(1),
    },
    entry,
    revisions: [revision],
    files: [file],
    position: positionRecord(vault, BASELINE_HEAD, headCheck),
    operation,
    pendingPlain: [plain],
  });
  const written = server.applyPlainFile(plain);
  if (written.kind !== "applied") throw new Error(`the baseline plain file was ${written.kind}`);

  // Each device: synced at the head, F bound at R1 and on disk, then started.
  devices.forEach((device, index) => {
    const to: Audience = { vault, device };
    const at100 = signPosition(run.cryptoPort, to, epoch, BASELINE_HEAD, headCheck);
    const state: DeviceSyncState = {
      storeStamp: storeStampOf(index),
      epoch: signEpoch(run.cryptoPort, to, epoch),
      lineage: signLineage(run.cryptoPort, to, lineages.get(device) as LineageId, epoch),
      counter: BASELINE_COUNTER,
      cursor: at100,
      seen: at100,
      outstanding: null,
      lastPull: { atHead: true, epoch },
      firstPullPending: false,
      coldStart: null,
    };
    run.seedDeviceCommit(device, {
      state,
      putBindings: [
        {
          fileId: BASELINE_FILE,
          path,
          canonicalKey: run.paths.canonicalKey(path),
          base: { revision: BASELINE_REVISION, epoch },
          baseHash: contentHash,
          heldContentSeq: BASELINE_HEAD,
          lastAck: null,
          appliedSeq: BASELINE_HEAD,
          needsCurrent: false,
          pending: null,
        },
      ],
    });
    run.deviceDoubles(device).vault.seedFile(path, bytes);
  });
  for (const device of devices) run.apply({ kind: "start-device", device });
  run.apply({ kind: "settle" });

  return {
    epoch,
    vault,
    head: BASELINE_HEAD,
    headCheck,
    devices: [...devices],
    file: BASELINE_FILE,
    path,
    revision: BASELINE_REVISION,
    content: BASELINE_CONTENT,
    contentHash,
    operation: BASELINE_OPERATION,
    lineages,
  };
}
