/**
 * Seeding a large synced vault, for a scenario whose claim is about its size (SP-059, SP-149,
 * SP-248).
 *
 * Making that many files through real creates would make the scenario about pushing, and costs far
 * too long. So each file is built as the baseline builds F: its create revision, entry and file come
 * from the server's own revision builders, the history check from the real chain, the content is
 * stored before the commit and the plain file written after it (write order O2), and the operation
 * is the harness's own, which the ledger accepts (G8). A device named here gets a binding for every
 * file at its create revision, the file on disk, and its cursor at the new head, signed by the run's
 * own crypto port for that device, exactly as the baseline seeds F on each device.
 *
 * Every piece is an ordinary seeding step, seen by the ledger exactly as on its own. The steps go to
 * the kernel as one `seed-batch`, so the invariants are checked once after the last instead of once
 * per file.
 */
import {
  type ContentHash,
  type DeviceId,
  type FileId,
  fileIdFromBytes,
  type HistoryCheck,
  operationIdFromBytes,
  type RevisionId,
  revisionIdFromBytes,
  type Seq,
  sha256ContentHash,
  toByteSize,
  toSafeCount,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type {
  CommitTransaction,
  OperationRecord,
  PendingPlainChange,
} from "@obsidockd/server-core";
import {
  buildEntry,
  buildRevision,
  nextCheck,
  positionRecord,
  presentable,
  signPosition,
} from "@obsidockd/server-core/journal";
import {
  SCRIPTED_VAULT,
  type ScriptedRun,
  SERVER_NODE,
  type SeedBatchStep,
  type SeededCreate,
} from "@obsidockd/sim-kernel";

/** A 16-byte ID: a tag byte, then the index, so seeded IDs never meet the baseline's or each other's. */
function seededId(tag: number, index: number): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes[0] = tag;
  new DataView(bytes.buffer).setUint32(1, index);
  return bytes;
}

const FILE_TAG = 0xd0;
const REVISION_TAG = 0xd1;
const OPERATION_TAG = 0xd2;

export interface SyncedFilesSpec {
  /** How many files to seed. */
  readonly count: number;
  /** The path of the file with this index, from 1. Every path must be new to the vault. */
  readonly path: (index: number) => string;
  /** Its content. */
  readonly content: (index: number) => string;
  /**
   * The devices that hold every file synced: bound at its create revision, on disk, and their
   * cursor at the new head. Each must be down. Defaults to none, a vault only the server holds.
   */
  readonly devices?: readonly DeviceId[];
  /**
   * How the server side is seeded. `direct`, the default, places every file in one write of the
   * store (`seed-server-creates`). `store` runs each file's three seeding steps through the store
   * one at a time, which costs time growing with the square of the vault; it is kept to prove the two
   * leave the same state.
   */
  readonly via?: "direct" | "store";
}

export interface SeededFile {
  readonly file: FileId;
  readonly path: VaultPath;
  readonly revision: RevisionId;
  readonly contentHash: ContentHash;
  readonly seq: Seq;
}

export interface SeededVault {
  readonly head: Seq;
  readonly headCheck: HistoryCheck;
  readonly files: readonly SeededFile[];
}

/**
 * Seeds `count` files, each created at the next sequence after the server's head and synced to the
 * devices named, as one step of the run. The server must be serving its vault.
 */
