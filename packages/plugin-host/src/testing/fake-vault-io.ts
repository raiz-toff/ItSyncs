/**
 * A fake of the parts of Obsidian `VaultIo` mirrors: a disk, the app's listing of it, open notes,
 * the event stream, the user, and programs outside Obsidian.
 *
 * Every behaviour the plan calls unknown is an option, so the adapter is tested under each answer.
 * An option's default is a guess, never a fact: no experiment has been run.
 */
import { utf8Encode } from "@obsidockd/protocol";
import type { IoAdapter, IoEvent, IoFile, IoStat, IoTextView, VaultIo } from "../vault/io.js";
import { below, foldersOf, isHidden, parentOf } from "../vault/path-index.js";
import { textOf } from "../vault/text.js";
import type { FakeClock } from "./fake-clock.js";

export type EventOrigin = "host" | "user" | "outside";

export interface FakeVaultBehaviour {
  /** X6-A: the disk takes two spellings that differ in case for one file. */
  readonly foldsCase: boolean;
  /** X6-D: the disk stores and reports names in decomposed form. */
  readonly decomposes: boolean;
  /** X2-C. */
  readonly renameOntoExisting: "refuses" | "replaces";
  /** X2-A, X2-E. */
  readonly folderRename: "folder" | "folder-then-files" | "files-then-folder" | "files";
  readonly folderDelete: "folder" | "files" | "files-then-folder" | "folder-then-files";
  /** The delay of an event in milliseconds, or null to raise it before the call returns. */
  readonly eventDelayMs: (event: IoEvent, origin: EventOrigin) => number | null;
  /** How often an event is delivered: 0 is lost, 2 is duplicated. */
  readonly eventCopies: (event: IoEvent, origin: EventOrigin) => number;
  readonly readDelayMs: (path: string) => number;
  /** X1-A: what `process` does to an open editor with unsaved typing. */
  readonly processOnDirtyEditor: "editor-wins" | "typing-lost";
  /** X1-D: a `process` that changes nothing still raises an event. */
  readonly unchangedProcessRaises: boolean;
  /** X2-D, X1: an editor stays open, with its text, when its file leaves the vault. */
  readonly editorOutlivesFile: boolean;
  readonly autosaveMs: number;
  /** What a write that does not fit leaves: what fits of it, with the old content gone, or nothing. */
  readonly fullLeaves: "what-fits" | "nothing";
}

export const DEFAULT_BEHAVIOUR: FakeVaultBehaviour = {
  foldsCase: false,
  decomposes: false,
  renameOntoExisting: "refuses",
  folderRename: "folder",
  folderDelete: "folder",
  eventDelayMs: () => 0,
  eventCopies: () => 1,
  readDelayMs: () => 0,
  processOnDirtyEditor: "editor-wins",
  unchangedProcessRaises: false,
  editorOutlivesFile: false,
  autosaveMs: 2_000,
  fullLeaves: "what-fits",
};

interface DiskFile {
  raw: string;
  bytes: Uint8Array;
  ctime: number;
  mtime: number;
}

interface Disk {
  readonly files: Map<string, DiskFile>;
  readonly folders: Map<string, string>;
  readonly trash: { readonly path: string; readonly bytes: Uint8Array }[];
  /** Bytes left for the app. A user's and a program's own saves in a test always fit. */
  free: number;
}

/** Every call that changes something, as the adapter makes it. */
export interface FakeCall {
  readonly op: string;
  readonly path: string;
  readonly toPath: string | null;
}

/** An open note. */
export class FakeEditor implements IoTextView {
  readonly #vault: FakeVaultIo;
  path: string;
  mode: "source" | "reading" = "source";
  text: string;
  dirty = false;
  autosave: unknown = null;

  constructor(vault: FakeVaultIo, path: string, text: string) {
    this.#vault = vault;
    this.path = path;
    this.text = text;
  }

  getValue(): string {
    return this.text;
  }

  setValue(text: string): void {
    this.text = text;
    this.#changed();
  }

  /** A key press: the text is in memory until the app saves it. */
  type(text: string): void {
    this.text += text;
    this.#changed();
  }

  async save(): Promise<void> {
    await this.#vault.saveEditor(this);
  }

  close(): void {
    this.#vault.closeEditor(this);
  }

