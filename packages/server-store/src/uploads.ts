import {
  type ChunkIndex,
  type ContentHash,
  toByteSize,
  toChunkIndex,
  toServerTimeMs,
  type VaultId,
} from "@obsidockd/protocol";
import type {
  ChunkResult,
  OpenUpload,
  PutChunk,
  UploadSession,
  UploadStatus,
} from "@obsidockd/server-core";
import { type BlobStore, hashOfBytes, recordBlob } from "./blobs.js";
import { decodeRecord, encodeRecord } from "./codec.js";
import type { JournalDatabase, Write } from "./database.js";
import { ContentVerificationError } from "./errors.js";
import { UPLOAD_AREA, type UploadKey, uploadDirectory } from "./names.js";
import type { DurableDirectories, StoreIo } from "./storage.js";

/** 7 days, the shortest time an upload session stays valid after its last chunk (FR-099). */
const UPLOAD_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** An abandoned upload's record goes after this many lifetimes. Its content went after one. */
const RECORD_LIFETIMES = 4;

/** What unfinished uploads may hold on disk. */
export interface UploadLimits {
  /** Bytes the unfinished uploads of one device may take. */
  readonly deviceBytes: number;
  /** Bytes the unfinished uploads of all devices may take. */
  readonly totalBytes: number;
  /** An upload of at most this size needs only a free session, so notes sync beside a large file. */
  readonly smallBytes: number;
  /** Unfinished uploads of one device. */
  readonly deviceSessions: number;
  /** Chunks of one upload. Every answer about it names the ones received. */
  readonly chunks: number;
}

export const UPLOAD_LIMITS: UploadLimits = {
  deviceBytes: 4 * 1024 ** 3,
  totalBytes: 16 * 1024 ** 3,
  smallBytes: 16 * 1024 ** 2,
  deviceSessions: 256,
  chunks: 262_144,
};

export type UploadRefusal = "too-many-chunks" | "device-full" | "server-full" | "disk-full";

interface UploadRow {
  readonly session: UploadSession;
  readonly complete: boolean;
}

/**
 * Upload sessions (rule 12). A chunk's file is flushed before the session record names it, so a
 * chunk the record names is on disk. The assembled content is verified and flushed as a blob before
 * the session is complete.
 */
export class Uploads {
  readonly #io: StoreIo;
  readonly #directories: DurableDirectories;
  readonly #database: JournalDatabase;
  readonly #blobs: BlobStore;
  readonly #nowMs: () => number;
  readonly #limits: UploadLimits;
  /** The bytes uploads may still take from the disk. */
  readonly #diskRoom: () => number;

  constructor(
    io: StoreIo,
    directories: DurableDirectories,
    database: JournalDatabase,
    blobs: BlobStore,
    nowMs: () => number,
    limits: UploadLimits,
    diskRoom: () => number,
  ) {
    this.#io = io;
    this.#directories = directories;
    this.#database = database;
    this.#blobs = blobs;
    this.#nowMs = nowMs;
    this.#limits = limits;
    this.#diskRoom = diskRoom;
  }

