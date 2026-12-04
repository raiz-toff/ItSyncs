/** The vault trees on disk: what is at a path, and changes that never follow a symbolic link. */
import type { VaultId, VaultPath } from "@obsidockd/protocol";
import { fileErrorCode } from "./errors.js";
import {
  ancestorsOf,
  directoryOf,
  diskProblem,
  foldedName,
  plainName,
  staysInside,
  vaultRoot,
} from "./names.js";
import type { DirectoryEntry, DurableDirectories, EntryKind, StoreIo } from "./storage.js";

/** What is at a vault path. `blocked`: a symbolic link, or no directory, where a folder should be. */
export type Found = EntryKind | "blocked";

export interface TreeEntry {
  readonly path: VaultPath;
  readonly kind: DirectoryEntry["kind"] | "unreadable-directory";
  readonly exact: boolean;
}

export class PlainTree {
  readonly #io: StoreIo;
  readonly #directories: DurableDirectories;

  constructor(io: StoreIo, directories: DurableDirectories) {
    this.#io = io;
    this.#directories = directories;
  }

  /** What is at the path, looking at each folder above it first, so no link is followed. */
  look(vault: VaultId, path: VaultPath): Found {
    for (const ancestor of ancestorsOf(path)) {
      const kind = this.#io.kind(plainName(vault, ancestor as VaultPath));
      if (kind === "absent" || kind === "file") return "absent";
      if (kind !== "directory") return "blocked";
    }
    return this.#io.kind(plainName(vault, path));
  }

  /** The nearest thing above the path that is a file, which a folder at that place would replace. */
  fileAbove(vault: VaultId, path: VaultPath): VaultPath | null {
    for (const ancestor of ancestorsOf(path)) {
      const kind = this.#io.kind(plainName(vault, ancestor as VaultPath));
      if (kind === "file") return ancestor as VaultPath;
      if (kind !== "directory") return null;
    }
    return null;
  }

  /** Whether both paths name one file, as where the file system ignores case. */
  sameEntry(vault: VaultId, a: VaultPath, b: VaultPath): boolean {
    if (a === b || foldedName(a) !== foldedName(b)) return false;
    const identity = this.#io.identity(plainName(vault, a));
    return identity !== null && identity === this.#io.identity(plainName(vault, b));
  }

  /** Every entry below a folder of the vault that is not itself a folder. */
  entriesBelow(vault: VaultId, folder: VaultPath | null): TreeEntry[] {
    const out: TreeEntry[] = [];
    const walk = (at: string): void => {
      const name = at === "" ? vaultRoot(vault) : plainName(vault, at as VaultPath);
      let entries: readonly DirectoryEntry[];
      try {
        entries = this.#io.list(name);
      } catch (error) {
        const code = fileErrorCode(error);
        if (code === null) throw error;
        // The folder went while the listing ran.
        if (code === "ENOENT" || code === "ENOTDIR") return;
        out.push({ path: at as VaultPath, kind: "unreadable-directory", exact: true });
        return;
      }
      for (const entry of entries) {
        const path = at === "" ? entry.name : `${at}/${entry.name}`;
        if (entry.kind === "directory" && entry.exact) walk(path);
        else out.push({ path: path as VaultPath, kind: entry.kind, exact: entry.exact });
      }
    };
    if (folder !== null || this.#io.kind(vaultRoot(vault)) === "directory") walk(folder ?? "");
    return out;
  }

  /** Makes the folders above the path durable. */
  ensureFolders(vault: VaultId, path: VaultPath): void {
    this.#directories.ensure(directoryOf(plainName(vault, path)));
  }

  /**
   * Makes the path free for a file. An empty folder there goes, with the empty folders in it.
   * Returns false, with every file in its place, when something else is there.
   */
  clearEmptyFolder(vault: VaultId, path: VaultPath): boolean {
    const found = this.look(vault, path);
    if (found === "absent") return true;
    if (found !== "directory" || this.entriesBelow(vault, path).length > 0) return false;
    return this.#removeEmptyFolders(plainName(vault, path));
  }

  #removeEmptyFolders(directory: string): boolean {
    for (const entry of this.#io.list(directory)) {
      if (entry.kind !== "directory") return false;
      if (!this.#removeEmptyFolders(`${directory}/${entry.name}`)) return false;
    }
    return this.#directories.removeIfEmpty(directory);
  }

  /** Removes the folders above a vacated path that are now empty, up to the vault's own. */
  prune(vault: VaultId, path: VaultPath): void {
    for (const ancestor of ancestorsOf(path).reverse()) {
      const name = plainName(vault, ancestor as VaultPath);
      const kind = this.#io.kind(name);
      if (kind === "absent") continue;
      if (kind !== "directory" || !this.#directories.removeIfEmpty(name)) return;
    }
  }

  /** Flushes what is at the path and every folder above it, as a step must before it counts. */
  flush(vault: VaultId, path: VaultPath): void {
    const name = plainName(vault, path);
    if (this.look(vault, path) === "file") this.#io.flushFile(name);
    const folders = [path as string, ...ancestorsOf(path).reverse()];
    for (const at of folders) {
      const directory = directoryOf(plainName(vault, at as VaultPath));
      if (this.#io.kind(directory) === "directory") this.#io.flushDirectory(directory);
    }
  }

  /** Whether the path is inside the vault's folder at all. One that is not is never touched. */
  staysInside(path: VaultPath): boolean {
    return staysInside(path);
  }

  /** Why this system cannot hold a file of that name, in one sentence, or null when it can. */
  problem(path: VaultPath): string | null {
    return diskProblem(path);
  }

  representable(path: VaultPath): boolean {
    return diskProblem(path) === null;
  }
}
