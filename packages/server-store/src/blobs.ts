import { createHash, randomBytes } from "node:crypto";
import type { ContentHash, VaultId } from "@obsidockd/protocol";
import type { JournalDatabase, Read, Write } from "./database.js";
import {
  type BlobDamage,
  ContentDamagedError,
  ContentNotHeldError,
  ContentVerificationError,
  type StoreProblem,
} from "./errors.js";
import { BLOB_TEMPORARY, blobName, directoryOf } from "./names.js";
import type { Digest, DurableDirectories, StoreIo } from "./storage.js";

/** Blobs whose bytes were checked, by their stamp, so a ranged download hashes a blob only once. */
const CHECKED_LIMIT = 10_000;

export function hashOfBytes(bytes: Uint8Array): ContentHash {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ContentHash;
}

export function recordBlob(write: Write, vault: VaultId, hash: ContentHash, size: number): void {
  write.run(
    `INSERT INTO blobs (vault, hash, size, state) VALUES (?, ?, ?, 'held')
     ON CONFLICT (vault, hash) DO UPDATE SET size = excluded.size, state = 'held'`,
    vault,
    hash,
    size,
  );
}

/**
 * The content-addressed blob store, one tree for each vault, so content of another vault can never
 * satisfy an operation (rule 10). A blob is held when its record is committed and its file is there
 * with the recorded size. The file is flushed before the record is written.
 */
export class BlobStore {
  readonly #io: StoreIo;
  readonly #directories: DurableDirectories;
  readonly #database: JournalDatabase;
  readonly #report: (problem: StoreProblem) => void;
  readonly #checked = new Map<string, string>();

  constructor(
    io: StoreIo,
    directories: DurableDirectories,
    database: JournalDatabase,
    report: (problem: StoreProblem) => void,
  ) {
    this.#io = io;
    this.#directories = directories;
    this.#database = database;
    this.#report = report;
  }

  /** The size of held content, or null when the vault does not durably hold it. */
  heldSize(vault: VaultId, hash: ContentHash, read: Read = this.#database.read): number | null {
    const row = read.get("SELECT size, state FROM blobs WHERE vault = ? AND hash = ?", vault, hash);
    if (row === undefined || row.state !== "held") return null;
    const size = Number(row.size);
    if (this.#io.size(blobName(vault, hash)) === size) return size;
    this.#report({ kind: "blob-missing", vault, hash });
    return null;
  }

  /** Throws unless the blob is held and its bytes still match its hash. */
  check(vault: VaultId, hash: ContentHash): void {
    const damage = this.#damageOf(vault, hash);
    if (damage === "not-held") throw new ContentNotHeldError(hash);
    if (damage !== null) throw new ContentDamagedError(hash, damage);
  }

  /** What is wrong with a recorded blob. A corrupt one stops being held, so it can be stored again. */
  #damageOf(vault: VaultId, hash: ContentHash): BlobDamage | "not-held" | null {
    const row = this.#database.read.get(
      "SELECT size, state FROM blobs WHERE vault = ? AND hash = ?",
      vault,
      hash,
    );
    if (row === undefined || row.state !== "held") return "not-held";
    const name = blobName(vault, hash);
    const stamp = this.#io.stamp(name);
    if (stamp !== null && this.#checked.get(name) === stamp) return null;
    const digest = this.#io.digest(name);
    if (digest === null) {
      this.#report({ kind: "blob-missing", vault, hash });
      return "missing";
    }
    if (digest.hash === hash) {
      this.#remember(name, stamp);
      return null;
    }
    this.#setState(vault, hash, "damaged");
    this.#report({ kind: "blob-corrupt", vault, hash });
    return "corrupt";
  }