  /**
   * Why an upload may not begin now, or null. The port has no answer for this, so the runtime asks
   * before it passes the request on. An upload already begun, and content already held, may go on.
   */
  refusal(command: OpenUpload): UploadRefusal | null {
    if (this.#blobs.heldSize(command.vault, command.hash) !== null) return null;
    if (Math.ceil(command.size / Math.max(1, command.chunkSize)) > this.#limits.chunks) {
      return "too-many-chunks";
    }
    const recorded = this.#row(command);
    if (recorded !== undefined && !recorded.complete && !this.#expired(recorded.session)) {
      return null;
    }
    // The chunks and the assembled content are on the disk together for a moment.
    if (command.size * 2 > this.#diskRoom()) return "disk-full";
    const held = this.#unfinished(command.device);
    if (held.sessions >= this.#limits.deviceSessions) return "device-full";
    if (command.size <= this.#limits.smallBytes) return null;
    // One upload of any size is let through, so this never limits the size of a file (FR-055).
    const over = (bytes: number, limit: number): boolean =>
      bytes > 0 && bytes + command.size > limit;
    if (over(held.deviceBytes, this.#limits.deviceBytes)) return "device-full";
    return over(held.totalBytes, this.#limits.totalBytes) ? "server-full" : null;
  }

  /** Why no chunk of this size may be stored now, or null. */
  chunkRefusal(size: number): UploadRefusal | null {
    return size > this.#diskRoom() ? "disk-full" : null;
  }

  /** The device's unfinished uploads, and the declared bytes of those that are not small. */
  #unfinished(device: string): { sessions: number; deviceBytes: number; totalBytes: number } {
    const { smallBytes } = this.#limits;
    const row = this.#database.read.get(
      `SELECT coalesce(sum(device = ?), 0) AS sessions,
              coalesce(sum(CASE WHEN device = ? AND size > ? THEN size ELSE 0 END), 0) AS mine,
              coalesce(sum(CASE WHEN size > ? THEN size ELSE 0 END), 0) AS everyone
       FROM (SELECT device, json_extract(record, '$.totalSize') AS size
             FROM uploads WHERE complete = 0 AND json_extract(record, '$.lastActivityAt') >= ?)`,
      device,
      device,
      smallBytes,
      smallBytes,
      this.#nowMs() - UPLOAD_LIFETIME_MS,
    );
    return {
      sessions: Number(row?.sessions ?? 0),
      deviceBytes: Number(row?.mine ?? 0),
      totalBytes: Number(row?.everyone ?? 0),
    };
  }

  open(command: OpenUpload): UploadStatus {
    if (this.#blobs.heldSize(command.vault, command.hash) !== null) {
      return { state: "complete", receivedChunks: [], session: null };
    }
    const recorded = this.#row(command);
    // A complete session whose content has since gone starts again.
    const known = recorded?.complete === true ? undefined : recorded;
    if (known !== undefined && this.#expired(known.session)) {
      this.#database.transaction((write) => forget(write, command));
      this.#removeChunks(command);
      return { state: "expired", receivedChunks: [], session: known.session };
    }
    if (known !== undefined) return statusOf(known.session);
    // The runtime refuses this before it gets here. A device takes it as "ask again later".
    if (this.refusal(command) !== null) {
      return { state: "expired", receivedChunks: [], session: null };
    }
    const session: UploadSession = {
      vaultId: command.vault,
      deviceId: command.device,
      contentHash: command.hash,
      epoch: command.epoch,
      chunkSize: command.chunkSize,
      totalSize: command.size,
      received: [],
      lastActivityAt: toServerTimeMs(this.#nowMs()),
    };
    this.#database.transaction((write) => record(write, command, session, false));
    return statusOf(session);
  }

  put(command: PutChunk): ChunkResult {
    const known = this.#row(command);
    if (known === undefined || this.#expired(known.session)) {
      return { accepted: false, state: "expired", receivedChunks: [] };
    }
    const { session } = known;
    if (known.complete) {
      return { accepted: true, state: "complete", receivedChunks: session.received };
    }
    if (!chunkVerifies(session, command)) {
      return { accepted: false, state: "open", receivedChunks: session.received };
    }
    const received = [...new Set([...session.received, command.index])].sort((a, b) => a - b);
    const next: UploadSession = {
      ...session,
      received,
      lastActivityAt: toServerTimeMs(this.#nowMs()),
    };
    if (received.length < chunkCount(session)) {
      this.#writeChunk(command);
      this.#database.transaction((write) => record(write, command, next, false));
      return { accepted: true, state: "open", receivedChunks: received };
    }
    return this.#assemble(command, next);
  }

  /**
   * Makes the content of the chunks on disk and the one in hand. That one is written straight into
   * the blob and to no file of its own: the answer that names it comes once the blob is flushed, and a
   * crash before that leaves it unreceived. Content of one chunk is so written once.
   */
  #assemble(command: PutChunk, session: UploadSession): ChunkResult {
    const directory = uploadDirectory(command);
    const own = session.received.indexOf(command.index);
    const part = (index: ChunkIndex): string => `${directory}/${index}`;
    const before = session.received.slice(0, own).map(part);
    const after = session.received.slice(own + 1).map(part);
    try {
      this.#blobs.putFile(command.vault, command.hash, session.totalSize, (temporary) =>
        this.#io.join(before, temporary, command.bytes, after),
      );
    } catch (error) {
      if (!(error instanceof ContentVerificationError)) throw error;
      // The chunks do not make the content they were sent for, so the upload starts again (FR-097).
      const empty: UploadSession = { ...session, received: [] };
      this.#database.transaction((write) => record(write, command, empty, false));
      this.#removeChunks(command);
      return { accepted: true, state: "assembled-hash-mismatch", receivedChunks: [] };
    }
    this.#database.transaction((write) => {
      recordBlob(write, command.vault, command.hash, session.totalSize);
      record(write, command, session, true);
    });
    this.#removeChunks(command);
    return { accepted: true, state: "complete", receivedChunks: session.received };
  }

  #writeChunk(command: PutChunk): void {
    const directory = uploadDirectory(command);
    this.#directories.ensure(directory);
    const incoming = `${directory}/incoming`;
    const name = `${directory}/${command.index}`;
    this.#io.write(incoming, command.bytes);
    this.#io.flushFile(incoming);
    this.#io.rename(incoming, name);
    this.#io.flushDirectory(directory);
  }

  #removeChunks(key: UploadKey): void {
    const directory = uploadDirectory(key);
    if (this.#io.kind(directory) !== "directory") return;
    for (const entry of this.#io.list(directory)) this.#io.remove(`${directory}/${entry.name}`);
    this.#io.flushDirectory(directory);
    this.#directories.removeIfEmpty(directory);
  }

  #row(key: UploadKey): UploadRow | undefined {
    const row = this.#database.read.get(
      `SELECT record, complete FROM uploads
       WHERE vault = ? AND device = ? AND hash = ? AND epoch = ?`,
      key.vault,
      key.device,
      key.hash,
      key.epoch,
    );
    if (row === undefined) return undefined;
    return { session: decodeRecord(row.record), complete: row.complete === 1n };
  }

  #expired(session: UploadSession): boolean {
    return this.#nowMs() - session.lastActivityAt > UPLOAD_LIFETIME_MS;
  }

