import type { ContentHash, VaultId, VaultPath } from "@obsidockd/protocol";

/** Another process, or another open store in this one, holds the data directory. */
export class StoreLockedError extends Error {
  constructor(directory: string, cause: unknown) {
    super(`another process uses the data directory ${directory}`, { cause });
    this.name = "StoreLockedError";
  }
}

/** The journal is missing or unusable, so no store is opened and nothing is created. */
export class JournalUnusableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "JournalUnusableError";
  }
}

/** A disk or database failure. Nothing of the failed call was committed. */
export class StoreIoError extends Error {
  /** The operating system's code, such as `ENOSPC`, or SQLite's, such as `SQLITE_FULL`. */
  readonly code: string;

  constructor(code: string, message: string, cause: unknown) {
    super(`${code}: ${message}`, { cause });
    this.name = "StoreIoError";
    this.code = code;
  }
}

/** Bytes do not match the hash they are stored under (FR-027, FR-139). */
export class ContentVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContentVerificationError";
  }
}

/** The vault does not hold the content a read names (FR-100). */
export class ContentNotHeldError extends Error {
  constructor(hash: ContentHash) {
    super(`the vault does not hold ${hash}`);
    this.name = "ContentNotHeldError";
  }
}

export type BlobDamage = "missing" | "corrupt";

/** A blob on disk is gone, or no longer holds the bytes its hash names. */
export class ContentDamagedError extends Error {
  readonly damage: BlobDamage;

  constructor(hash: ContentHash, damage: BlobDamage) {
    super(`the stored content ${hash} is ${damage}`);
    this.name = "ContentDamagedError";
    this.damage = damage;
  }
}

/** What the store noticed and the port has no answer for. The runtime logs it and tells the owner. */
export type StoreProblem =
  | {
      readonly kind: "blob-missing" | "blob-corrupt";
      readonly vault: VaultId;
      readonly hash: ContentHash;
    }
  /**
   * The server's own disk cannot hold a file of this name, so the file has no plain copy. It is whole
   * in the content store and syncs as any other. Told once, when the file comes to that name.
   */
  | {
      readonly kind: "name-not-held";
      readonly vault: VaultId;
      readonly path: VaultPath;
      /** One sentence: why the disk cannot hold the name. */
      readonly because: string;
    }
  | {
      readonly kind: "plain-file";
      readonly vault: VaultId;
      readonly path: VaultPath | null;
      readonly error: unknown;
    };

const FILE_ERROR = /^E[A-Z0-9]+$/;

/** The system code of a failed file call, or null when the error is something else. */
export function fileErrorCode(error: unknown): string | null {
  if (!(error instanceof Error) || error instanceof StoreIoError) return null;
  if (!("code" in error)) return null;
  const { code } = error;
  return typeof code === "string" && FILE_ERROR.test(code) ? code : null;
}

/** Runs a durable call and reports a failed file call as a `StoreIoError`. */
export function asStoreIo<T>(what: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    const code = fileErrorCode(error);
    if (code === null) throw error;
    throw new StoreIoError(code, what, error);
  }
}
