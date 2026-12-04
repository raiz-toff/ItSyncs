/**
 * Paths at the host's edge (A6). The core sees NFC paths only. Obsidian may report another form
 * (X6-D), so the index remembers how each listed file is really spelled, and which spellings share
 * a canonical key.
 */
import {
  type CanonicalKey,
  isVaultPath,
  type PathPolicy,
  type VaultPath,
} from "@obsidockd/protocol";
import type { IoEvent, VaultIo } from "./io.js";

/**
 * The NFC form of a raw path, or null for a path no request can carry. `normalize` uses the
 * platform's Unicode tables. The canonical key comes from the injected `PathPolicy` alone.
 */
export function vaultPathOf(raw: string): VaultPath | null {
  if (raw === "" || raw === "/" || !isVaultPath(raw)) return null;
  return raw.normalize("NFC") as VaultPath;
}

/**
 * Hidden: some folder or the name itself starts with a dot. The Vault API does not list such a
 * file, so it is outside the vault for the core, like the plugin's own hidden folder.
 */
export function isHidden(path: string): boolean {
  return path.startsWith(".") || path.includes("/.");
}

export function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** The folders above a path, outermost first. */
export function foldersOf(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

export function below(folder: string, path: string): boolean {
  return path.startsWith(`${folder}/`);
}

/** What an event means for the files the index knows. */
export interface IndexedChange {
  /** The files that left with a deleted folder. Empty for any other event. */
  readonly left: readonly VaultPath[];
  /** Whether the path was listed at some moment of this session, and for a folder, files below it. */
  readonly known: boolean;
}

/**
 * The folders the app lists, read once and kept. `getFolders` goes through every file Obsidian has
 * loaded, so reading it for each file a sync writes made a first download slow down with the square of
 * the vault's size. The answers are those of the list itself.
 */
export class FolderList {
  readonly #paths: PathPolicy;
  /** The first listed spelling of each NFC path, as a search of the list in its order finds it. */
  readonly #rawByPath = new Map<VaultPath, string>();
  readonly #byKey = new Map<CanonicalKey, VaultPath[]>();

  constructor(raws: readonly string[], paths: PathPolicy) {
    this.#paths = paths;
    for (const raw of raws) {
      const path = vaultPathOf(raw);
      if (path === null) continue;
      if (!this.#rawByPath.has(path)) this.#rawByPath.set(path, raw);
      const key = paths.canonicalKey(path);
      const same = this.#byKey.get(key);
      if (same === undefined) this.#byKey.set(key, [path]);
      else same.push(path);
    }
  }

  /**
   * A folder the app lists from now on, at the end of the list. False, changing nothing, where the
   * list could then answer otherwise than the app's own list would: another spelling of its NFC path.
   */
  add(raw: string): boolean {
    const path = vaultPathOf(raw);
    if (path === null) return false;
    const listed = this.#rawByPath.get(path);
    if (listed !== undefined) return listed === raw;
    this.#rawByPath.set(path, raw);
    const key = this.#paths.canonicalKey(path);
    const same = this.#byKey.get(key);
    if (same === undefined) this.#byKey.set(key, [path]);
    else same.push(path);
    return true;
  }

  /** How the app spells this folder, or undefined when it lists no such folder. */
  raw(path: VaultPath): string | undefined {
    return this.#rawByPath.get(path);
  }

  has(path: VaultPath): boolean {
    return this.#rawByPath.has(path);
  }

  /** Every listed folder with the key of this one, this one included when it is listed. */
  spelledAs(path: VaultPath): readonly VaultPath[] {
    const same = this.#byKey.get(this.#paths.canonicalKey(path)) ?? [];
    return same.filter((other) => this.#paths.sameKey(other, path));
  }
}

export class PathIndex {
  readonly #io: VaultIo;
  readonly #paths: PathPolicy;
  readonly #rawByPath = new Map<VaultPath, string>();
  readonly #byKey = new Map<CanonicalKey, Set<VaultPath>>();
  /** Every path listed at some moment of this session. */
  readonly #seen = new Set<VaultPath>();
  /** The app's folders as they were last read, or null when they may have changed since. */
  #folders: FolderList | null = null;
  /**
   * The NFC path and the canonical key of each listed spelling, as worked out before. Both depend on
   * the spelling alone, and working them out again for every file at every start and every listing
   * of a large vault held the main thread for seconds. Kept for the listed files only.
   */
  #known = new Map<
    string,
    { readonly path: VaultPath | null; readonly key: CanonicalKey | null }
  >();

  constructor(io: VaultIo, paths: PathPolicy) {
    this.#io = io;
    this.#paths = paths;
  }

  /** Every file the app lists that the core may see. Two raw spellings of one NFC path: first wins. */
  refresh(): { readonly clashes: readonly VaultPath[] } {
    this.#folders = null;
    this.#rawByPath.clear();
    this.#byKey.clear();
    const before = this.#known;
    this.#known = new Map();
    const clashes: VaultPath[] = [];
    for (const file of this.#io.getFiles()) {
      if (isHidden(file.path)) continue;
      const known = before.get(file.path);
      const path = known === undefined ? vaultPathOf(file.path) : known.path;
      this.#known.set(file.path, known ?? { path, key: null });
      if (path === null) continue;
      const other = this.#rawByPath.get(path);
      if (other !== undefined && other !== file.path) {
        clashes.push(path);
        // The spelling that is already NFC is the one the core's path names.
        if (file.path !== path) continue;
      }
      this.add(path, file.path);
    }
    return { clashes };
  }

  /** The canonical key of a path, from what is known of its spelling where that names it. */
  #keyOf(path: VaultPath, raw: string = path): CanonicalKey {
    const known = this.#known.get(raw);
    if (known?.path === path && known.key !== null) return known.key;
    const key = this.#paths.canonicalKey(path);
    if (known?.path === path) this.#known.set(raw, { path, key });
    return key;
  }

  get size(): number {
    return this.#rawByPath.size;
  }

  has(path: VaultPath): boolean {
    return this.#rawByPath.has(path);
  }

  paths(): IterableIterator<VaultPath> {
    return this.#rawByPath.keys();
  }

  /** How the app spells this path: the listed file's spelling, or the path as given. */
  raw(path: VaultPath): string {
    const known = this.#rawByPath.get(path);
    if (known !== undefined && this.#io.getFile(known) !== null) return known;
    if (this.#io.getFile(path) !== null) return path;
    const decomposed = path.normalize("NFD");
    return this.#io.getFile(decomposed) !== null ? decomposed : path;
  }

  /** Every other listed spelling of this path's canonical key. */
  spellings(path: VaultPath): VaultPath[] {
    const listed = this.#byKey.get(this.#keyOf(path, this.#rawByPath.get(path)));
    return listed === undefined ? [] : [...listed].filter((other) => other !== path);
  }

  add(path: VaultPath, raw: string): void {
    this.#rawByPath.set(path, raw);
    this.#seen.add(path);
    const key = this.#keyOf(path, raw);
    const set = this.#byKey.get(key);
    if (set === undefined) this.#byKey.set(key, new Set([path]));
    else set.add(path);
  }

  remove(path: VaultPath): void {
    const raw = this.#rawByPath.get(path);
    if (raw === undefined) return;
    this.#rawByPath.delete(path);
    const key = this.#keyOf(path, raw);
    const set = this.#byKey.get(key);
    set?.delete(path);
    if (set?.size === 0) this.#byKey.delete(key);
  }

  /** The folders the app lists. Read again after anything that may have changed them. */
  folders(): FolderList {
    this.#folders ??= new FolderList(this.#io.getFolders(), this.#paths);
    return this.#folders;
  }

  /** The vault was changed, so its folders may have too. */
  forgetFolders(): void {
    this.#folders = null;
  }

  /** The app made this folder, at this spelling. */
  folderMade(raw: string): void {
    if (this.#folders?.add(raw) === false) this.#folders = null;
  }

  /**
   * Whether a file at this raw path is hidden, in the vault's root, or in a folder the kept list holds
   * at exactly that spelling: then putting it there changes no folder the app lists. False while no
   * list is kept.
   */
  inListedFolder(raw: string): boolean {
    const folders = this.#folders;
    if (folders === null) return false;
    if (isHidden(raw)) return true;
    const parent = parentOf(raw);
    if (parent === "") return true;
    const path = vaultPathOf(parent);
    return path !== null && folders.raw(path) === parent;
  }

  /** Keeps the index in step with an event, at the moment it arrives. */
  note(event: IoEvent): IndexedChange {
    this.#noteFolders(event);
    const path = vaultPathOf(event.path);
    if (path === null) return { left: [], known: false };
    if (event.kind === "rename") return this.#noteRename(event, path);
    if (event.kind !== "delete") {
      if (!event.folder && !isHidden(path)) this.add(path, event.path);
      return { left: [], known: true };
    }
    if (!event.folder) {
      this.remove(path);
      return { left: [], known: this.#seen.has(path) };
    }
    const left = [...this.#rawByPath.keys()].filter((file) => below(path, file)).sort();
    for (const file of left) this.remove(file);
    return { left, known: left.length > 0 };
  }

  /**
   * Every event of a folder may change the list, and so may a file that appears in a folder the list
   * does not hold. Any other event leaves the app's folders as they are.
   */
  #noteFolders(event: IoEvent): void {
    const folders = this.#folders;
    if (folders === null) return;
    if (event.folder && event.kind === "create") {
      if (!folders.add(event.path)) this.#folders = null;
      return;
    }
    if (event.folder || event.kind === "rename") {
      this.#folders = null;
      return;
    }
    if (event.kind === "delete") return;
    const parent = vaultPathOf(parentOf(event.path));
    if (parent !== null && !folders.has(parent)) this.#folders = null;
  }

  #noteRename(event: Extract<IoEvent, { kind: "rename" }>, path: VaultPath): IndexedChange {
    const to = vaultPathOf(event.toPath);
    if (!event.folder) {
      const known = this.#seen.has(path);
      this.remove(path);
      if (to !== null && !isHidden(to)) this.add(to, event.toPath);
      return { left: [], known };
    }
    const moved = [...this.#rawByPath.entries()].filter(([file]) => below(path, file));
    for (const [file] of moved) this.remove(file);
    const left: VaultPath[] = [];
    for (const [file, raw] of moved) {
      const target = to === null ? null : vaultPathOf(`${to}${file.slice(path.length)}`);
      if (target === null || isHidden(target)) left.push(file);
      else this.add(target, `${event.toPath}${raw.slice(event.path.length)}`);
    }
    // The files may have been reported first, and then they stand below the new path already.
    const arrived = to !== null && [...this.#rawByPath.keys()].some((file) => below(to, file));
    return { left: left.sort(), known: moved.length > 0 || arrived };
  }
}