  #setState(vault: VaultId, hash: ContentHash, state: "held" | "damaged"): void {
    this.#database.transaction((write) =>
      write.run("UPDATE blobs SET state = ? WHERE vault = ? AND hash = ?", state, vault, hash),
    );
  }

  /** Reads every recorded blob of the vault and returns the ones that are missing or corrupt. */
  checkAll(vault: VaultId): readonly { readonly hash: ContentHash; readonly damage: BlobDamage }[] {
    const damaged: { hash: ContentHash; damage: BlobDamage }[] = [];
    const rows = this.#database.read.all(
      "SELECT hash, state FROM blobs WHERE vault = ? ORDER BY hash",
      vault,
    );
    for (const row of rows) {
      const hash = row.hash as ContentHash;
      const digest = this.#io.digest(blobName(vault, hash));
      if (digest?.hash === hash) {
        // The owner may have put a damaged blob right, such as from a backup.
        if (row.state !== "held") this.#setState(vault, hash, "held");
        continue;
      }
      if (digest !== null && row.state === "held") this.#setState(vault, hash, "damaged");
      const damage = digest === null ? "missing" : "corrupt";
      this.#report({ kind: `blob-${damage}`, vault, hash });
      damaged.push({ hash, damage });
    }
    return damaged;
  }

  #remember(name: string, stamp: string | null): void {
    if (stamp === null) return;
    if (this.#checked.size >= CHECKED_LIMIT) {
      const oldest = this.#checked.keys().next().value;
      if (oldest !== undefined) this.#checked.delete(oldest);
    }
    this.#checked.set(name, stamp);
  }

  /** The checked bytes of a range. */
  readRange(vault: VaultId, hash: ContentHash, offset: number, length: number): Uint8Array {
    this.check(vault, hash);
    const bytes = this.#io.readRange(blobName(vault, hash), offset, length);
    if (bytes === null) throw new ContentDamagedError(hash, "missing");
    return bytes;
  }

  /**
   * Makes the blob's file durable: a temporary file, flushed, renamed, and the directory flushed.
   * `fill` writes the temporary file. The caller records the blob afterwards (`recordBlob`).
   */
  putFile(
    vault: VaultId,
    hash: ContentHash,
    size: number,
    fill: (temporary: string) => Digest | null,
  ): void {
    const name = blobName(vault, hash);
    this.#directories.ensure(BLOB_TEMPORARY);
    const temporary = `${BLOB_TEMPORARY}/${randomBytes(12).toString("hex")}`;
    try {
      const digest = fill(temporary);
      if (digest === null || digest.hash !== hash || digest.size !== size) {
        throw new ContentVerificationError(`the bytes do not match ${hash}`);
      }
      this.#io.flushFile(temporary);
      this.#directories.ensure(directoryOf(name));
      this.#io.rename(temporary, name);
      this.#io.flushDirectory(directoryOf(name));
    } catch (error) {
      this.#discard(temporary);
      throw error;
    }
    this.#remember(name, this.#io.stamp(name));
  }

  /**
   * `putFile` for several contents whose bytes are in hand, with the same steps for each, and the
   * flushes of each step asked for together: every temporary file is written, all are flushed, each
   * is renamed, and all the names are flushed. Resolves once every file is as durable as `putFile`
   * leaves one. The caller records the blobs afterwards (`recordBlob`), and not one before. Throws,
   * before anything is written, when some bytes do not match their hash.
   */
  async putFiles(
    vault: VaultId,
    contents: readonly { readonly hash: ContentHash; readonly bytes: Uint8Array }[],
  ): Promise<void> {
    for (const { hash, bytes } of contents) {
      if (hashOfBytes(bytes) !== hash) {
        throw new ContentVerificationError(`the bytes do not match ${hash}`);
      }
    }
    const io = this.#io;
    const { flushFiles, renameOnly, flushNames } = io;
    if (flushFiles === undefined || renameOnly === undefined || flushNames === undefined) {
      for (const { hash, bytes } of contents) {
        this.putFile(vault, hash, bytes.length, (temporary) => {
          io.write(temporary, bytes);
          return { hash, size: bytes.length };
        });
      }
      return;
    }
    this.#directories.ensure(BLOB_TEMPORARY);
    const files = contents.map(({ hash, bytes }) => ({
      name: blobName(vault, hash),
      temporary: `${BLOB_TEMPORARY}/${randomBytes(12).toString("hex")}`,
      bytes,
    }));
    try {
      for (const { temporary, bytes } of files) io.write(temporary, bytes);
      await flushFiles.call(
        io,
        files.map((file) => file.temporary),
      );
      for (const { temporary, name } of files) {
        this.#directories.ensure(directoryOf(name));
        renameOnly.call(io, temporary, name);
      }
      await flushNames.call(
        io,
        files.map((file) => file.name),
      );
    } catch (error) {
      for (const { temporary } of files) this.#discard(temporary);
      throw error;
    }
    for (const { name } of files) this.#remember(name, io.stamp(name));
  }

  /** Removes a temporary file of a failed call. A leftover is harmless and goes at the next start. */
  #discard(temporary: string): void {
    try {
      if (this.#io.kind(temporary) === "file") this.#io.remove(temporary);
    } catch {
      // The call already failed for the reason its error states.
    }
  }

  /** Whether the vault already holds exactly these bytes, checked. */
  holdsIntact(vault: VaultId, hash: ContentHash): boolean {
    if (this.heldSize(vault, hash) === null) return false;
    return this.#damageOf(vault, hash) === null;
  }

  /** Removes a blob's file. Its record is already gone. */
  removeFile(vault: VaultId, hash: ContentHash): void {
    const name = blobName(vault, hash);
    this.#checked.delete(name);
    if (this.#io.kind(name) !== "file") return;
    this.#io.remove(name);
    this.#io.flushDirectory(directoryOf(name));
  }

  /** Removes the temporary files a crash left behind. */
  sweep(): void {
    if (this.#io.kind(BLOB_TEMPORARY) !== "directory") return;
    for (const entry of this.#io.list(BLOB_TEMPORARY)) {
      if (entry.kind === "file") this.#io.remove(`${BLOB_TEMPORARY}/${entry.name}`);
    }
  }
}
