/**
 * Files with two versions: where the list comes from, and when a choice that deletes one version is
 * safe. Such a choice is an ordinary edit and an ordinary delete through Obsidian, so every rule of the
 * core and the server protects it: a stale edit is merged or kept twice, a stale delete keeps the file,
 * and the server's delete check may ask its owner first (FR-034, FR-037). It is offered only while the
 * server has exactly the two versions this device has, so the version given up stays in its history.
 *
 * The core has no choice of its own for a conflict, and the protocol no "finished" state that all
 * devices share: each device sees a normal delete of the second copy.
 */
import { sha256ContentHash } from "@obsidockd/protocol";
import { CONFLICT, type ConflictPairFacts } from "@obsidockd/ui";
import type { FileLike, VaultLike } from "./api.js";
import type { ServerConflict } from "./device-reads.js";

/** Larger files are not read to be compared with the server's version. */
const HASHED_UP_TO = 16 * 1024 * 1024;
const TEXT = /\.(md|txt)$/i;

export interface ConflictPair extends ConflictPairFacts {
  /** The original's file, when known. */
  readonly file: string | null;
  /** What the server has of each, or null when it could not be asked. */
  readonly server: ServerConflict | null;
}

/** A second copy this device made, as its record of what happened says. */
export interface MadeHere {
  readonly path: string;
  readonly copyPath: string;
  readonly file: string | null;
}

/** The server's list where it answered, else what this device made and still has. */
export function conflictPairs(
  server: readonly ServerConflict[] | null,
  madeHere: readonly MadeHere[],
  exists: (path: string) => boolean,
): ConflictPair[] {
  const here = (copyPath: string, file: string | null): boolean =>
    madeHere.some((m) => m.copyPath === copyPath || (file !== null && m.file === file));
  if (server !== null) {
    return server.map((pair) => ({
      path: pair.original.path,
      copyPath: pair.copy.path,
      file: pair.original.file,
      copyMadeHere: here(pair.copy.path, null),
      server: pair,
    }));
  }
  const seen = new Set<string>();
  return madeHere.flatMap((m) => {
    if (seen.has(m.copyPath) || !exists(m.path) || !exists(m.copyPath)) return [];
    seen.add(m.copyPath);
    return [{ path: m.path, copyPath: m.copyPath, file: m.file, copyMadeHere: true, server: null }];
  });
}

export interface LocalLook {
  readonly vault: Pick<VaultLike, "getFileByPath" | "readBinary">;
  /** Paths with a change this device has not had answered. */
  readonly unsent: readonly string[];
  /** Paths open in a view of Obsidian. */
  readonly open: readonly string[];
}

async function hashOf(look: LocalLook, file: FileLike | null): Promise<string | null> {
  if (file === null || file.stat.size > HASHED_UP_TO) return null;
  try {
    return sha256ContentHash(new Uint8Array(await look.vault.readBinary(file)));
  } catch {
    return null;
  }
}

export interface Safety {
  /** Why no version may be given up now, or null. */
  readonly whyNot: string | null;
  /** Why the second copy's text may not be put into the file now, or null. */
  readonly copyOff: string | null;
}

/**
 * Both versions are on the server exactly as they are here, and nothing about them waits to be sent.
 * Only then is a version given up: the server keeps it in its history.
 */
export async function safety(pair: ConflictPair, look: LocalLook): Promise<Safety> {
  const { server } = pair;
  if (server === null || server.original.hash === null || server.copy.hash === null) {
    return { whyNot: CONFLICT.notConfirmed, copyOff: null };
  }
  const original = look.vault.getFileByPath(pair.path);
  const copy = look.vault.getFileByPath(pair.copyPath);
  const waits = look.unsent.some((path) => path === pair.path || path === pair.copyPath);
  const [mine, theirs] = [await hashOf(look, original), await hashOf(look, copy)];
  if (waits || mine !== server.original.hash || theirs !== server.copy.hash) {
    return { whyNot: CONFLICT.changed, copyOff: null };
  }
  const copyOff =
    !TEXT.test(pair.path) || !TEXT.test(pair.copyPath)
      ? CONFLICT.notText
      : look.open.includes(pair.path)
        ? CONFLICT.openInEditor(pair.path)
        : null;
  return { whyNot: null, copyOff };
}