  /**
   * Ends what was abandoned: the chunks of an upload with no chunk for 7 days, and content uploaded
   * 7 days ago that no revision uses. The session's record stays for a while, so the device is told
   * that it expired (FR-099). `release` removes content unless a rule protects it.
   */
  sweepAbandoned(release: (vault: VaultId, hash: ContentHash) => boolean): {
    readonly sessions: number;
    readonly contents: number;
  } {
    const now = this.#nowMs();
    let sessions = 0;
    let contents = 0;
    const abandoned = this.#database.read.all(
      `SELECT vault, device, hash, epoch, complete, record FROM uploads
       WHERE json_extract(record, '$.lastActivityAt') < ?`,
      now - UPLOAD_LIFETIME_MS,
    );
    for (const row of abandoned) {
      const key = row as unknown as UploadKey;
      const session = decodeRecord<UploadSession>(row.record);
      if (row.complete === 1n) {
        this.#database.transaction((write) => forget(write, key));
        if (release(key.vault, key.hash)) contents++;
        continue;
      }
      if (now - session.lastActivityAt > RECORD_LIFETIMES * UPLOAD_LIFETIME_MS) {
        this.#database.transaction((write) => forget(write, key));
      } else if (session.received.length > 0) {
        const empty: UploadSession = { ...session, received: [] };
        this.#database.transaction((write) => record(write, key, empty, false));
        sessions++;
      }
      this.#removeChunks(key);
    }
    return { sessions, contents };
  }

  /** Ends every unfinished upload of a device that was removed. */
  forgetDevice(device: string): void {
    for (const row of this.#database.read.all(
      "SELECT vault, device, hash, epoch FROM uploads WHERE device = ? AND complete = 0",
      device,
    )) {
      const key = row as unknown as UploadKey;
      this.#database.transaction((write) => forget(write, key));
      this.#removeChunks(key);
    }
  }

  /** Removes chunks no open session needs, which a crash or an ended session left behind. */
  sweep(): void {
    if (this.#io.kind(UPLOAD_AREA) !== "directory") return;
    const needed = new Set<string>();
    for (const row of this.#database.read.all(
      "SELECT vault, device, hash, epoch FROM uploads WHERE complete = 0",
    )) {
      needed.add(uploadDirectory(row as unknown as UploadKey));
    }
    for (const vault of this.#io.list(UPLOAD_AREA)) {
      const area = `${UPLOAD_AREA}/${vault.name}`;
      if (vault.kind !== "directory") continue;
      for (const session of this.#io.list(area)) {
        const directory = `${area}/${session.name}`;
        if (session.kind !== "directory" || needed.has(directory)) continue;
        for (const chunk of this.#io.list(directory)) this.#io.remove(`${directory}/${chunk.name}`);
        this.#directories.removeIfEmpty(directory);
      }
    }
  }
}