  #changed(): void {
    this.dirty = true;
    this.#vault.scheduleAutosave(this);
  }
}

const NEVER = new Promise<never>(() => {});

export class FakeVaultIo implements VaultIo {
  readonly clock: FakeClock;
  readonly behaviour: FakeVaultBehaviour;
  readonly #disk: Disk;
  /** What the app lists, by raw path. It follows the host and the user at once, others by event. */
  readonly #listed = new Set<string>();
  readonly #listeners = new Set<(event: IoEvent) => void>();
  readonly #editors = new Set<FakeEditor>();
  /** Paths whose reads throw. */
  readonly unreadable = new Set<string>();
  /** Told of each change the host makes, before it happens, so a test can act in between. */
  beforeCall: (call: FakeCall) => void | Promise<void> = () => {};
  /** Told when a read has its bytes, just before the host gets them. */
  afterRead: (path: string) => void = () => {};
  readonly calls: FakeCall[] = [];
  reads = 0;
  /** Told of each write of bytes by the app just before it happens, with their number. */
  beforeWrite: (path: string, bytes: number) => void = () => {};
  #held: { event: IoEvent; origin: EventOrigin }[] | null = null;
  #crashIn: number | null = null;
  #tear: number | null = null;
  #dead = false;
  #died: () => void = () => {};
  /** Resolves when a scripted crash lands. */
  readonly died: Promise<void> = new Promise((resolve) => {
    this.#died = resolve;
  });

  constructor(
    clock: FakeClock,
    behaviour: Partial<FakeVaultBehaviour> = {},
    disk: Disk = {
      files: new Map(),
      folders: new Map(),
      trash: [],
      free: Number.POSITIVE_INFINITY,
    },
  ) {
    this.clock = clock;
    this.behaviour = { ...DEFAULT_BEHAVIOUR, ...behaviour };
    this.#disk = disk;
    for (const file of disk.files.values()) if (!isHidden(file.raw)) this.#listed.add(file.raw);
  }

  // VaultIo.

