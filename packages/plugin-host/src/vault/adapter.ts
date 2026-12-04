/**
 * The vault adapter: `LocalVault` over `VaultIo` (A1 to A7 of the plan).
 *
 * The rule everything here serves: a file is changed only while it holds exactly what the intent
 * expects, and content the check did not see is never overwritten or removed. Where Obsidian offers
 * no checked write, the old file is moved aside first and checked there, where nobody else writes.
 *
 * The adapter's own changes run one at a time (`Mutex`). An error of the platform becomes the typed
 * `failed` result, with one exception: a file left moved aside that could not be put back throws
 * `VaultLimboError`, so the machine restarts and the start puts it back before anything else runs.
 *
 * A full disk throws `VaultFullError`, so sync pauses. A write can be cut short by it, so what would
 * be missing or cut short meanwhile is changed only once a copy of the new bytes has fit in the
 * hidden folder. Where the room is gone even so, what was cut short is taken back.
 */
import {
  type ContentHash,
  type ContentHasher,
  type DeviceStoreSnapshot,
  type ExpectedContent,
  type GroupMoveStep,
  type IntentResult,
  type LocalFileInfo,
  type LocalVault,
  type MaybePromise,
  type PathPolicy,
  sha256ContentHash,
  toByteSize,
  utf8Encode,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import type { ObsidianAssumptions } from "../assumptions.js";
import { saysFull, VaultFullError } from "../disk-full.js";
import type { HostClock, HostLog, VaultNotices, WithheldReason } from "../ports.js";
import { PendingEchoes } from "./echoes.js";
import { HashCache, type HashCacheStorage } from "./hash-cache.js";
import { HIDDEN_FOLDER, HiddenFolder, hiddenKind, type MovedNote } from "./hidden-folder.js";
import type { IoAdapter, IoStat, VaultIo } from "./io.js";
import { Mutex } from "./mutex.js";
import { belowRoot, outsidePath, type UnsafePath, unsafePath } from "./path-guard.js";
import { foldersOf, isHidden, PathIndex, parentOf, vaultPathOf } from "./path-index.js";
import { bytesOf, textOf } from "./text.js";

/** A file is moved aside and could not be put back. Only a start, which puts it back, may go on. */
export class VaultLimboError extends Error {
  override readonly name = "VaultLimboError";

  constructor() {
    super("a file moved aside could not be put back");
  }
}

export interface VaultAdapterOptions {
  readonly io: VaultIo;
  readonly paths: PathPolicy;
  readonly hasher: ContentHasher;
  readonly clock: HostClock;
  readonly log: HostLog;
  readonly notices: VaultNotices;
  readonly assumptions: ObsidianAssumptions;
  readonly hashCache?: HashCacheStorage;
  /** The folder of Obsidian's settings in this vault. Absent or null: `.obsidian`. */
  readonly settingsFolder?: string | null;
  /**
   * Whether this device can hold a file at the path (`DeviceCapabilities.canRepresent`). Asked of
   * every path where an intent would put a file. Absent: only the rules every device shares.
   */
  readonly canHold?: (path: VaultPath) => boolean;
  /** The name of the `n`th visible copy of a file that could not be put back. From 1. */
  readonly recoveredName?: (stem: string, extension: string, n: number) => string;
}

/** What stands at a path now. */
type Standing =
  | { readonly kind: "absent" }
  | { readonly kind: "file"; readonly bytes: Uint8Array; readonly hash: ContentHash }
  /** A file is there and its bytes cannot be had: never the same as absent (X8-D). */
  | { readonly kind: "withheld"; readonly reason: WithheldReason };

const ABSENT: Standing = { kind: "absent" };
const APPLIED: IntentResult = { kind: "applied" };
const ALREADY_APPLIED: IntentResult = { kind: "already-applied" };
const IO_FAILURE: IntentResult = { kind: "failed", cause: "io" };

/** A temporary path of a folder move, as the core names it: one name below the hidden folder. */
const TEMPORARY = /^\.sync-tmp\/\d+-\d+$/;
/** So many paths are remembered as checked. Beyond it the memory starts again. */
const CHECKED_PATHS = 20_000;

/** A path an intent names, and whether the intent puts a file there. */
interface Place {
  readonly path: unknown;
  readonly lands: boolean;
}

interface Refusal {
  readonly path: unknown;
  readonly why: UnsafePath;
}

const READ_ATTEMPTS = 3;
const READ_RETRY_MS = 250;
const EDITOR_ATTEMPTS = 3;
const CACHE_SAVE_DELAY_MS = 30_000;

function hashAt(standing: Standing): ContentHash | null {
  return standing.kind === "file" ? standing.hash : null;
}

function matches(standing: Standing, expected: ExpectedContent): boolean {
  if (expected === "absent") return standing.kind === "absent";
  return hashAt(standing) === expected;
}

function refused(found: ContentHash | null): IntentResult {
  return { kind: "expectation-failed", found: found ?? "absent" };
}

function defaultRecoveredName(stem: string, extension: string, n: number): string {
  return `${stem} (recovered${n === 1 ? "" : ` ${n}`})${extension}`;
}

/** Whether a write of `whole` that was cut short would have left `found`. */
function isCutShort(found: Uint8Array, whole: Uint8Array): boolean {
  return found.length < whole.length && found.every((byte, i) => byte === whole[i]);
}

/**
 * The vault, where each change the host makes keeps the index's list of the app's folders right: a
 * folder it makes joins the list, a file put into a folder the list holds changes no folder, and any
 * other change, done or failed, makes the list be read again. Each call is looked up when it is made,
 * so it is always the vault's own as it is then.
 */
function keepingFolders(io: VaultIo, index: PathIndex): VaultIo {
  const after = async <R>(change: () => Promise<R>, keeps = false): Promise<R> => {
    try {
      return await change();
    } finally {
      if (!keeps) index.forgetFolders();
    }
  };
  const into = (raw: string): boolean => index.inListedFolder(raw);
  return {
    getFiles: () => io.getFiles(),
    getFile: (path) => io.getFile(path),
    getFolders: () => io.getFolders(),
    readBinary: (path) => io.readBinary(path),
    openViews: (path) => io.openViews(path),
    subscribe: (listener) => io.subscribe(listener),
    processText: (path, change) => after(() => io.processText(path, change), into(path)),
    createBinary: (path, bytes) => after(() => io.createBinary(path, bytes), into(path)),
    createFolder: async (path) => {
      try {
        await io.createFolder(path);
      } catch (error) {
        index.forgetFolders();
        throw error;
      }
      index.folderMade(path);
    },
    rename: (path, toPath) => after(() => io.rename(path, toPath), into(toPath)),
    trash: (path, system) => after(() => io.trash(path, system)),
    adapter: {
      exists: (path, sensitive) => io.adapter.exists(path, sensitive),
      stat: (path) => io.adapter.stat(path),
      list: (folder) => io.adapter.list(folder),
      readBinary: (path) => io.adapter.readBinary(path),
      writeBinary: (path, bytes) => after(() => io.adapter.writeBinary(path, bytes), into(path)),
      rename: (path, toPath) => after(() => io.adapter.rename(path, toPath), into(toPath)),
      // The app lists nothing hidden, so the host's own hidden folder changes none of its folders.
      remove: (path) => after(() => io.adapter.remove(path), isHidden(path)),
      mkdir: (path) => after(() => io.adapter.mkdir(path), isHidden(path)),
      trash: (path, system) => after(() => io.adapter.trash(path, system), isHidden(path)),
      // Where the platform can say where a path really is, it still says so here: without it no
      // link out of the vault would be noticed (security review, finding S1).
      get realPath(): IoAdapter["realPath"] {
        const { adapter } = io;
        return adapter.realPath === undefined
          ? undefined
          : (path) => adapter.realPath?.(path) ?? Promise.resolve(null);
      },
    },
  };
}

function splitName(path: string): { folder: string; stem: string; extension: string } {
  const folder = parentOf(path);
  const name = folder === "" ? path : path.slice(folder.length + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return { folder, stem: name, extension: "" };
  return { folder, stem: name.slice(0, dot), extension: name.slice(dot) };
}

export class VaultAdapter implements LocalVault {
  readonly index: PathIndex;
  readonly echoes = new PendingEchoes();
  readonly #options: VaultAdapterOptions;
  readonly #io: VaultIo;
  readonly #hidden: HiddenFolder;
  readonly #cache = new HashCache();
  readonly #mutex = new Mutex();
  readonly #noticed = new Set<string>();
  /** Paths the check that asks nothing of the disk has passed, by where a file lands or not. */
  readonly #checked = new Set<string>();
  #staged: (hash: ContentHash) => MaybePromise<Uint8Array | null> = () => null;
  #saveTimer: unknown = null;
  /** A file of the vault stands in the hidden folder, and nothing has settled where it goes. */
  #away = false;

  constructor(options: VaultAdapterOptions) {
    this.#options = options;
    this.index = new PathIndex(options.io, options.paths);
    this.#io = keepingFolders(options.io, this.index);
    this.#hidden = new HiddenFolder(this.#io);
  }

  // The life of the adapter.

  /** Reads what earlier runs remembered. Called once, before the first start. */
  async open(): Promise<void> {
    this.index.refresh();
    const storage = this.#options.hashCache;
    if (storage === undefined || !this.#caching()) return;
    try {
      const entries = this.#cache.load(await storage.load());
      this.#options.log.write("hash-cache-loaded", { entries });
    } catch {
      // A lost memory only means every file is read.
    }
  }

  /** The machine starts: what was expected of an earlier start is gone, as after a crash. */
  beginStart(staged: (hash: ContentHash) => MaybePromise<Uint8Array | null>): void {
    this.#staged = staged;
    this.echoes.clear();
    this.#cache.beginStart();
    this.index.refresh();
  }

  async close(): Promise<void> {
    if (this.#saveTimer !== null) this.#options.clock.clearTimer(this.#saveTimer);
    this.#saveTimer = null;
    await this.#saveCache();
  }

  /** Runs `work` while the adapter changes nothing, so it sees no state in the middle of a change. */
  whenIdle<T>(work: () => Promise<T>): Promise<T> {
    return this.#mutex.run(work);
  }

  /** An event named this path, so nothing remembered about it is used. */
  touched(path: VaultPath): void {
    this.#cache.forget(path);
  }

  #caching(): boolean {
    const { assumptions, hashCache } = this.#options;
    return assumptions.useHashCacheAtStart && hashCache !== undefined;
  }

  /** The hash of what stands at the path now, read from the disk. Null when nothing stands there. */
  async hashNow(path: VaultPath): Promise<ContentHash | null> {
    if (outsidePath(path, this.#options.paths) !== null) return null;
    const standing = await this.#look(path);
    return standing.kind === "withheld" ? this.#opaque(path) : hashAt(standing);
  }

  // The LocalVault interface.

  async read(path: VaultPath): Promise<Uint8Array | null> {
    if (isHidden(path) || outsidePath(path, this.#options.paths) !== null) return null;
    const standing = await this.#look(path);
    return standing.kind === "file" ? standing.bytes : null;
  }

  async hash(path: VaultPath): Promise<ContentHash | null> {
    if (isHidden(path) || outsidePath(path, this.#options.paths) !== null) return null;
    if (this.#cache.mayAnswer(path)) {
      const remembered = await this.#remembered(path);
      if (remembered !== null) return remembered;
    }
    const before = this.#caching() ? await this.#stat(path) : null;
    const standing = await this.#look(path);
    if (standing.kind === "absent") return null;
    if (standing.kind === "withheld") return this.#opaque(path);
    if (before !== null) await this.#remember(path, before, standing.hash);
    return standing.hash;
  }

  async list(): Promise<readonly LocalFileInfo[]> {
    const { clashes } = this.index.refresh();
    for (const path of clashes) this.#withhold(path, "name-clash");
    const limit = this.#options.assumptions.fileLimit;
    const out: LocalFileInfo[] = [];
    for (const file of this.#io.getFiles()) {
      if (isHidden(file.path)) continue;
      const path = vaultPathOf(file.path);
      if (path === null || this.index.raw(path) !== file.path) continue;
      if (limit !== null && file.stat.size > limit) {
        this.#withhold(path, "too-large");
        continue;
      }
      out.push({
        path,
        size: toByteSize(file.stat.size),
        modifiedMs: Math.max(0, Math.trunc(file.stat.mtime)),
      });
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  applyIntent(intent: VaultIntent): Promise<IntentResult> {
    return this.#mutex.run(async () => {
      if (!intent.started) {
        throw new RangeError(`intent ${intent.intentId} was applied before started was committed`);
      }
      const result = await this.#guarded(() => this.#apply(intent));
      if (result.kind === "failed") this.#options.log.write("intent-io-failed");
      return result;
    });
  }

  /**
   * Looks through the hidden folder before the first local change of a start (A2). A file moved
   * aside goes back to its path, or, when that is taken and the content is not one the server
   * holds, to a visible path beside it. The temporary files of open folder moves stay. With no
   * snapshot the store is lost, so nothing explains them.
   */
  recover(snapshot: Pick<DeviceStoreSnapshot, "intents"> | null): Promise<void> {
    return this.#mutex.run(async () => {
      try {
        await this.#sweep(snapshot);
      } catch (error) {
        this.#throwIfFull(error);
        throw error;
      }
    });
  }

  async #sweep(snapshot: Pick<DeviceStoreSnapshot, "intents"> | null): Promise<void> {
    const open = new Set<string>();
    for (const intent of snapshot?.intents ?? []) {
      for (const step of intent.steps ?? []) {
        if (step.temporaryPath !== null) open.add(step.temporaryPath);
      }
    }
    const { files, notes } = await this.#hidden.files();
    for (const file of files) {
      const kind = hiddenKind(file);
      if (kind === "copy") await this.#hidden.drop(file);
      else if (kind === "aside") await this.#resolveAside(file);
      else if (kind === "group" && open.has(file)) continue;
      else await this.#resolveUnexplained(file);
    }
    for (const { file, from } of await this.#hidden.binned()) {
      const origin = vaultPathOf(from);
      if (origin === null || !this.#mayReturnTo(origin)) await this.#recoverLeaf(file);
      else await this.#putBack(origin, this.#rawTarget(origin), file);
    }
    for (const note of notes) {
      const file = this.#hidden.fileOfNote(note);
      if (!(await this.#hidden.exists(file))) await this.#hidden.drop(file);
    }
    this.#options.log.write("sweep", { files: files.length });
  }

  // Looking.

  async #stat(path: VaultPath): Promise<IoStat | null> {
    const raw = this.index.raw(path);
    if (this.#options.assumptions.listedStatFollowsOutsideChanges) {
      return this.#io.getFile(raw)?.stat ?? null;
    }
    try {
      const stat = await this.#io.adapter.stat(raw);
      return stat?.type === "file" ? stat : null;
    } catch {
      return null;
    }
  }

  async #remembered(path: VaultPath): Promise<ContentHash | null> {
    // A file the app does not list by this exact spelling is never answered from memory.
    if (this.#io.getFile(this.index.raw(path)) === null) return null;
    const stat = await this.#stat(path);
    return stat === null ? null : this.#cache.take(path, stat);
  }

  async #remember(path: VaultPath, before: IoStat, hash: ContentHash): Promise<void> {
    const wall = this.#options.clock.wallMs();
    if (wall - before.mtime < this.#options.assumptions.mtimeSettleMs) return;
    const after = await this.#stat(path);
    if (after === null || after.mtime !== before.mtime || after.size !== before.size) return;
    this.#cache.remember(path, before, hash);
    if (this.#saveTimer !== null) return;
    this.#saveTimer = this.#options.clock.setTimer(() => {
      this.#saveTimer = null;
      void this.#saveCache();
    }, CACHE_SAVE_DELAY_MS);
  }

  async #saveCache(): Promise<void> {
    const entries = this.#cache.takeChanged();
    if (entries === null) return;
    try {
      await this.#options.hashCache?.save(entries);
    } catch {
      // Losing the memory only means every file is read.
    }
  }

  /** The file at a path now, always read from the disk. */
  async #look(path: VaultPath): Promise<Standing> {
    const raw = this.index.raw(path);
    const listed = this.#io.getFile(raw);
    const { adapter } = this.#io;
    if (listed === null) {
      // The app may not have noticed yet what another program put there.
      if (!(await adapter.exists(raw, true))) return ABSENT;
      const stat = await adapter.stat(raw);
      if (stat === null || stat.type === "folder") return ABSENT;
    }
    const stat = listed === null ? await adapter.stat(raw) : listed.stat;
    const limit = this.#options.assumptions.fileLimit;
    if (stat !== null && limit !== null && stat.size > limit) {
      this.#withhold(path, "too-large");
      return { kind: "withheld", reason: "too-large" };
    }
    for (let attempt = 1; ; attempt++) {
      try {
        const bytes = await (listed === null ? adapter.readBinary(raw) : this.#io.readBinary(raw));
        return { kind: "file", bytes, hash: await this.#options.hasher.hash(bytes) };
      } catch {
        if (!(await adapter.exists(raw, true))) return ABSENT;
        if (attempt >= READ_ATTEMPTS) {
          this.#withhold(path, "unreadable");
          return { kind: "withheld", reason: "unreadable" };
        }
        await this.#sleep(READ_RETRY_MS);
      }
    }
  }

  /**
   * The answer of `vault-hash` for a file that is there and cannot be read: a hash that equals no
   * content. The port has no such answer, and "absent" would let a file become missing or a delete.
   */
  #opaque(path: VaultPath): ContentHash {
    return sha256ContentHash(utf8Encode(`obsidockd: not readable on this device\n${path}`));
  }

  #withhold(path: VaultPath, reason: WithheldReason): void {
    const key = `${reason}\n${path}`;
    if (this.#noticed.has(key)) return;
    this.#noticed.add(key);
    this.#options.log.write("file-withheld");
    this.#options.notices.withheld(path, reason);
  }

  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.#options.clock.setTimer(resolve, ms);
    });
  }

  /** Runs a change. A platform error is a failed change, unless it left a file moved aside. */
  async #guarded(change: () => Promise<IntentResult>): Promise<IntentResult> {
    this.#away = false;
    try {
      return await change();
    } catch (error) {
      // With a file moved aside too: the next start, which waits for room, puts it back.
      this.#throwIfFull(error);
      if (error instanceof VaultLimboError) throw error;
      if (this.#away) throw new VaultLimboError();
      return IO_FAILURE;
    }
  }

  // Room.

  #fullOf(error: unknown, bytes: number | null = null): VaultFullError | null {
    if (error instanceof VaultFullError) return error;
    return saysFull(error, this.#options.assumptions) ? new VaultFullError(bytes) : null;
  }

  #throwIfFull(error: unknown, bytes: number | null = null): void {
    const full = this.#fullOf(error, bytes);
    if (full !== null) throw full;
  }

  /** Writes the hidden copy of new bytes. Nothing of it stays when it does not fit. */
  async #writeCopy(bytes: Uint8Array, id: number): Promise<string> {
    const copy = this.#hidden.copyPath(id);
    try {
      await this.#hidden.writeCopy(copy, bytes);
      return copy;
    } catch (error) {
      await this.#quietly(() => this.#hidden.drop(copy));
      this.#throwIfFull(error, bytes.length);
      throw error;
    }
  }

  /** Throws when the disk has no room for these bytes now. Leaves nothing. */
  async #needRoom(bytes: Uint8Array, id: number): Promise<void> {
    const copy = await this.#writeCopy(bytes, id);
    await this.#quietly(() => this.#hidden.drop(copy));
  }

  /** Runs a change while the copy of its bytes lies ready in the hidden folder. */
  async #withCopy<T>(
    bytes: Uint8Array,
    id: number,
    change: (copy: string) => Promise<T>,
  ): Promise<T> {
    const copy = await this.#writeCopy(bytes, id);
    try {
      return await change(copy);
    } finally {
      await this.#quietly(() => this.#hidden.drop(copy));
    }
  }

  /** `createBinary`, which refuses an existing path, so a file it cut short is its own to remove. */
  async #createNew(raw: string, bytes: Uint8Array): Promise<boolean> {
    try {
      await this.#io.createBinary(raw, bytes);
      return true;
    } catch (error) {
      const full = this.#fullOf(error, bytes.length);
      if (full === null) return false;
      await this.#quietly(async () => {
        const { adapter } = this.#io;
        if (!(await adapter.exists(raw, true))) return;
        if (isCutShort(await adapter.readBinary(raw), bytes)) await adapter.remove(raw);
      });
      throw full;
    }
  }

  // Open notes.

  /** Writes unsaved typing to the disk, where the checks can see it. */
  async #flush(path: VaultPath): Promise<void> {
    for (const view of this.#io.openViews(this.index.raw(path))) await view.save();
  }

  /** Whether no open view of the file holds text the disk does not. Synchronous. */
  #viewsHold(path: VaultPath, hash: ContentHash): boolean {
    return this.#io.openViews(this.index.raw(path)).every((view) => {
      const bytes = bytesOf(view.getValue());
      return bytes !== null && sha256ContentHash(bytes) === hash;
    });
  }

  #busy(): IntentResult {
    this.#options.log.write("intent-view-busy");
    return IO_FAILURE;
  }

  // Places.

  /** The raw path a new file gets: below its folder as the app spells it (X6-D). */
  #rawTarget(path: VaultPath): string {
    const parent = parentOf(path);
    if (parent === "") return path;
    const raw = this.index.folders().raw(parent as VaultPath);
    return raw === undefined ? path : `${raw}${path.slice(parent.length)}`;
  }

  async #ensureParents(raw: string): Promise<void> {
    for (const folder of foldersOf(raw)) {
      if (await this.#io.adapter.exists(folder, true)) continue;
      await this.#io.createFolder(folder);
    }
  }

  /**
   * Why nothing may be put at a path that holds no file: a folder stands there, a file stands where
   * a folder must be, or the disk would take the path for another spelling (A6). Null when free.
   * `leaving` is a file that will be gone before anything lands.
   */
  async #blocked(path: VaultPath, leaving: VaultPath | null): Promise<IntentResult | null> {
    const ancestors = foldersOf(path) as VaultPath[];
    if (ancestors.some((folder) => this.index.has(folder))) return IO_FAILURE;
    if (this.#options.assumptions.diskMayFoldNames) {
      const other = this.index.spellings(path).find((spelling) => spelling !== leaving);
      if (other !== undefined) {
        this.#withhold(path, "name-clash");
        return IO_FAILURE;
      }
      const folders = this.index.folders();
      for (const ancestor of ancestors) {
        const spelled = folders.spelledAs(ancestor);
        if (spelled.length > 0 && !spelled.includes(ancestor)) {
          this.#withhold(path, "folder-clash");
          return IO_FAILURE;
        }
      }
    }
    const stat = await this.#io.adapter.stat(this.#rawTarget(path));
    if (stat === null) return null;
    if (stat.type === "folder") return IO_FAILURE;
    // A file the listing does not name at this spelling: the disk folds the two names, or another
    // program just put it there.
    return leaving !== null && this.#options.paths.sameKey(leaving, path) ? null : IO_FAILURE;
  }

  /**
   * Puts bytes at a raw path where nothing stands, and never over anything. True when they landed.
   * Through a verified copy and a rename where a rename refuses an existing target (X2-C), and
   * through `createBinary`, which is documented to refuse one, anywhere else. `copy` is the hidden
   * copy of the bytes where one lies ready.
   */
  async #place(
    raw: string,
    bytes: Uint8Array,
    hash: ContentHash,
    id: number,
    copy: string | null,
  ): Promise<boolean> {
    await this.#ensureParents(raw);
    if (!this.#options.assumptions.renameRefusesExistingTarget) {
      // Its room is for the file itself.
      if (copy !== null) await this.#quietly(() => this.#hidden.drop(copy));
      return this.#createNew(raw, bytes);
    }
    const ready = copy ?? (await this.#writeCopy(bytes, id));
    try {
      const written = await this.#hidden.read(ready);
      if (written === null || (await this.#options.hasher.hash(written)) !== hash) return false;
      await this.#io.adapter.rename(ready, raw);
      return true;
    } catch (error) {
      this.#throwIfFull(error, bytes.length);
      return false;
    } finally {
      await this.#quietly(() => this.#hidden.drop(ready));
    }
  }

  /** `#place`, where a full disk is an answer too, because a file must first be put back. */
  async #tryPlace(
    raw: string,
    bytes: Uint8Array,
    hash: ContentHash,
    id: number,
    copy: string | null,
  ): Promise<{ readonly placed: boolean; readonly full: VaultFullError | null }> {
    try {
      return { placed: await this.#place(raw, bytes, hash, id, copy), full: null };
    } catch (error) {
      if (!(error instanceof VaultFullError)) throw error;
      return { placed: false, full: error };
    }
  }

  /** Moves a file of the hidden folder to a raw path where nothing stands. */
  async #placeHidden(file: string, raw: string, bytes: Uint8Array): Promise<boolean> {
    await this.#ensureParents(raw);
    if (!this.#options.assumptions.renameRefusesExistingTarget) return this.#createNew(raw, bytes);
    try {
      await this.#io.adapter.rename(file, raw);
      return true;
    } catch (error) {
      this.#throwIfFull(error);
      return false;
    }
  }

  async #quietly(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch {
      // What is left in the hidden folder is found by the next start's sweep.
    }
  }

  /** A file stands at the path, so nothing that belongs there is still away. */
  #landed(path: VaultPath, raw: string): void {
    this.#away = false;
    this.index.add(path, raw);
    this.#cache.forget(path);
  }

  #gone(path: VaultPath): void {
    this.index.remove(path);
    this.#cache.forget(path);
  }

  // Applying intents.

  /**
   * Nothing is looked at, written, moved or removed for an intent with one refused path (finding
   * S1). The answer is the one the core knows for "not applied": it keeps the intent and does not
   * pass the entry.
   */
  async #apply(intent: VaultIntent): Promise<IntentResult> {
    const refusal = await this.#refusal(intent);
    if (refusal !== null) return this.#refuse(refusal);
    return this.#applyChecked(intent);
  }

  // The last check of every path (finding S1).

  /** Every path the intent names. Null for an intent of no known kind. */
  #placesOf(intent: VaultIntent): Place[] | null {
    const action: string = intent.action;
    switch (action) {
      case "write":
        if (intent.toPath === null || intent.toPath === intent.path) {
          return [{ path: intent.path, lands: true }];
        }
        return [
          { path: intent.path, lands: false },
          { path: intent.toPath, lands: true },
        ];
      case "move":
        return [
          { path: intent.path, lands: false },
          ...(intent.toPath === null ? [] : [{ path: intent.toPath, lands: true }]),
        ];
      case "remove":
      case "remove-held":
        return [{ path: intent.path, lands: false }];
      case "group-move":
        // Every step, not only the next one: no member leaves its place for a move that will stop.
        return (intent.steps ?? []).flatMap((step) => [
          { path: step.fromPath, lands: false },
          { path: step.toPath, lands: true },
        ]);
      default:
        return null;
    }
  }

  /** Why the path may not be named, by what can be said without the disk. */
  #unsafe({ path, lands }: Place): UnsafePath | null {
    const key = `${lands ? "1" : "0"}${typeof path === "string" ? path : ""}`;
    if (typeof path === "string" && this.#checked.has(key)) return null;
    const { paths, settingsFolder, canHold } = this.#options;
    let why = unsafePath(path, { paths, settingsFolder: settingsFolder ?? null });
    if (why === null && lands && canHold !== undefined && !canHold(path as VaultPath)) {
      why = "not-here";
    }
    if (why !== null) return why;
    if (this.#checked.size >= CHECKED_PATHS) this.#checked.clear();
    this.#checked.add(key);
    return null;
  }

  /** The first path of the intent that is refused, or null when every path is taken. */
  async #refusal(intent: VaultIntent): Promise<Refusal | null> {
    const places = this.#placesOf(intent);
    if (places === null) return { path: intent.path, why: "not-a-path" };
    for (const place of places) {
      const why = this.#unsafe(place);
      if (why !== null) return { path: place.path, why };
    }
    let touched: readonly unknown[] = places.map((place) => place.path);
    if (intent.action === "group-move") {
      for (const step of intent.steps ?? []) {
        const temporary: unknown = step.temporaryPath;
        if (temporary === null) continue;
        if (typeof temporary !== "string" || !TEMPORARY.test(temporary)) {
          return { path: temporary, why: "temporary-path" };
        }
      }
      const step = intent.steps?.[intent.nextStep];
      touched = step === undefined ? [] : [step.fromPath, step.toPath];
    }
    // The disk is asked only about the paths this call would touch.
    for (const path of touched) {
      const why = await this.#unsafeOnDisk(path as VaultPath);
      if (why !== null) return { path, why };
    }
    return null;
  }

  /**
   * What only the disk can say. A folder on the way that the disk has under another spelling, and
   * that the app does not list, is refused: a hidden folder reached by a short name of Windows such
   * as `OBSIDI~1`, or by other letters. A listed folder of another spelling is `#blocked`'s to
   * refuse, with its own notice. Where the platform can follow links, a link on the way is refused
   * when it leads out of the vault or to a place that is itself refused. A link that stays inside
   * the vault at a place sync may write is followed, as before.
   */
  async #unsafeOnDisk(path: VaultPath): Promise<UnsafePath | null> {
    const { adapter } = this.#io;
    const raw = this.index.has(path) ? this.index.raw(path) : this.#rawTarget(path);
    const folders = foldersOf(raw);
    let listed: Set<string> | null = null;
    for (const folder of folders) {
      if (await adapter.exists(folder, true)) continue;
      if (!(await adapter.exists(folder, false))) break;
      const { paths } = this.#options;
      if (listed === null) {
        listed = new Set();
        for (const each of this.#io.getFolders()) {
          const named = vaultPathOf(each);
          if (named !== null) listed.add(paths.canonicalKey(named));
        }
      }
      const named = vaultPathOf(folder);
      if (named === null || !listed.has(paths.canonicalKey(named))) return "other-spelling";
    }
    if (adapter.realPath === undefined) return null;
    const root = await adapter.realPath("");
    if (root === null) return "link";
    for (const place of [raw, ...folders.reverse()]) {
      const full = await adapter.realPath(place);
      if (full === null) continue;
      const inside = belowRoot(root, full);
      if (inside === null) return "link";
      const there = `${inside}${raw.slice(place.length)}`;
      if (there === raw) return null;
      const named = vaultPathOf(there);
      if (named === null) return "link";
      const { paths, settingsFolder } = this.#options;
      const why = unsafePath(named, { paths, settingsFolder: settingsFolder ?? null });
      return why === null ? null : "link";
    }
    return null;
  }

  /** Tells the person once, and answers as for a change that could not be made. */
  #refuse({ path, why }: Refusal): IntentResult {
    const text = typeof path === "string" ? path : "";
    this.#options.log.write("path-refused");
    const key = `refused\n${text}`;
    if (!this.#noticed.has(key)) {
      this.#noticed.add(key);
      const { notices } = this.#options;
      if (notices.refused !== undefined) notices.refused(text, why);
      else notices.withheld(text as VaultPath, "unreadable");
    }
    return IO_FAILURE;
  }

  /**
   * Whether a file found in the hidden folder may go back to the path its note names. A note is the
   * host's own, written after the check, but one a kill left from before the check is not.
   */
  #mayReturnTo(path: VaultPath): boolean {
    return this.#unsafe({ path, lands: false }) === null;
  }

  /** Keeps a file of the hidden folder under its own name at the top of the vault. */
  async #recoverLeaf(file: string): Promise<void> {
    const leaf = file.slice(file.lastIndexOf("/") + 1).replace(/^\.+/, "");
    const origin = vaultPathOf(leaf);
    const fallback = "file" as VaultPath;
    await this.#recoverTo(origin !== null && this.#mayReturnTo(origin) ? origin : fallback, file);
  }

  #applyChecked(intent: VaultIntent): Promise<IntentResult> {
    switch (intent.action) {
      case "write":
        return intent.toPath === null || intent.toPath === intent.path
          ? this.#applyWrite(intent)
          : this.#applyWriteToNewPath(intent, intent.toPath);
      case "move":
        return this.#applyMove(intent);
      case "remove":
      case "remove-held":
        return this.#applyRemove(intent);
      case "group-move":
        return this.#applyGroupStep(intent);
    }
  }

  async #stagedBytes(hash: ContentHash): Promise<Uint8Array | null> {
    const bytes = await this.#staged(hash);
    if (bytes === null) return null;
    return (await this.#options.hasher.hash(bytes)) === hash ? bytes : null;
  }

  async #applyWrite(intent: VaultIntent): Promise<IntentResult> {
    const { path, contentHash } = intent;
    if (contentHash === null) return IO_FAILURE;
    await this.#flush(path);
    const current = await this.#look(path);
    if (current.kind === "withheld") return IO_FAILURE;
    if (hashAt(current) === contentHash) return ALREADY_APPLIED;
    if (!matches(current, intent.expectedSource)) return refused(hashAt(current));
    const bytes = await this.#stagedBytes(contentHash);
    if (bytes === null) return IO_FAILURE;
    if (current.kind === "absent") {
      return this.#create(path, bytes, contentHash, intent.intentId);
    }
    return this.#replace(path, current, bytes, contentHash, intent.intentId);
  }

  /** Changes both path and content: the new file lands first, and only then the source goes. */
  async #applyWriteToNewPath(intent: VaultIntent, toPath: VaultPath): Promise<IntentResult> {
    const { path, contentHash } = intent;
    if (contentHash === null) return IO_FAILURE;
    await this.#flush(path);
    await this.#flush(toPath);
    const source = await this.#look(path);
    const target = await this.#look(toPath);
    if (source.kind === "withheld" || target.kind === "withheld") return IO_FAILURE;
    if (source.kind === "absent" && hashAt(target) === contentHash) return ALREADY_APPLIED;
    if (!matches(source, intent.expectedSource)) return refused(hashAt(source));
    if (hashAt(target) !== contentHash) {
      if (!matches(target, intent.expectedTarget)) return refused(hashAt(target));
      const bytes = await this.#stagedBytes(contentHash);
      if (bytes === null) return IO_FAILURE;
      const landed =
        target.kind === "absent"
          ? await this.#create(toPath, bytes, contentHash, intent.intentId)
          : await this.#replace(toPath, target, bytes, contentHash, intent.intentId);
      if (landed.kind !== "applied") return landed;
    }
    return source.kind === "file" ? this.#removeFile(path, source.hash) : APPLIED;
  }

  async #applyMove(intent: VaultIntent): Promise<IntentResult> {
    const { path, toPath, expectedSource, expectedTarget } = intent;
    if (toPath === null) return IO_FAILURE;
    if (toPath === path) return ALREADY_APPLIED;
    return this.#moveWithinVault(path, toPath, expectedSource, expectedTarget, intent.intentId);
  }

  async #applyRemove(intent: VaultIntent): Promise<IntentResult> {
    await this.#flush(intent.path);
    const current = await this.#look(intent.path);
    if (current.kind === "absent") return ALREADY_APPLIED;
    if (current.kind === "withheld") return IO_FAILURE;
    if (!matches(current, intent.expectedSource)) return refused(current.hash);
    return this.#removeFile(intent.path, current.hash);
  }

  /** Applies the one step `nextStep` names. The core advances `nextStep` durably between calls. */
  async #applyGroupStep(intent: VaultIntent): Promise<IntentResult> {
    if (intent.steps === null) return IO_FAILURE;
    const step = intent.steps[intent.nextStep];
    if (step === undefined || step.state === "done" || step.state === "deferred") {
      return ALREADY_APPLIED;
    }
    const temporary = step.temporaryPath;
    if (temporary !== null && !temporary.startsWith(`${HIDDEN_FOLDER}/`)) return IO_FAILURE;
    if (step.state === "at-temporary") return this.#moveFromTemporary(step, intent.intentId);
    if (step.state === "discard") return this.#discardTemporary(step);
    if (temporary !== null) return this.#moveToTemporary(step, temporary, intent.intentId);
    return this.#moveWithinVault(
      step.fromPath,
      step.toPath,
      step.expectedSource,
      step.expectedTarget,
      intent.intentId,
    );
  }

  // Writing.

  async #create(
    path: VaultPath,
    bytes: Uint8Array,
    hash: ContentHash,
    id: number,
  ): Promise<IntentResult> {
    const blocked = await this.#blocked(path, null);
    if (blocked !== null) return blocked;
    const raw = this.#rawTarget(path);
    this.echoes.writes.expect(path, hash);
    const { placed, full } = await this.#tryPlace(raw, bytes, hash, id, null);
    if (placed) {
      this.#landed(path, raw);
      return APPLIED;
    }
    const after = await this.#look(path);
    if (hashAt(after) === hash) {
      this.#landed(path, raw);
      return APPLIED;
    }
    this.echoes.writes.end(path);
    if (full !== null && (after.kind !== "file" || isCutShort(after.bytes, bytes))) throw full;
    return after.kind === "file" ? refused(after.hash) : IO_FAILURE;
  }

  /** Replaces a file that holds `current`, by the way its kind allows (the table of A1). */
  async #replace(
    path: VaultPath,
    current: Extract<Standing, { kind: "file" }>,
    bytes: Uint8Array,
    hash: ContentHash,
    id: number,
  ): Promise<IntentResult> {
    const { assumptions } = this.#options;
    const raw = this.index.raw(path);
    // A file the app has not noticed yet is nobody's to change. It will be at the retry.
    if (this.#io.getFile(raw) === null) return IO_FAILURE;
    const small = Math.max(current.bytes.length, bytes.length) <= assumptions.syncHashLimit;
    const oldText = small ? textOf(current.bytes) : null;
    const newText = small ? textOf(bytes) : null;
    if (oldText !== null && newText !== null) {
      if (this.#io.openViews(raw).length === 0 || assumptions.processIsSafeForOpenNote) {
        return this.#replaceText(path, raw, current.hash, newText, hash, id);
      }
      const lines = oldText.includes("\r") || newText.includes("\r");
      if (lines && !assumptions.editorKeepsLineEndings) return this.#busy();
      return this.#replaceInEditor(path, raw, current.hash, newText, hash, id);
    }
    if (!this.#viewsHold(path, current.hash)) return this.#busy();
    return this.#withCopy(bytes, id, async (copy) => {
      if (!this.#viewsHold(path, current.hash)) return this.#busy();
      return this.#replaceAside(path, raw, current.hash, bytes, hash, id, copy);
    });
  }

  /** `Vault.process`: the check and the change are one step inside Obsidian. */
  async #replaceText(
    path: VaultPath,
    raw: string,
    expected: ContentHash,
    newText: string,
    newHash: ContentHash,
    id: number,
  ): Promise<IntentResult> {
    const newBytes = utf8Encode(newText);
    await this.#needRoom(newBytes, id);
    this.echoes.writes.expect(path, newHash);
    let returned = false;
    let threw = false;
    let full: VaultFullError | null = null;
    let oldText = "";
    try {
      await this.#io.processText(raw, (text) => {
        const bytes = bytesOf(text);
        if (bytes === null || sha256ContentHash(bytes) !== expected) return text;
        returned = true;
        oldText = text;
        return newText;
      });
    } catch (error) {
      threw = true;
      full = this.#fullOf(error, newBytes.length);
    }
    if (returned && !threw) {
      this.#cache.forget(path);
      return APPLIED;
    }
    const after = await this.#look(path);
    if (hashAt(after) === newHash) return APPLIED;
    this.echoes.writes.end(path);
    if (full !== null) {
      if (after.kind !== "file" || after.hash === expected) throw full;
      if (returned && isCutShort(after.bytes, newBytes)) {
        await this.#restoreText(raw, after.bytes, oldText);
        throw full;
      }
    }
    if (after.kind === "withheld" || hashAt(after) === expected) return IO_FAILURE;
    return refused(hashAt(after));
  }

  /**
   * Puts the old text back where a write of the new one was cut short. Where it does not fit
   * either, the next start finds the file as after a kill inside the write (FR-125).
   */
  async #restoreText(raw: string, torn: Uint8Array, oldText: string): Promise<void> {
    const tornText = textOf(torn);
    if (tornText === null) return;
    await this.#quietly(() =>
      this.#io.processText(raw, (text) => (text === tornText ? oldText : text)),
    );
  }

  /**
   * An open note: flush the typing, then compare and replace in one synchronous block, so no key
   * press can fall between the two, then save and look at the disk.
   */
  async #replaceInEditor(
    path: VaultPath,
    raw: string,
    expected: ContentHash,
    newText: string,
    newHash: ContentHash,
    id: number,
  ): Promise<IntentResult> {
    const newBytes = utf8Encode(newText);
    await this.#needRoom(newBytes, id);
    for (let attempt = 0; attempt < EDITOR_ATTEMPTS; attempt++) {
      for (const view of this.#io.openViews(raw)) await view.save();
      const disk = await this.#look(path);
      if (disk.kind === "withheld") return IO_FAILURE;
      if (hashAt(disk) !== expected) return refused(hashAt(disk));
      const views = this.#io.openViews(raw);
      const view = views[0];
      if (view === undefined) return this.#replaceText(path, raw, expected, newText, newHash, id);
      const single = views.length === 1 && view.mode === "source";
      if (!single && !this.#options.assumptions.editorWayCoversEveryView) return this.#busy();
      // From here to `setValue` nothing is awaited.
      if (!this.#viewsHold(path, expected)) continue;
      this.echoes.writes.expect(path, newHash);
      const oldText = view.getValue();
      view.setValue(newText);
      return this.#saveEditor(path, raw, expected, newBytes, oldText);
    }
    return this.#busy();
  }

  /** The editor holds the new text. The intent is done only once the disk does. */
  async #saveEditor(
    path: VaultPath,
    raw: string,
    expected: ContentHash,
    newBytes: Uint8Array,
    oldText: string,
  ): Promise<IntentResult> {
    for (let attempt = 0; attempt < EDITOR_ATTEMPTS; attempt++) {
      let full: VaultFullError | null = null;
      try {
        for (const view of this.#io.openViews(raw)) await view.save();
      } catch (error) {
        // The disk decides below.
        full = this.#fullOf(error, newBytes.length);
      }
      const disk = await this.#look(path);
      if (full !== null) {
        const cut = disk.kind === "file" && isCutShort(disk.bytes, newBytes);
        if (disk.kind !== "file" || disk.hash === expected || cut) {
          await this.#revertEditor(raw, newBytes, oldText);
          throw full;
        }
      }
      // Typing that followed the replacement may be saved with it. Its own event tells the core.
      if (disk.kind === "file" && disk.hash !== expected) {
        this.#cache.forget(path);
        return APPLIED;
      }
    }
    return IO_FAILURE;
  }

  /** The new text did not fit on the disk, so an editor that still shows just that shows the old. */
  async #revertEditor(raw: string, newBytes: Uint8Array, oldText: string): Promise<void> {
    const shown = sha256ContentHash(newBytes);
    for (const view of this.#io.openViews(raw)) {
      const bytes = bytesOf(view.getValue());
      if (bytes !== null && sha256ContentHash(bytes) === shown) view.setValue(oldText);
      await this.#quietly(() => view.save());
    }
  }

  /** Move the old file aside, check what was moved, then put the new one at the path. */
  async #replaceAside(
    path: VaultPath,
    raw: string,
    expected: ContentHash,
    bytes: Uint8Array,
    hash: ContentHash,
    id: number,
    copy: string,
  ): Promise<IntentResult> {
    const aside = await this.#hidden.freeAside(id);
    const note: MovedNote = { kind: "replace", from: path, expected, newHash: hash };
    if (!(await this.#moveOut(path, raw, aside, note))) return IO_FAILURE;
    const moved = await this.#hashHidden(aside);
    if (moved !== expected) return this.#returned(path, raw, aside, moved);
    this.echoes.writes.expect(path, hash);
    this.echoes.replaced.expect(path, hash);
    const { placed, full } = await this.#tryPlace(raw, bytes, hash, id, copy);
    const after = placed ? null : await this.#look(path);
    if (after === null || hashAt(after) === hash) {
      this.#landed(path, raw);
      await this.#dropAside(aside, expected, path);
      return APPLIED;
    }
    this.echoes.end(path);
    // Cut short and not to be removed: the moved file stays for the next start to decide.
    if (full !== null && after.kind === "file" && isCutShort(after.bytes, bytes)) throw full;
    if (after.kind === "file") {
      // Someone put a file at the path meanwhile. The moved content is the one the server holds.
      this.#away = false;
      await this.#dropAside(aside, expected, path);
      return refused(after.hash);
    }
    await this.#putBack(path, raw, aside);
    if (full !== null) throw full;
    return IO_FAILURE;
  }

  // Files in the hidden folder.

  /** Moves a file out of the vault, with its note written first. False when it did not move. */
  async #moveOut(path: VaultPath, raw: string, file: string, note: MovedNote): Promise<boolean> {
    let failure: unknown = null;
    try {
      await this.#hidden.writeNote(file, note);
    } catch (error) {
      await this.#quietly(() => this.#hidden.dropNote(file));
      throw error;
    }
    this.echoes.writes.end(path);
    try {
      await this.#io.adapter.rename(raw, file);
    } catch (error) {
      // What happened is read from the disk.
      failure = error;
    }
    if (!(await this.#hidden.exists(file))) {
      await this.#quietly(() => this.#hidden.drop(file));
      this.#throwIfFull(failure);
      return false;
    }
    this.#away = true;
    this.#gone(path);
    return true;
  }

  async #hashHidden(file: string): Promise<ContentHash | null> {
    try {
      const bytes = await this.#hidden.read(file);
      return bytes === null ? null : await this.#options.hasher.hash(bytes);
    } catch {
      return null;
    }
  }

  /** The moved file was not the expected one: it goes back, and the intent is refused. */
  async #returned(
    path: VaultPath,
    raw: string,
    file: string,
    moved: ContentHash | null,
  ): Promise<IntentResult> {
    const back = await this.#putBack(path, raw, file);
    if (back === "back") return moved === null ? IO_FAILURE : refused(moved);
    const now = await this.#look(path);
    return now.kind === "withheld" ? IO_FAILURE : refused(hashAt(now));
  }

  /**
   * Puts a moved file back at its path, or, when that is taken, at a visible path beside it. Never
   * returns with the file still hidden.
   */
  async #putBack(path: VaultPath, raw: string, file: string): Promise<"back" | "recovered"> {
    try {
      if ((await this.#look(path)).kind === "absent") {
        const bytes = await this.#hidden.read(file);
        if (bytes === null) throw new VaultLimboError();
        const hash = await this.#options.hasher.hash(bytes);
        this.echoes.writes.expect(path, hash);
        if (
          (await this.#placeHidden(file, raw, bytes)) &&
          hashAt(await this.#look(path)) !== null
        ) {
          this.#landed(path, raw);
          await this.#quietly(() => this.#hidden.drop(file));
          this.#options.log.write("file-put-back");
          return "back";
        }
        this.echoes.writes.end(path);
        if ((await this.#look(path)).kind === "absent") throw new VaultLimboError();
      }
      await this.#recoverTo(path, file);
      return "recovered";
    } catch (error) {
      this.#throwIfFull(error);
      if (error instanceof VaultLimboError) throw error;
      throw new VaultLimboError();
    }
  }

  /** Keeps a moved file at a visible path beside where it was. The core finds a new local file. */
  async #recoverTo(origin: VaultPath, file: string): Promise<void> {
    const bytes = await this.#hidden.read(file);
    if (bytes === null) {
      this.#away = false;
      return;
    }
    const name = this.#options.recoveredName ?? defaultRecoveredName;
    const { folder, stem, extension } = splitName(origin);
    for (let n = 1; n < 1_000; n++) {
      const leaf = name(stem, extension, n);
      const path = (folder === "" ? leaf : `${folder}/${leaf}`).normalize("NFC") as VaultPath;
      if (this.index.has(path) || (await this.#blocked(path, null)) !== null) continue;
      const raw = this.#rawTarget(path);
      if (!(await this.#placeHidden(file, raw, bytes))) continue;
      this.#landed(path, raw);
      await this.#quietly(() => this.#hidden.drop(file));
      this.#options.log.write("file-recovered");
      this.#options.notices.recovered(path);
      return;
    }
    throw new VaultLimboError();
  }

  /** Removes an old file whose replacement landed, unless a program kept writing into it (X5-C). */
  async #dropAside(file: string, expected: ContentHash, origin: VaultPath): Promise<void> {
    try {
      if (this.#options.assumptions.writersFollowRename) {
        if ((await this.#hashHidden(file)) !== expected) {
          await this.#recoverTo(origin, file);
          return;
        }
      }
      await this.#hidden.drop(file);
    } catch (error) {
      this.#throwIfFull(error);
      // What is left in the hidden folder is found by the next start's sweep.
    }
  }

  async #resolveAside(file: string): Promise<void> {
    const note = await this.#hidden.note(file);
    if (note === null || note.kind === "group") return this.#resolveUnexplained(file);
    if (!this.#mayReturnTo(note.from)) return this.#recoverLeaf(file);
    if (note.kind === "move" && !this.#mayReturnTo(note.to)) return this.#recoverLeaf(file);
    const held = await this.#hashHidden(file);
    const raw = this.#rawTarget(note.from);
    if (note.kind === "move") {
      if (held !== null && hashAt(await this.#look(note.to)) === held) {
        await this.#hidden.drop(file);
        return;
      }
      await this.#putBack(note.from, raw, file);
      return;
    }
    const standing = await this.#look(note.from);
    if (standing.kind === "absent") await this.#putBack(note.from, raw, file);
    else if (held === note.expected) await this.#hidden.drop(file);
    else await this.#recoverTo(note.from, file);
  }

  /** A file no open intent explains. With its note it goes back, or beside where it was. */
  async #resolveUnexplained(file: string): Promise<void> {
    const note = await this.#hidden.note(file);
    if (note === null || !this.#mayReturnTo(note.from)) return this.#recoverLeaf(file);
    await this.#putBack(note.from, this.#rawTarget(note.from), file);
  }

  // Moving and removing.

  async #moveWithinVault(
    from: VaultPath,
    to: VaultPath,
    expectedSource: ExpectedContent,
    expectedTarget: ExpectedContent,
    id: number,
  ): Promise<IntentResult> {
    await this.#flush(from);
    await this.#flush(to);
    const source = await this.#look(from);
    const target = await this.#look(to);
    if (source.kind === "withheld" || target.kind === "withheld") return IO_FAILURE;
    if (source.kind === "absent") {
      return expectedSource !== "absent" && hashAt(target) === expectedSource
        ? ALREADY_APPLIED
        : refused(null);
    }
    if (!matches(source, expectedSource)) return refused(source.hash);
    // Identical bytes at the target complete the move only when the target was expected to hold
    // them. A move that expects an absent target never removes a source over another file's copy.
    if (hashAt(target) === source.hash && matches(target, expectedTarget)) {
      return this.#removeFile(from, source.hash);
    }
    if (!matches(target, expectedTarget)) return refused(hashAt(target));
    const move = (copy: string | null): Promise<IntentResult> =>
      this.#moveFile(from, to, source, target, id, copy);
    return this.#movesByRename(from, to)
      ? move(null)
      : this.#withCopy(source.bytes, id, (copy) => move(copy));
  }

  /** An open note keeps its file object through a rename, so typing follows the file (A1). */
  #movesByRename(from: VaultPath, to: VaultPath): boolean {
    if (this.#io.openViews(this.index.raw(from)).length > 0) return true;
    const { assumptions, paths } = this.#options;
    return assumptions.renameRefusesExistingTarget && !paths.sameKey(from, to);
  }

  async #moveFile(
    from: VaultPath,
    to: VaultPath,
    source: Extract<Standing, { kind: "file" }>,
    target: Standing,
    id: number,
    copy: string | null,
  ): Promise<IntentResult> {
    if (target.kind === "file") {
      const cleared = await this.#clearTarget(to, target.hash, source.hash, id);
      if (cleared !== null) return cleared;
    }
    const blocked = await this.#blocked(to, from);
    if (blocked !== null) return blocked;
    const raw = this.index.raw(from);
    if (this.#io.getFile(raw) === null) return IO_FAILURE;
    const rawTo = this.#rawTarget(to);
    await this.#ensureParents(rawTo);
    const open = this.#io.openViews(raw).length > 0;
    if (open && !this.#viewsHold(from, source.hash)) return this.#busy();
    if (this.#movesByRename(from, to)) return this.#rename(from, to, raw, rawTo, source.hash);
    return this.#moveAside(from, to, raw, rawTo, source, id, copy);
  }

  /** `Vault.rename`. A save inside the window moves with the file, and its own event follows. */
  async #rename(
    from: VaultPath,
    to: VaultPath,
    raw: string,
    rawTo: string,
    hash: ContentHash,
  ): Promise<IntentResult> {
    this.echoes.writes.end(from);
    this.echoes.expectRename(from, to, hash);
    let threw = false;
    let full: VaultFullError | null = null;
    try {
      await this.#io.rename(raw, rawTo);
    } catch (error) {
      threw = true;
      full = this.#fullOf(error);
    }
    if (!threw) {
      this.#gone(from);
      this.#landed(to, rawTo);
      return APPLIED;
    }
    const target = await this.#look(to);
    if ((await this.#look(from)).kind === "absent" && hashAt(target) === hash) {
      this.#gone(from);
      this.#landed(to, rawTo);
      return APPLIED;
    }
    this.echoes.end(to);
    if (full !== null && target.kind !== "file") throw full;
    return target.kind === "file" ? refused(target.hash) : IO_FAILURE;
  }

  /** A move that can overwrite nothing: aside, checked there, and created at the target. */
  async #moveAside(
    from: VaultPath,
    to: VaultPath,
    raw: string,
    rawTo: string,
    source: Extract<Standing, { kind: "file" }>,
    id: number,
    copy: string | null,
  ): Promise<IntentResult> {
    const aside = await this.#hidden.freeAside(id);
    const note: MovedNote = { kind: "move", from, expected: source.hash, to };
    if (!(await this.#moveOut(from, raw, aside, note))) return IO_FAILURE;
    const moved = await this.#hashHidden(aside);
    if (moved !== source.hash) return this.#returned(from, raw, aside, moved);
    this.echoes.writes.expect(to, source.hash);
    const { placed, full } = await this.#tryPlace(rawTo, source.bytes, source.hash, id, copy);
    const after = placed ? null : await this.#look(to);
    if (after === null || hashAt(after) === source.hash) {
      this.#landed(to, rawTo);
      await this.#dropAside(aside, source.hash, from);
      return APPLIED;
    }
    this.echoes.writes.end(to);
    await this.#putBack(from, raw, aside);
    if (full !== null && (after.kind !== "file" || isCutShort(after.bytes, source.bytes))) {
      throw full;
    }
    return after.kind === "file" ? refused(after.hash) : IO_FAILURE;
  }

  /**
   * Takes away a target the step expects to replace. The moved target goes back if it is not the
   * expected one. Null when the path is free.
   */
  async #clearTarget(
    to: VaultPath,
    expected: ContentHash,
    arriving: ContentHash,
    id: number,
  ): Promise<IntentResult | null> {
    const raw = this.index.raw(to);
    if (this.#io.getFile(raw) === null) return IO_FAILURE;
    if (!this.#viewsHold(to, expected)) return this.#busy();
    const aside = await this.#hidden.freeAside(id);
    const note: MovedNote = { kind: "replace", from: to, expected, newHash: arriving };
    if (!(await this.#moveOut(to, raw, aside, note))) return IO_FAILURE;
    const moved = await this.#hashHidden(aside);
    if (moved !== expected) return this.#returned(to, raw, aside, moved);
    this.#away = false;
    await this.#dropAside(aside, expected, to);
    return null;
  }

  /**
   * To the system trash, or the vault's own (question Q4), so it can be recovered either way. The
   * bin takes no "only if it still holds this", and a save can fall between the look and the bin
   * (plugin-e2e kill seed 70). So the file is moved out first, which a later save cannot follow,
   * and only a moved file that holds the expected content goes to the bin, under its own name.
   * Anything else goes back. A kill on the way leaves the file below `bin`, and the start puts it back.
   */
  async #removeFile(path: VaultPath, hash: ContentHash): Promise<IntentResult> {
    const raw = this.index.raw(path);
    if (this.#io.getFile(raw) === null) return IO_FAILURE;
    if (!this.#viewsHold(path, hash)) return this.#busy();
    await this.#hidden.ensure();
    const binned = await this.#hidden.binPath(raw);
    if (await this.#hidden.exists(binned)) return IO_FAILURE;
    this.echoes.writes.end(path);
    let failure: unknown = null;
    try {
      await this.#io.adapter.rename(raw, binned);
    } catch (error) {
      // What happened is read from the disk.
      failure = error;
    }
    if (!(await this.#hidden.exists(binned))) {
      this.#throwIfFull(failure);
      return IO_FAILURE;
    }
    this.#away = true;
    this.#gone(path);
    const moved = await this.#hashHidden(binned);
    if (moved !== hash) return this.#returned(path, raw, binned, moved);
    try {
      await this.#io.adapter.trash(binned, true);
    } catch (error) {
      await this.#putBack(path, raw, binned);
      throw error;
    }
    this.#away = false;
    await this.#rescueTyping(raw, hash);
    return APPLIED;
  }

  /** Typing that fell between the check and the removal goes back to the path as a new file. */
  async #rescueTyping(raw: string, hash: ContentHash): Promise<void> {
    for (const view of this.#io.openViews(raw)) {
      const bytes = bytesOf(view.getValue());
      if (bytes === null || bytes.length === 0 || sha256ContentHash(bytes) === hash) continue;
      await this.#quietly(() => this.#io.createBinary(raw, bytes));
      return;
    }
  }

  /** The platform sees the file leave the vault, so this is a delete event at the source. */
  async #moveToTemporary(
    step: GroupMoveStep,
    temporary: VaultPath,
    id: number,
  ): Promise<IntentResult> {
    const { fromPath, expectedSource } = step;
    await this.#flush(fromPath);
    const source = await this.#look(fromPath);
    const copy = await this.#hashHidden(temporary);
    if (source.kind === "withheld") return IO_FAILURE;
    if (source.kind === "absent") {
      if (copy === null) return refused(null);
      if (copy === expectedSource) return ALREADY_APPLIED;
      return this.#returned(fromPath, this.#rawTarget(fromPath), temporary, copy);
    }
    if (!matches(source, expectedSource)) return refused(source.hash);
    if (copy !== null) {
      if (copy === source.hash) await this.#hidden.drop(temporary);
      else await this.#recoverTo(fromPath, temporary);
    }
    const raw = this.index.raw(fromPath);
    if (this.#io.getFile(raw) === null) return IO_FAILURE;
    // The way out of the hidden folder is a copy there, so there must be room for one.
    if (!this.#options.assumptions.renameRefusesExistingTarget) {
      await this.#needRoom(source.bytes, id);
    }
    if (!this.#viewsHold(fromPath, source.hash)) return this.#busy();
    const note: MovedNote = { kind: "group", from: fromPath, expected: source.hash };
    if (!(await this.#moveOut(fromPath, raw, temporary, note))) return IO_FAILURE;
    const moved = await this.#hashHidden(temporary);
    if (moved !== source.hash) return this.#returned(fromPath, raw, temporary, moved);
    this.#away = false;
    return APPLIED;
  }

  /** Removes the member's copy outside the vault. Nothing in the vault changes, so no event. */
  async #discardTemporary(step: GroupMoveStep): Promise<IntentResult> {
    if (step.temporaryPath === null) return IO_FAILURE;
    if (!(await this.#hidden.exists(step.temporaryPath))) return ALREADY_APPLIED;
    await this.#hidden.drop(step.temporaryPath);
    return APPLIED;
  }

  /** The platform sees a new file arrive, so this is a create event at the target. */
  async #moveFromTemporary(step: GroupMoveStep, id: number): Promise<IntentResult> {
    const { temporaryPath, expectedSource: expected, toPath } = step;
    if (temporaryPath === null || expected === "absent") return IO_FAILURE;
    await this.#flush(toPath);
    const held = await this.#hashHidden(temporaryPath);
    const target = await this.#look(toPath);
    if (target.kind === "withheld") return IO_FAILURE;
    if (held === null) return hashAt(target) === expected ? ALREADY_APPLIED : refused(null);
    if (held !== expected) return refused(held);
    if (hashAt(target) === expected) {
      await this.#quietly(() => this.#hidden.drop(temporaryPath));
      return ALREADY_APPLIED;
    }
    if (!matches(target, step.expectedTarget)) return refused(hashAt(target));
    if (target.kind === "file") {
      if (!this.#options.assumptions.renameRefusesExistingTarget) {
        const room = await this.#hidden.read(temporaryPath);
        if (room !== null) await this.#needRoom(room, id);
      }
      const cleared = await this.#clearTarget(toPath, target.hash, expected, id);
      if (cleared !== null) return cleared;
    }
    const blocked = await this.#blocked(toPath, null);
    if (blocked !== null) return blocked;
    const bytes = await this.#hidden.read(temporaryPath);
    if (bytes === null) return IO_FAILURE;
    const raw = this.#rawTarget(toPath);
    this.echoes.writes.expect(toPath, expected);
    if (!(await this.#placeHidden(temporaryPath, raw, bytes))) {
      const after = await this.#look(toPath);
      if (hashAt(after) !== expected) {
        this.echoes.writes.end(toPath);
        return after.kind === "file" ? refused(after.hash) : IO_FAILURE;
      }
    }
    this.#landed(toPath, raw);
    await this.#quietly(() => this.#hidden.drop(temporaryPath));
    return APPLIED;
  }
}