function record(write: Write, key: UploadKey, session: UploadSession, complete: boolean): void {
  write.run(
    `INSERT INTO uploads (vault, device, hash, epoch, complete, record) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (vault, device, hash, epoch)
     DO UPDATE SET complete = excluded.complete, record = excluded.record`,
    key.vault,
    key.device,
    key.hash,
    key.epoch,
    complete ? 1 : 0,
    encodeRecord(session),
  );
}

/**
 * Records content a device sent whole, inside a push, as its finished upload of one chunk: the same
 * record an upload leaves when its content is assembled. So the content has the life of uploaded
 * content: its record goes when a revision uses it, and unused it ends with the abandoned uploads.
 */
export function recordFinishedUpload(
  write: Write,
  key: UploadKey & Pick<UploadSession, "epoch">,
  size: number,
  nowMs: number,
): void {
  const session: UploadSession = {
    vaultId: key.vault,
    deviceId: key.device,
    contentHash: key.hash,
    epoch: key.epoch,
    chunkSize: toByteSize(Math.max(1, size)),
    totalSize: toByteSize(size),
    received: [toChunkIndex(0)],
    lastActivityAt: toServerTimeMs(nowMs),
  };
  record(write, key, session, true);
}

function forget(write: Write, key: UploadKey): void {
  write.run(
    "DELETE FROM uploads WHERE vault = ? AND device = ? AND hash = ? AND epoch = ?",
    key.vault,
    key.device,
    key.hash,
    key.epoch,
  );
}

function statusOf(session: UploadSession): UploadStatus {
  const received: readonly ChunkIndex[] = session.received.map((index) => toChunkIndex(index));
  return { state: "open", receivedChunks: received, session };
}

function chunkCount(session: UploadSession): number {
  return Math.max(1, Math.ceil(session.totalSize / Math.max(1, session.chunkSize)));
}

function chunkVerifies(session: UploadSession, command: PutChunk): boolean {
  const count = chunkCount(session);
  if (command.index >= count) return false;
  const last = session.totalSize - session.chunkSize * (count - 1);
  const size = command.index === count - 1 ? last : session.chunkSize;
  return command.bytes.length === size && hashOfBytes(command.bytes) === command.chunkHash;
}