export function seedSyncedFiles(run: ScriptedRun, spec: SyncedFilesSpec): SeededVault {
  const devices = spec.devices ?? [];
  if (!run.driver.isUp(SERVER_NODE))
    throw new RangeError("the server must be up to seed its vault");
  for (const device of devices) {
    if (run.driver.isUp(device)) throw new RangeError(`device ${device} must be down to be seeded`);
  }
  const tables = run.serverTables();
  const vault = SCRIPTED_VAULT;
  const opened = tables.vaults.get(vault);
  if (opened === undefined) throw new RangeError("the server has no vault to seed");
  const epoch = tables.meta.currentEpoch;

  let head = opened.head;
  let headCheck = opened.headCheck;
  let entryCount = Number(opened.entryCount);
  const steps: SeedBatchStep[] = [];
  const creates: SeededCreate[] = [];
  const seeded: SeededFile[] = [];
  const contents: Uint8Array[] = [];

  for (let index = 1; index <= spec.count; index += 1) {
    const path = spec.path(index) as VaultPath;
    const bytes = utf8Encode(spec.content(index));
    const contentHash = sha256ContentHash(bytes);
    const size = toByteSize(bytes.length);
    const seq = toSeq(head + 1n);
    const file = fileIdFromBytes(seededId(FILE_TAG, index));
    const operationId = operationIdFromBytes(seededId(OPERATION_TAG, index));
    const { revision, file: record } = buildRevision({
      vault,
      before: null,
      latest: null,
      revisionId: revisionIdFromBytes(seededId(REVISION_TAG, index)),
      fileId: file,
      path,
      canonicalKey: run.paths.canonicalKey(path),
      contentHash,
      size,
      state: "live",
      changes: ["content", "path"],
      origin: "device",
      operationId,
      seq,
      base: null,
    });
    const entry = buildEntry({ vault, seq, kind: "create", operationId, revisions: [revision] });
    const check = nextCheck(headCheck, presentable(entry, [revision], epoch));
    const operation: OperationRecord = {
      vaultId: vault,
      operationId,
      kind: "create",
      target: { kind: "path", path },
      base: null,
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
    const plain: PendingPlainChange = {
      vaultId: vault,
      seq,
      fileId: file,
      ordinal: toSafeCount(0),
      action: "write",
      fromPath: null,
      toPath: path,
      contentHash,
      state: "pending",
      preservedDiskHashes: [],
    };
    entryCount += 1;
    const transaction: CommitTransaction = {
      vault,
      expect: { head, files: [{ file, latestRevision: "absent" }] },
      vaultUpdate: {
        nextSeq: toSeq(seq + 1n),
        head: seq,
        headCheck: check,
        entryCount: toSafeCount(entryCount),
      },
      entry,
      revisions: [revision],
      files: [record],
      position: positionRecord(vault, seq, check),
      operation,
      pendingPlain: [plain],
    };
    creates.push({ bytes, transaction });
    // Write order (O2): the blob, then the journal commit, then the plain file.
    if (spec.via === "store")
      steps.push(
        {
          kind: "seed",
          target: { double: "server-store" },
          method: "storeContent",
          args: [{ vault, hash: contentHash, size, source: { kind: "bytes", bytes } }],
        },
        { kind: "seed-server-commit", transaction },
        {
          kind: "seed",
          target: { double: "server-store" },
          method: "applyPlainFile",
          args: [plain],
        },
      );
    head = seq;
    headCheck = check;
    seeded.push({ file, path, revision: revision.revisionId, contentHash, seq });
    contents.push(bytes);
  }

  if (spec.via !== "store") steps.push({ kind: "seed-server-creates", creates });
  for (const device of devices) {
    const state = run.syncStateOf(device);
    if (state === null) throw new RangeError(`device ${device} holds no sync state to seed`);
    const at = signPosition(run.cryptoPort, { vault, device }, epoch, head, headCheck);
    steps.push({
      kind: "seed-device-commit",
      device,
      transaction: {
        state: { ...state, cursor: at, seen: at },
        putBindings: seeded.map((file) => ({
          fileId: file.file,
          path: file.path,
          canonicalKey: run.paths.canonicalKey(file.path),
          base: { revision: file.revision, epoch },
          baseHash: file.contentHash,
          heldContentSeq: file.seq,
          lastAck: null,
          appliedSeq: file.seq,
          needsCurrent: false,
          pending: null,
        })),
      },
    });
    seeded.forEach((file, index) => {
      steps.push({
        kind: "seed",
        target: { double: "device-vault", device },
        method: "seedFile",
        args: [file.path, contents[index]],
      });
    });
  }

  run.seedBatch(steps);
  // The batch hands back nothing, so the plain files are read back to prove each was written.
  const pending = [...run.serverTables().pending.values()].filter(
    (change) => change.vaultId === vault && change.seq > opened.head && change.state !== "applied",
  );
  if (pending.length > 0) throw new Error(`${pending.length} seeded plain files were not written`);
  return { head, headCheck, files: seeded };
}
