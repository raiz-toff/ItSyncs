/** The port's reads. Each sees committed and flushed records only (rule 3). */
import {
  type EpochId,
  type FileId,
  historyCheckFromBytes,
  type JournalEntry as PresentableEntry,
  type RevisionId,
  type Seq,
  toByteSize,
  toSafeCount,
  toSeq,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import type {
  BootFacts,
  ColdStartRecord,
  DeleteHold,
  DeviceRecord,
  DeviceStateFacts,
  DiskFindingRecord,
  EpochRecord,
  File,
  JournalEntry,
  LineageRecord,
  ManifestFacts,
  ManifestQuery,
  OperationRecord,
  OpFacts,
  OpFactsQuery,
  PageFacts,
  PageQuery,
  PendingPlainChange,
  PositionRecord,
  RequestFacts,
  RequestFactsQuery,
  Revision,
  StateAtPage,
  StateAtQuery,
  UndoPoint,
  VaultRestoreJob,
} from "@obsidockd/server-core";
import type { BlobStore } from "./blobs.js";
import { decodeRecord } from "./codec.js";
import type { Read, Row } from "./database.js";
import { ancestorsOf } from "./names.js";
import {
  byApplyOrder,
  changeKey,
  fileOf,
  headOf,
  LATEST_AT,
  pathsConflict,
  pathsOf,
  pendingOf,
  positionOf,
  readMeta,
  retentionFloorOf,
  revisionOf,
  textOrder,
  toChange,
  toFile,
  toRevision,
  toVault,
  vaultOf,
} from "./tables.js";

const DEFAULT_PAGE_SIZE = 100;
const NO_CHECK = historyCheckFromBytes(new Uint8Array(32));
const REMEMBERED_TOTALS = 64;

const recordOf = <T>(row: Row): T => decodeRecord<T>(row.record);

export interface ReadParts {
  readonly read: Read;
  readonly blobs: BlobStore;
  /** The changes pending since before this store opened (FR-135). It shrinks as they apply. */
  readonly unfinishedAtStartup: ReadonlySet<string>;
  readonly quotaReached: (vault: VaultId) => boolean;
}

export class StoreReads {
  readonly #read: Read;
  readonly #blobs: BlobStore;
  readonly #unfinishedAtStartup: ReadonlySet<string>;
  readonly #quotaReached: (vault: VaultId) => boolean;
  /** How many files were live at a position. Nothing committed later changes that number. */
  readonly #totals = new Map<string, number>();

  constructor(parts: ReadParts) {
    this.#read = parts.read;
    this.#blobs = parts.blobs;
    this.#unfinishedAtStartup = parts.unfinishedAtStartup;
    this.#quotaReached = parts.quotaReached;
  }

  boot(): BootFacts {
    const meta = readMeta(this.#read);
    const secret = this.#read.get("SELECT max(generation) AS generation FROM secret");
    const running = this.#read
      .all("SELECT record FROM jobs WHERE state = 'running' ORDER BY job")
      .map(recordOf<VaultRestoreJob>);
    return {
      meta,
      epochs: this.#read.all("SELECT record FROM epochs ORDER BY epoch").map(recordOf<EpochRecord>),
      vaults: this.#read
        .all("SELECT * FROM vaults")
        .map(toVault)
        .sort((a, b) => textOrder(a.vaultId, b.vaultId)),
      secretStatus: Number(secret?.generation) === meta.secretGeneration ? "current" : "replaced",
      ...(running.length === 0 ? {} : { runningJobs: running }),
    };
  }

  requestFacts(query: RequestFactsQuery): RequestFacts {
    const read = this.#read;
    const device = read.get(
      "SELECT record FROM devices WHERE vault = ? AND device = ?",
      query.vault,
      query.device,
    );
    const coldStart =
      query.coldStartId === null
        ? undefined
        : read.get(
            "SELECT record FROM cold_starts WHERE device = ? AND cold_start = ?",
            query.device,
            query.coldStartId,
          );
    return {
      meta: readMeta(read),
      vault: vaultOf(read, query.vault),
      device: device === undefined ? null : recordOf<DeviceRecord>(device),
      epochRecords: query.epochs.flatMap((epoch) => this.#epoch(epoch)),
      lineageRecords: query.lineages.flatMap((lineage) => {
        const row = read.get("SELECT record FROM lineages WHERE lineage = ?", lineage);
        return row === undefined ? [] : [recordOf<LineageRecord>(row)];
      }),
      positionRecords: this.#positions(query.vault, query.positions),
      coldStart: coldStart === undefined ? null : recordOf<ColdStartRecord>(coldStart),
      plainFilesPending: this.#plainFilesKeepVaultClosed(query.vault),
    };
  }

  #epoch(epoch: EpochId): EpochRecord[] {
    const row = this.#read.get("SELECT record FROM epochs WHERE epoch = ?", epoch);
    return row === undefined ? [] : [recordOf<EpochRecord>(row)];
  }

  #positions(vault: VaultId, seqs: readonly Seq[]): PositionRecord[] {
    return seqs.flatMap((seq) => positionOf(this.#read, vault, seq) ?? []);
  }

  /**
   * Only a change left unfinished at startup keeps the vault closed (FR-135, Table R check 4). A
   * step whose last attempt found its file changed on disk does not, because the disk check decides
   * that file, and neither does a step waiting behind one.
   */
  #plainFilesKeepVaultClosed(vault: VaultId): boolean {
    if (this.#unfinishedAtStartup.size === 0) return false;
    const decidedByDiskCheck: string[] = [];
    const rows = this.#read.all(
      `SELECT * FROM plain_changes INDEXED BY plain_changes_pending_target
       WHERE vault = ? AND state = 'pending' ORDER BY seq, ordinal, file`,
      vault,
    );
    for (const row of rows) {
      const change = toChange(row);
      const paths = pathsOf(change);
      const behind = paths.some((path) => decidedByDiskCheck.some((d) => pathsConflict(d, path)));
      if (row.last_result === "disk-changed" || behind) decidedByDiskCheck.push(...paths);
      else if (this.#unfinishedAtStartup.has(changeKey(change))) return true;
    }
    return false;
  }

  opFacts(query: OpFactsQuery): OpFacts {
    const read = this.#read;
    const { vault } = query;
    const known = vaultOf(read, vault);
    const operation = read.get(
      "SELECT record FROM operations WHERE vault = ? AND operation = ?",
      vault,
      query.operationId,
    );
    const heldSizes = query.hashes.flatMap((hash) => {
      const size = this.#blobs.heldSize(vault, hash);
      return size === null ? [] : [{ hash, size: toByteSize(size) }];
    });
    return {
      head: known?.head ?? toSeq(0n),
      meta: readMeta(read),
      vault: known,
      operation: operation === undefined ? null : recordOf<OperationRecord>(operation),
      file: query.file === null ? null : fileOf(read, vault, query.file),
      files: (query.files ?? []).flatMap((file) => fileOf(read, vault, file) ?? []),
      revisions: query.revisions.flatMap((id) => revisionOf(read, vault, id) ?? []),
      liveFiles: this.#liveFilesAt(query),
      copies: this.#copies(query),
      history: this.#history(query),
      heldHashes: heldSizes.map(({ hash }) => hash),
      heldSizes,
      holds: this.#holds(query),
      findings: this.#findings(query),
      plainChanges: this.#plainChangesAt(vault, query.plainAt ?? []),
      quotaReached: this.#quotaReached(vault),
      ...this.#restoreFacts(query),
    };
  }

  /** The live files at these keys or paths, or above or below one of the paths, in file ID order. */
  #liveFilesAt(query: OpFactsQuery): File[] {
    const { vault } = query;
    const found = new Map<FileId, File>();
    const add = (rows: readonly Row[]): void => {
      for (const row of rows) found.set(row.file as FileId, toFile(row));
    };
    const at = (path: string): void =>
      add(
        this.#read.all(
          "SELECT * FROM files WHERE vault = ? AND path = ? AND state = 'live'",
          vault,
          path,
        ),
      );
    for (const key of query.canonicalKeys) {
      add(
        this.#read.all(
          "SELECT * FROM files WHERE vault = ? AND canonical_key = ? AND state = 'live'",
          vault,
          key,
        ),
      );
    }
    for (const path of query.paths) {
      at(path);
      for (const ancestor of ancestorsOf(path)) at(ancestor);
      // Every path below starts with the path and "/", and "0" is the character after "/".
      add(
        this.#read.all(
          `SELECT * FROM files WHERE vault = ? AND path > ? AND path < ? AND state = 'live'`,
          vault,
          `${path}/`,
          `${path}0`,
        ),
      );
    }
    return [...found.values()].sort((a, b) => textOrder(a.fileId, b.fileId));
  }

  #copies({ vault, copiesOf, copiesAt }: OpFactsQuery): File[] {
    const found = new Map<FileId, File>();
    // With one `OR`, or no index named, SQLite goes through every file of the vault.
    const add = (index: string, column: string, value: string | undefined): void => {
      if (value === undefined) return;
      const rows = this.#read.all(
        `SELECT * FROM files INDEXED BY ${index}
         WHERE vault = ? AND ${column} = ? AND state = 'live'`,
        vault,
        value,
      );
      for (const file of rows.map(toFile)) found.set(file.fileId, file);
    };
    add("files_by_copied_file", "copy_of_file", copiesOf);
    add("files_by_copied_key", "copy_of_key", copiesAt);
    return [...found.values()].sort((a, b) => textOrder(a.fileId, b.fileId));
  }

  /** The revisions Table K matches, only while retention keeps them (FR-069). */
  #history({ vault, historyOf }: OpFactsQuery): Revision[] {
    if (historyOf === undefined) return [];
    const floor = retentionFloorOf(this.#read, vault);
    return this.#read
      .all(
        `SELECT r.* FROM revisions r
         WHERE r.vault = ? AND r.hash = ?
           AND (r.canonical_key = ? OR EXISTS (
             SELECT 1 FROM files f
             WHERE f.vault = r.vault AND f.file = r.file AND f.state = 'live'
               AND f.canonical_key = ?))
         ORDER BY r.seq, r.ordinal`,
        vault,
        historyOf.hash,
        historyOf.canonicalKey,
        historyOf.canonicalKey,
      )
      .map(toRevision)
      .filter((revision) => revision.seq >= floor || this.#keptBelowFloor(vault, revision));
  }

  #keptBelowFloor(vault: VaultId, revision: Revision): boolean {
    const read = this.#read;
    const pinned = read.get(
      "SELECT 1 AS found FROM pins WHERE vault = ? AND hash = ?",
      vault,
      revision.contentHash,
    );
    if (pinned !== undefined) return true;
    const newer = read.get(
      "SELECT 1 AS found FROM revisions WHERE vault = ? AND file = ? AND ordinal > ? LIMIT 1",
      vault,
      revision.fileId,
      revision.fileOrdinal,
    );
    if (newer === undefined) return true;
    return liveAtUndoPoint(read, vault, "r.revision = ?", revision.revisionId);
  }

  #holds(query: OpFactsQuery): DeleteHold[] {
    const rows = this.#read.all(
      `SELECT rowid AS added, hold, record FROM holds
       WHERE vault = ? AND (operation = ? OR file = ?
         OR hold IN (SELECT value FROM json_each(?)))
       ORDER BY added`,
      query.vault,
      query.operationId,
      query.file,
      JSON.stringify(query.holdIds ?? []),
    );
    return rows.map(recordOf<DeleteHold>);
  }

  #findings(query: OpFactsQuery): DiskFindingRecord[] {
    const rows = this.#read.all(
      `SELECT record FROM findings
       WHERE vault = ? AND (path IN (SELECT value FROM json_each(?))
         OR finding IN (SELECT value FROM json_each(?))
         OR (? = 1 AND state IN ('held', 'flagged')))
       ORDER BY finding`,
      query.vault,
      JSON.stringify(query.findingsAt ?? []),
      JSON.stringify(query.findingIds ?? []),
      query.openFindings === true ? 1 : 0,
    );
    return rows.map(recordOf<DiskFindingRecord>);
  }

  #plainChangesAt(vault: VaultId, paths: readonly VaultPath[]): PendingPlainChange[] {
    const found = new Map<string, PendingPlainChange>();
    for (const path of paths) {
      // As a `UNION`, SQLite would go through every change of the vault.
      const rows = [
        ...this.#read.all(
          `SELECT * FROM plain_changes INDEXED BY plain_changes_by_source
           WHERE vault = ? AND from_path = ?`,
          vault,
          path,
        ),
        ...this.#read.all(
          `SELECT * FROM plain_changes INDEXED BY plain_changes_by_target
           WHERE vault = ? AND to_path = ?`,
          vault,
          path,
        ),
      ];
      for (const row of rows) {
        const change = toChange(row);
        found.set(changeKey(change), change);
      }
    }
    return [...found.values()].sort(byApplyOrder);
  }

  /** The section 4.7 facts a query asked for, and no field at all for one it did not ask. */
  #restoreFacts(
    query: OpFactsQuery,
  ): Pick<OpFacts, "undoPoints" | "restoreJobs" | "operationRevisions" | "positionRecords"> {
    const read = this.#read;
    const { vault } = query;
    const operations = query.operationRevisions ?? [];
    const positions = query.positions ?? [];
    return {
      ...(query.restoreJobs === true
        ? {
            undoPoints: read
              .all("SELECT record FROM undo_points WHERE vault = ? ORDER BY undo_point", vault)
              .map(recordOf<UndoPoint>),
            restoreJobs: read
              .all("SELECT record FROM jobs WHERE vault = ? ORDER BY job", vault)
              .map(recordOf<VaultRestoreJob>),
          }
        : {}),
      ...(operations.length > 0
        ? {
            operationRevisions: read
              .all(
                `SELECT * FROM revisions
                 WHERE vault = ? AND operation IN (SELECT value FROM json_each(?))
                 ORDER BY file, ordinal`,
                vault,
                JSON.stringify(operations),
              )
              .map(toRevision),
          }
        : {}),
      ...(positions.length > 0 ? { positionRecords: this.#positions(vault, positions) } : {}),
    };
  }

  page(query: PageQuery): PageFacts {
    const read = this.#read;
    const { vault } = query;
    const pageSize = Math.max(1, query.pageSize ?? DEFAULT_PAGE_SIZE);
    const after = query.memberOffset !== null ? "seq >= ?" : "seq > ?";
    const count = read.get(
      `SELECT count(*) AS entries FROM entries WHERE vault = ? AND ${after}`,
      vault,
      query.after,
    );
    const remaining = Number(count?.entries);
    const rows = read.all(
      `SELECT * FROM entries WHERE vault = ? AND ${after} ORDER BY seq LIMIT ?`,
      vault,
      query.after,
      pageSize,
    );
    const { currentEpoch } = readMeta(read);
    const entries: PresentableEntry[] = [];
    let used = 0;
    let finished = 0;
    let offset: number = query.memberOffset ?? 0;
    let continuation: PageFacts["continuation"] = null;
    for (const row of rows) {
      if (used >= pageSize) break;
      const members = Number(row.member_count);
      const take = members === 0 ? 0 : Math.min(pageSize - used, members - offset);
      entries.push(this.#present(row, currentEpoch, offset, take));
      used += members === 0 ? 1 : take;
      if (offset + take < members) {
        const seq = toSeq(row.seq as bigint);
        continuation = { seq, memberOffset: toSafeCount(offset + take) };
        break;
      }
      offset = 0;
      finished++;
    }
    const start = this.#positionAt(vault, query.after);
    const last = entries.at(-1);
    return {
      entries,
      head: this.#positionAt(vault, headOf(read, vault)),
      start,
      end: last === undefined ? start : this.#positionAt(vault, last.seq),
      remainingBeforePage: toSafeCount(remaining),
      more: continuation !== null || finished < remaining,
      continuation,
    };
  }

  #positionAt(vault: VaultId, seq: Seq): PositionRecord {
    return positionOf(this.#read, vault, seq) ?? { vaultId: vault, seq, check: NO_CHECK };
  }

  /** Presents an entry, holding only the named members when it is a folder move. */
  #present(row: Row, epoch: EpochId, offset: number, take: number): PresentableEntry {
    const read = this.#read;
    const vault = row.vault as VaultId;
    const seq = toSeq(row.seq as bigint);
    const entry = recordOf<Omit<JournalEntry, "revisions" | "members">>(row);
    const whole = row.member_count === 0n;
    const members = whole
      ? []
      : read.all(
          `SELECT * FROM entry_members
           WHERE vault = ? AND seq = ? AND position >= ? AND position < ? ORDER BY position`,
          vault,
          seq,
          offset,
          offset + take,
        );
    const named = JSON.stringify(members.map((member) => member.revision));
    const revisions = read.all(
      `SELECT r.* FROM entry_revisions e
       JOIN revisions r ON r.vault = e.vault AND r.revision = e.revision
       WHERE e.vault = ? AND e.seq = ?
         AND (? = 1 OR e.revision IN (SELECT value FROM json_each(?)))
       ORDER BY e.position`,
      vault,
      seq,
      whole ? 1 : 0,
      named,
    );
    return {
      epoch,
      seq,
      kind: entry.kind,
      file: entry.fileId,
      revisions: revisions.map(toRevision).map((revision) => ({
        revisionId: revision.revisionId,
        file: revision.fileId,
        parents: revision.parents,
        contentHash: revision.contentHash,
        size: revision.size,
        path: revision.path,
        state: revision.state,
        changes: revision.changes,
        origin: revision.origin,
        role: revision.role,
      })),
      members: members.map((member) => ({
        file: member.file as FileId,
        revision: member.revision as RevisionId,
        fromPath: member.from_path as VaultPath,
        toPath: member.to_path as VaultPath,
      })),
      operationId: entry.operationId,
      autoMerged: entry.autoMerged,
      holdId: entry.holdId,
      envelope: null,
    };
  }

  /** The revisions live at a position, one a file, in file ID order, those after the token. */
  #liveAt(vault: VaultId, position: Seq, after: string, limit: number): Revision[] {
    return this.#read
      .all(
        `SELECT r.* FROM revisions r
         WHERE r.vault = ? AND r.file > ? AND r.seq <= ? AND r.state = 'live' AND ${LATEST_AT}
         ORDER BY r.file LIMIT ?`,
        vault,
        after,
        position,
        position,
        limit,
      )
      .map(toRevision);
  }

  #totalAt(vault: VaultId, position: Seq): number {
    const name = `${position}\u0000${vault}`;
    const known = this.#totals.get(name);
    if (known !== undefined) return known;
    const row = this.#read.get(
      `SELECT count(*) AS files FROM revisions r
       WHERE r.vault = ? AND r.seq <= ? AND r.state = 'live' AND ${LATEST_AT}`,
      vault,
      position,
      position,
    );
    const total = Number(row?.files);
    // Above the head more revisions may still come, so only a position at or below it is kept.
    if (position <= headOf(this.#read, vault)) {
      if (this.#totals.size >= REMEMBERED_TOTALS) this.#totals.clear();
      this.#totals.set(name, total);
    }
    return total;
  }

  manifest(query: ManifestQuery): ManifestFacts {
    const read = this.#read;
    const { vault } = query;
    const token = query.pageToken === null ? null : /^(\d+)\|([^|]*)$/.exec(query.pageToken);
    if (query.pageToken !== null && token === null) return { kind: "snapshot-expired" };
    const head = headOf(read, vault);
    const named = token === null ? (query.snapshot ?? head) : BigInt(token[1] as string);
    const limits = read.get("SELECT snapshot_floor FROM vaults WHERE vault = ?", vault);
    const floor = (limits?.snapshot_floor as bigint | undefined) ?? 0n;
    if (named < floor || named > head) return { kind: "snapshot-expired" };
    const snapshot = toSeq(named);
    const position = positionOf(read, vault, snapshot);
    if (position === null) return { kind: "snapshot-expired" };
    const size = Math.max(1, query.pageSize ?? DEFAULT_PAGE_SIZE);
    const found = this.#liveAt(vault, snapshot, token?.[2] ?? "", size + 1);
    const page = found.slice(0, size);
    const last = page.at(-1);
    return {
      kind: "page",
      snapshot: position,
      totalFiles: toSafeCount(this.#totalAt(vault, snapshot)),
      files: page.map((revision) => ({
        file: revision.fileId,
        path: revision.path,
        revision: revision.revisionId,
        hash: revision.contentHash,
        size: revision.size,
        lastSeq: revision.seq,
      })),
      nextPageToken:
        found.length > page.length && last !== undefined ? `${snapshot}|${last.fileId}` : null,
    };
  }

  stateAt(query: StateAtQuery): StateAtPage {
    const { vault, position } = query;
    const size = Math.max(1, query.pageSize ?? DEFAULT_PAGE_SIZE);
    const found = this.#liveAt(vault, position, query.pageToken ?? "", size + 1);
    const page = found.slice(0, size);
    const last = page.at(-1);
    return {
      files: page.map((revision) => ({ file: this.#fileAt(vault, revision, position), revision })),
      nextPageToken: found.length > page.length && last !== undefined ? last.fileId : null,
    };
  }

  /** The file record as it stood at the revision. */
  #fileAt(vault: VaultId, revision: Revision, position: Seq): File {
    const newestWith = (change: "content" | "path"): RevisionId => {
      const row = this.#read.get(
        `SELECT revision FROM revisions r
         WHERE r.vault = ? AND r.file = ? AND r.seq <= ?
           AND EXISTS (SELECT 1 FROM json_each(r.changes) WHERE value = ?)
         ORDER BY r.ordinal DESC LIMIT 1`,
        vault,
        revision.fileId,
        position,
        change,
      );
      return (row?.revision as RevisionId | undefined) ?? revision.revisionId;
    };
    const current = fileOf(this.#read, vault, revision.fileId);
    return {
      fileId: revision.fileId,
      vaultId: vault,
      path: revision.path,
      canonicalKey: revision.canonicalKey,
      state: revision.state,
      latestRevision: revision.revisionId,
      latestContentRevision: newestWith("content"),
      latestPathRevision: newestWith("path"),
      conflictCopyOf: current?.conflictCopyOf ?? null,
      lastAppliedRevision: current?.lastAppliedRevision ?? null,
    };
  }

  deviceStates(vault: VaultId): DeviceStateFacts[] {
    return this.#read
      .all("SELECT record FROM devices WHERE vault = ?", vault)
      .map(recordOf<DeviceRecord>)
      .sort((a, b) => textOrder(a.deviceId, b.deviceId))
      .map((device) => {
        const cursor = device.lastDeclaredCursor;
        if (cursor === null) return { device, entriesBehind: null };
        const row = this.#read.get(
          "SELECT count(*) AS entries FROM entries WHERE vault = ? AND seq > ?",
          vault,
          cursor,
        );
        return { device, entriesBehind: toSafeCount(Number(row?.entries)) };
      });
  }

  pending(vault: VaultId): readonly PendingPlainChange[] {
    return pendingOf(this.#read, vault);
  }
}

/** Whether a revision the condition names is live at an undo point of the vault (FR-129). */
export function liveAtUndoPoint(
  read: Read,
  vault: VaultId,
  condition: "r.revision = ?" | "r.hash = ?",
  value: string,
): boolean {
  const points = read.all("SELECT DISTINCT position FROM undo_points WHERE vault = ?", vault);
  return points.some(({ position }) => {
    const row = read.get(
      `SELECT 1 AS found FROM revisions r
       WHERE r.vault = ? AND ${condition} AND r.seq <= ? AND r.state = 'live' AND ${LATEST_AT}
       LIMIT 1`,
      vault,
      value,
      position as bigint,
      position as bigint,
    );
    return row !== undefined;
  });
}