  getFiles(): readonly IoFile[] {
    const out: IoFile[] = [];
    for (const raw of this.#listed) out.push({ path: raw, stat: this.#listedStat(raw) });
    return out;
  }

  getFile(path: string): IoFile | null {
    return this.#listed.has(path) ? { path, stat: this.#listedStat(path) } : null;
  }

  getFolders(): readonly string[] {
    return [...this.#disk.folders.values()].filter((raw) => !isHidden(raw));
  }

  async readBinary(path: string): Promise<Uint8Array> {
    return this.#read(path);
  }

  async processText(path: string, change: (text: string) => string): Promise<void> {
    await this.#enter("process", path, null);
    const file = this.#fileAt(path);
    const text = file === undefined ? null : textOf(file.bytes);
    if (file === undefined || text === null) throw new Error("no text file at the path");
    const next = change(text);
    if (next !== text) {
      const bytes = utf8Encode(next);
      if (this.#tears()) file.bytes = bytes.slice(0, this.#tear ?? 0);
      else {
        const full = this.#fill(file.raw, bytes);
        if (full === null) this.#editorsFollow(path, next);
        if (full === null || this.behaviour.fullLeaves === "what-fits") {
          this.#raise({ kind: "modify", path, folder: false, mtime: file.mtime }, "host");
        }
        if (full !== null) throw full;
      }
    } else if (this.behaviour.unchangedProcessRaises) {
      this.#raise({ kind: "modify", path, folder: false, mtime: file.mtime }, "host");
    }
    await this.#leave();
  }

  async createBinary(path: string, bytes: Uint8Array): Promise<void> {
    await this.#enter("create", path, null);
    if (this.#fileAt(path) !== undefined || this.#isFolder(path)) throw new Error("it exists");
    this.#needParent(path);
    const raw = this.#rawFor(path);
    if (this.#tears()) {
      this.#put(raw, bytes.slice(0, this.#tear ?? 0));
    } else {
      const full = this.#fill(raw, bytes);
      if (!isHidden(raw) && this.#fileAt(raw) !== undefined) {
        this.#listed.add(raw);
        this.#raise({ kind: "create", path: raw, folder: false, mtime: this.#mtime(raw) }, "host");
      }
      if (full !== null) throw full;
    }
    await this.#leave();
  }

  async createFolder(path: string): Promise<void> {
    await this.#enter("folder", path, null);
    if (this.#isFolder(path)) throw new Error("the folder exists");
    this.#needParent(path);
    this.#makeFolders(`${path}/x`);
    await this.#leave();
  }

  async rename(path: string, toPath: string): Promise<void> {
    await this.#enter("rename", path, toPath);
    if (!this.#listed.has(path)) throw new Error("not a file of the vault");
    this.#renameFile(path, toPath, "host");
    await this.#leave();
  }

  async trash(path: string, _system: boolean): Promise<void> {
    await this.#enter("trash", path, null);
    const file = this.#fileAt(path);
    if (file === undefined) throw new Error("no file at the path");
    this.#disk.trash.push({ path: file.raw, bytes: file.bytes });
    this.#drop(file.raw);
    this.#raise(
      { kind: "delete", path: file.raw, folder: false, mtime: this.clock.wallMs() },
      "host",
    );
    await this.#leave();
  }

  openViews(path: string): readonly FakeEditor[] {
    return [...this.#editors].filter((editor) => editor.path === path);
  }

  subscribe(listener: (event: IoEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  readonly adapter: IoAdapter = {
    exists: async (path, sensitive) => {
      if (this.#dead) return NEVER;
      const file = this.#fileAt(path);
      const raw = file?.raw ?? this.#disk.folders.get(this.#key(path));
      if (raw === undefined) return false;
      if (!sensitive || raw === path) return true;
      return this.behaviour.decomposes && raw.normalize("NFC") === path.normalize("NFC");
    },
    stat: async (path) => {
      if (this.#dead) return NEVER;
      const file = this.#fileAt(path);
      if (file !== undefined) {
        const { ctime, mtime, bytes } = file;
        return { type: "file", ctime, mtime, size: bytes.length };
      }
      return this.#isFolder(path) ? { type: "folder", ctime: 0, mtime: 0, size: 0 } : null;
    },
    list: async (folder) => {
      if (this.#dead) return NEVER;
      if (!this.#isFolder(folder)) throw new Error("no such folder");
      const inside = (raw: string): boolean => parentOf(raw) === folder;
      return {
        files: [...this.#disk.files.values()].map((file) => file.raw).filter(inside),
        folders: [...this.#disk.folders.values()].filter(inside),
      };
    },
    readBinary: async (path) => this.#read(path),
    writeBinary: async (path, bytes) => {
      await this.#enter("write", path, null);
      this.#needParent(path);
      if (this.#tears()) {
        this.#put(this.#rawFor(path), bytes.slice(0, this.#tear ?? 0));
      } else {
        const full = this.#fill(this.#rawFor(path), bytes);
        if (full !== null) throw full;
      }
      await this.#leave();
    },
    rename: async (path, toPath) => {
      await this.#enter("adapter-rename", path, toPath);
      this.#renameFile(path, toPath, "host");
      await this.#leave();
    },
    remove: async (path) => {
      await this.#enter("remove", path, null);
      const file = this.#fileAt(path);
      if (file === undefined) throw new Error("no file at the path");
      this.#drop(file.raw);
      if (!isHidden(file.raw)) {
        const mtime = this.clock.wallMs();
        this.#raise({ kind: "delete", path: file.raw, folder: false, mtime }, "host");
      }
      await this.#leave();
    },
    mkdir: async (path) => {
      await this.#enter("mkdir", path, null);
      this.#makeFolders(`${path}/x`);
      await this.#leave();
    },
    trash: async (path, _system) => {
      await this.#enter("adapter-trash", path, null);
      const file = this.#fileAt(path);
      if (file === undefined) throw new Error("no file at the path");
      this.#disk.trash.push({ path: file.raw, bytes: file.bytes });
      this.#drop(file.raw);
      if (!isHidden(file.raw)) {
        const mtime = this.clock.wallMs();
        this.#raise({ kind: "delete", path: file.raw, folder: false, mtime }, "host");
      }
      await this.#leave();
    },
  };

  // The user inside Obsidian.

  /** A file in place with no event, to set up a test. */
  seed(path: string, content: string | Uint8Array): void {
    this.#makeFolders(path);
    const raw = this.#rawFor(path);
    this.#put(raw, bytesFor(content));
    if (!isHidden(raw)) this.#listed.add(raw);
  }

  userSave(path: string, content: string | Uint8Array): void {
    this.#makeFolders(path);
    const existed = this.#fileAt(path);
    const raw = existed?.raw ?? this.#rawFor(path);
    this.#put(raw, bytesFor(content));
    this.#listed.add(raw);
    const kind = existed === undefined ? "create" : "modify";
    this.#raise({ kind, path: raw, folder: false, mtime: this.#mtime(raw) }, "user");
  }

  userDelete(path: string): void {
    const file = this.#mustHave(path);
    this.#drop(file.raw);
    const mtime = this.clock.wallMs();
    this.#raise({ kind: "delete", path: file.raw, folder: false, mtime }, "user");
  }

  userRename(path: string, toPath: string): void {
    this.#makeFolders(toPath);
    this.#renameFile(this.#mustHave(path).raw, toPath, "user");
  }

  userRenameFolder(path: string, toPath: string): void {
    const moves = this.#below(path).map((raw) => [raw, `${toPath}${raw.slice(path.length)}`]);
    for (const [, to] of moves) {
      if (this.#fileAt(to as string) !== undefined) throw new Error("the target is taken");
    }
    const files = moves.map(([raw, to]) => {
      const file = this.#disk.files.get(this.#key(raw as string)) as DiskFile;
      this.#disk.files.delete(this.#key(file.raw));
      this.#listed.delete(file.raw);
      return { file, to: to as string };
    });
    for (const [key, raw] of [...this.#disk.folders]) {
      if (raw === path || below(path, raw)) this.#disk.folders.delete(key);
    }
    this.#makeFolders(`${toPath}/x`);
    const events: IoEvent[] = [];
    for (const { file, to } of files) {
      const from = file.raw;
      this.#makeFolders(to);
      file.raw = this.#rawFor(to);
      this.#disk.files.set(this.#key(file.raw), file);
      this.#listed.add(file.raw);
      for (const editor of this.openViews(from)) editor.path = file.raw;
      events.push({
        kind: "rename",
        path: from,
        toPath: file.raw,
        folder: false,
        mtime: file.mtime,
      });
    }
    const folder: IoEvent = { kind: "rename", path, toPath, folder: true, mtime: 0 };
    const order = this.behaviour.folderRename;
    if (order === "folder" || order === "folder-then-files") this.#raise(folder, "user");
    if (order !== "folder") for (const event of events) this.#raise(event, "user");
    if (order === "files-then-folder") this.#raise(folder, "user");
  }

  userDeleteFolder(path: string): void {
    const files = this.#below(path);
    for (const raw of files) this.#drop(raw);
    for (const [key, raw] of [...this.#disk.folders]) {
      if (raw === path || below(path, raw)) this.#disk.folders.delete(key);
    }
    const mtime = this.clock.wallMs();
    const folder: IoEvent = { kind: "delete", path, folder: true, mtime };
    const order = this.behaviour.folderDelete;
    if (order === "folder" || order === "folder-then-files") this.#raise(folder, "user");
    if (order !== "folder") {
      for (const raw of files) {
        this.#raise({ kind: "delete", path: raw, folder: false, mtime }, "user");
      }
    }
    if (order === "files-then-folder") this.#raise(folder, "user");
  }

  openNote(path: string): FakeEditor {
    const file = this.#mustHave(path);
    const editor = new FakeEditor(this, file.raw, textOf(file.bytes) ?? "");
    this.#editors.add(editor);
    return editor;
  }

  closeEditor(editor: FakeEditor): void {
    this.#editors.delete(editor);
    if (editor.autosave !== null) this.clock.clearTimer(editor.autosave);
  }

  scheduleAutosave(editor: FakeEditor): void {
    if (editor.autosave !== null) this.clock.clearTimer(editor.autosave);
    editor.autosave = this.clock.setTimer(() => {
      editor.autosave = null;
      if (!this.#dead) this.#write(editor);
    }, this.behaviour.autosaveMs);
  }

  async saveEditor(editor: FakeEditor): Promise<void> {
    if (this.#dead) return NEVER;
    if (editor.autosave !== null) this.clock.clearTimer(editor.autosave);
    editor.autosave = null;
    const full = this.#write(editor);
    if (full !== null) throw full;
  }

  // Programs outside Obsidian, and the platform.

  outsideWrite(path: string, content: string | Uint8Array): void {
    this.#makeFolders(path);
    const existed = this.#fileAt(path);
    const raw = existed?.raw ?? this.#rawFor(path);
    this.#put(raw, bytesFor(content));
    const kind = existed === undefined ? "create" : "modify";
    this.#raise({ kind, path: raw, folder: false, mtime: this.#mtime(raw) }, "outside");
  }

  outsideDelete(path: string): void {
    const file = this.#mustHave(path);
    this.#disk.files.delete(this.#key(file.raw));
    const mtime = this.clock.wallMs();
    this.#raise({ kind: "delete", path: file.raw, folder: false, mtime }, "outside");
  }

  /** The platform reports, late, that a file left while the app did not run (X8-A). */
  reportDelete(path: string): void {
    const mtime = this.clock.wallMs();
    this.#raise({ kind: "delete", path, folder: false, mtime }, "outside");
  }

  /** A program that holds the file open: it writes to the same file wherever it is moved. */
  outsideHandle(path: string): { append(text: string): void } {
    const file = this.#mustHave(path);
    return {
      append: (text) => {
        const more = utf8Encode(text);
        const bytes = new Uint8Array(file.bytes.length + more.length);
        bytes.set(file.bytes);
        bytes.set(more, file.bytes.length);
        file.bytes = bytes;
      },
    };
  }

  /** The file disappears with no event, as with cloud eviction or unmounted storage. */
  evict(path: string): void {
    this.#drop(this.#mustHave(path).raw);
  }

  // Scripting.

  /** The bytes the disk has left for the app. */
  get free(): number {
    return this.#disk.free;
  }

  set free(bytes: number) {
    this.#disk.free = bytes;
  }

  /** Holds every event of the host's own changes, while other events keep flowing. */
  holdEchoes(): void {
    this.#held ??= [];
  }

  releaseEchoes(): void {
    const held = this.#held ?? [];
    this.#held = null;
    for (const { event, origin } of held) this.#queue(event, origin);
  }

  loseEchoes(path: string): void {
    if (this.#held === null) return;
    this.#held = this.#held.filter(
      ({ event }) => event.path !== path && !(event.kind === "rename" && event.toPath === path),
    );
  }

  /** The app dies at this point of the coming changes: two points for each, before and after. */
  crashAt(point: number, tearAt: number | null = null): void {
    this.#crashIn = point;
    this.#tear = tearAt;
  }

  noCrash(): void {
    this.#crashIn = null;
    this.#tear = null;
  }

  get dead(): boolean {
    return this.#dead;
  }

  kill(): void {
    this.#dead = true;
    this.#listeners.clear();
    for (const editor of [...this.#editors]) this.closeEditor(editor);
    this.#died();
  }

  /** The app after a restart: the disk remains, everything in memory is gone. */
  reopen(behaviour: Partial<FakeVaultBehaviour> = {}): FakeVaultIo {
    if (!this.#dead) this.kill();
    return new FakeVaultIo(this.clock, { ...this.behaviour, ...behaviour }, this.#disk);
  }

  // Looking, for assertions.

  text(path: string): string | null {
    const bytes = this.bytes(path);
    return bytes === null ? null : textOf(bytes);
  }

  bytes(path: string): Uint8Array | null {
    const file = this.#fileAt(path);
    return file === undefined || file.raw.normalize("NFC") !== path.normalize("NFC")
      ? null
      : file.bytes;
  }

  /** Every visible file of the disk, sorted, as `shown` shows it. */
  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    const raws = [...this.#disk.files.values()].filter((file) => !isHidden(file.raw));
    for (const file of raws.sort((a, b) => (a.raw < b.raw ? -1 : 1))) {
      out[file.raw.normalize("NFC")] = shown(file.bytes);
    }
    return out;
  }

  hiddenFiles(): { readonly path: string; readonly bytes: Uint8Array }[] {
    return [...this.#disk.files.values()]
      .filter((file) => isHidden(file.raw))
      .map((file) => ({ path: file.raw, bytes: file.bytes }));
  }

  get trashed(): readonly { readonly path: string; readonly bytes: Uint8Array }[] {
    return this.#disk.trash;
  }

  // Inside.

  #key(path: string): string {
    const composed = this.behaviour.decomposes ? path.normalize("NFC") : path;
    return this.behaviour.foldsCase ? composed.toLowerCase() : composed;
  }

  #fileAt(path: string): DiskFile | undefined {
    return this.#disk.files.get(this.#key(path));
  }

  #mustHave(path: string): DiskFile {
    const file = this.#fileAt(path);
    if (file === undefined) throw new Error(`no file at ${path}`);
    return file;
  }

  #isFolder(path: string): boolean {
    return this.#disk.folders.has(this.#key(path));
  }

  #mtime(raw: string): number {
    return this.#fileAt(raw)?.mtime ?? 0;
  }

  #listedStat(raw: string): IoStat {
    const file = this.#fileAt(raw);
    if (file === undefined) return { ctime: 0, mtime: 0, size: 0 };
    return { ctime: file.ctime, mtime: file.mtime, size: file.bytes.length };
  }

  /** How the disk spells a new path: below its folder as that one is spelled. */
  #rawFor(path: string): string {
    const parent = parentOf(path);
    const spelled = parent === "" ? "" : (this.#disk.folders.get(this.#key(parent)) ?? parent);
    const name = parent === "" ? path : path.slice(parent.length + 1);
    const raw = spelled === "" ? name : `${spelled}/${name}`;
    return this.behaviour.decomposes ? raw.normalize("NFD") : raw;
  }

  #needParent(path: string): void {
    const parent = parentOf(path);
    if (parent !== "" && !this.#isFolder(parent)) throw new Error("no such folder");
  }

  #makeFolders(path: string): void {
    for (const folder of foldersOf(path)) {
      const key = this.#key(folder);
      if (!this.#disk.folders.has(key)) this.#disk.folders.set(key, this.#rawFor(folder));
    }
  }

  #below(path: string): string[] {
    const files = [...this.#disk.files.values()].map((file) => file.raw);
    return files.filter((raw) => below(path, raw)).sort();
  }

  #put(raw: string, bytes: Uint8Array): void {
    const now = this.clock.wallMs();
    const known = this.#fileAt(raw);
    if (known !== undefined) {
      known.bytes = Uint8Array.from(bytes);
      known.mtime = now;
      return;
    }
    const file = { raw, bytes: Uint8Array.from(bytes), ctime: now, mtime: now };
    this.#disk.files.set(this.#key(raw), file);
  }

  /** A write by the app. Answers the error of a disk that has no room for it. */
  #fill(raw: string, bytes: Uint8Array): Error | null {
    this.beforeWrite(raw, bytes.length);
    const disk = this.#disk;
    const room = disk.free + (this.#fileAt(raw)?.bytes.length ?? 0);
    if (bytes.length <= room) {
      disk.free = room - bytes.length;
      this.#put(raw, bytes);
      return null;
    }
    if (this.behaviour.fullLeaves === "what-fits") {
      this.#put(raw, bytes.slice(0, room));
      disk.free = 0;
    }
    return Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  }

  #drop(raw: string): void {
    this.#disk.free += this.#disk.files.get(this.#key(raw))?.bytes.length ?? 0;
    this.#disk.files.delete(this.#key(raw));
    this.#listed.delete(raw);
    if (this.behaviour.editorOutlivesFile) return;
    for (const editor of this.openViews(raw)) this.closeEditor(editor);
  }

  #renameFile(path: string, toPath: string, origin: EventOrigin): void {
    const file = this.#fileAt(path);
    if (file === undefined) throw new Error("no file at the path");
    const target = this.#fileAt(toPath);
    if (target !== undefined && target !== file) {
      if (this.behaviour.renameOntoExisting === "refuses") throw new Error("the target exists");
      this.#disk.files.delete(this.#key(target.raw));
      this.#listed.delete(target.raw);
    }
    if (this.#isFolder(toPath)) throw new Error("the target is a folder");
    this.#needParent(toPath);
    const from = file.raw;
    this.#disk.files.delete(this.#key(from));
    this.#listed.delete(from);
    file.raw = this.#rawFor(toPath);
    this.#disk.files.set(this.#key(file.raw), file);
    const { mtime } = file;
    const hides = isHidden(file.raw);
    if (!hides) this.#listed.add(file.raw);
    if (isHidden(from)) {
      if (!hides) {
        this.#raise({ kind: "create", path: file.raw, folder: false, mtime }, origin);
      }
    } else if (hides) {
      if (!this.behaviour.editorOutlivesFile) {
        for (const editor of this.openViews(from)) this.closeEditor(editor);
      }
      this.#raise({ kind: "delete", path: from, folder: false, mtime }, origin);
    } else {
      for (const editor of this.openViews(from)) editor.path = file.raw;
      this.#raise({ kind: "rename", path: from, toPath: file.raw, folder: false, mtime }, origin);
    }
  }

  #write(editor: FakeEditor): Error | null {
    if (!editor.dirty) return null;
    const existed = this.#fileAt(editor.path) !== undefined;
    this.#makeFolders(editor.path);
    const full = this.#fill(editor.path, utf8Encode(editor.text));
    editor.dirty = full !== null;
    if (this.#fileAt(editor.path) === undefined) return full;
    if (full !== null && this.behaviour.fullLeaves === "nothing") return full;
    this.#listed.add(editor.path);
    for (const other of this.openViews(editor.path)) {
      if (full === null && other !== editor && !other.dirty) other.text = editor.text;
    }
    const kind = existed ? "modify" : "create";
    const mtime = this.#mtime(editor.path);
    this.#raise({ kind, path: editor.path, folder: false, mtime }, "user");
    return full;
  }

  #editorsFollow(path: string, text: string): void {
    for (const editor of this.openViews(path)) {
      if (editor.dirty && this.behaviour.processOnDirtyEditor === "editor-wins") continue;
      editor.text = text;
      editor.dirty = false;
    }
  }

  async #read(path: string): Promise<Uint8Array> {
    if (this.#dead) return NEVER;
    this.reads++;
    const delay = this.behaviour.readDelayMs(path);
    if (delay > 0) await this.clock.sleep(delay);
    if (this.#dead) return NEVER;
    const file = this.#fileAt(path);
    if (file === undefined) throw new Error("no file at the path");
    if (this.unreadable.has(file.raw)) throw new Error("the file cannot be read");
    const bytes = Uint8Array.from(file.bytes);
    this.afterRead(path);
    return bytes;
  }

  async #enter(op: string, path: string, toPath: string | null): Promise<void> {
    if (this.#dead) return NEVER;
    const call = { op, path, toPath };
    this.calls.push(call);
    await this.beforeCall(call);
    if (this.#dead) return NEVER;
    if (this.#crashes()) return NEVER;
  }

  async #leave(): Promise<void> {
    if (this.#dead || this.#crashes()) return NEVER;
  }

  #crashes(): boolean {
    if (this.#crashIn === null) return false;
    if (this.#crashIn === 0) {
      this.kill();
      return true;
    }
    this.#crashIn--;
    return false;
  }

  /** The write under way is cut: the next point is where the app dies. */
  #tears(): boolean {
    if (this.#tear === null || this.#crashIn !== 0) return false;
    return true;
  }

  // Events.

  #raise(event: IoEvent, origin: EventOrigin): void {
    if (origin === "host" && this.#held !== null) {
      this.#held.push({ event, origin });
      return;
    }
    this.#queue(event, origin);
  }

  #queue(event: IoEvent, origin: EventOrigin): void {
    for (let copy = 0; copy < this.behaviour.eventCopies(event, origin); copy++) {
      const delay = this.behaviour.eventDelayMs(event, origin);
      if (delay === null) this.#deliver(event, origin);
      else this.clock.setTimer(() => this.#deliver(event, origin), delay);
    }
  }

  #deliver(event: IoEvent, origin: EventOrigin): void {
    if (this.#dead) return;
    if (origin === "outside") {
      if (event.kind === "delete") this.#listed.delete(event.path);
      else if (this.#fileAt(event.path) !== undefined) this.#listed.add(event.path);
      if (event.kind === "modify") {
        for (const editor of this.openViews(event.path)) {
          if (!editor.dirty) editor.text = this.text(event.path) ?? editor.text;
        }
      }
    }
    for (const listener of [...this.#listeners]) listener(event);
  }
}

/** A file's content in a test's output: its text, or its bytes when it has none. */
export function shown(bytes: Uint8Array): string {
  return textOf(bytes) ?? `bytes ${bytes.join(" ")}`;
}

function bytesFor(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? utf8Encode(content) : content;
}
