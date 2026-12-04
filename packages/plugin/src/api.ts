/**
 * The parts of Obsidian's API the plugin calls, beside those of `@obsidockd/obsidian-host`. They are
 * plain interfaces, so that everything but `obsidian/main.ts` runs without Obsidian, and the compiler
 * checks them there against the published types (package `obsidian`, version 1.14.4).
 */
export interface FileStatLike {
  readonly ctime: number;
  readonly mtime: number;
  readonly size: number;
}

export interface AbstractFileLike {
  readonly path: string;
}

/** `TFile`. */
export interface FileLike extends AbstractFileLike {
  readonly stat: FileStatLike;
}

/** `TFolder`. */
export interface FolderLike extends AbstractFileLike {
  isRoot(): boolean;
}

export interface AdapterLike {
  exists(path: string, sensitive?: boolean): Promise<boolean>;
  stat(path: string): Promise<(FileStatLike & { readonly type: "file" | "folder" }) | null>;
  list(path: string): Promise<{ files: string[]; folders: string[] }>;
  read(path: string): Promise<string>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  rename(path: string, newPath: string): Promise<void>;
  remove(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  /** False when the system has no bin. */
  trashSystem(path: string): Promise<boolean>;
  trashLocal(path: string): Promise<void>;
}

export type EventRefLike = object;

export interface VaultLike {
  readonly adapter: AdapterLike;
  getName(): string;
  getFiles(): FileLike[];
  getAllLoadedFiles(): AbstractFileLike[];
  getFileByPath(path: string): FileLike | null;
  readBinary(file: FileLike): Promise<ArrayBuffer>;
  createBinary(path: string, data: ArrayBuffer): Promise<unknown>;
  createFolder(path: string): Promise<unknown>;
  rename(file: AbstractFileLike, newPath: string): Promise<void>;
  trash(file: AbstractFileLike, system: boolean): Promise<void>;
  on(name: "create", run: (file: AbstractFileLike) => unknown): EventRefLike;
  on(name: "modify", run: (file: AbstractFileLike) => unknown): EventRefLike;
  on(name: "delete", run: (file: AbstractFileLike) => unknown): EventRefLike;
  on(name: "rename", run: (file: AbstractFileLike, oldPath: string) => unknown): EventRefLike;
  offref(ref: EventRefLike): void;
}

/** `TextFileView`. */
export interface TextViewLike {
  readonly file: FileLike | null;
  save(clear?: boolean): Promise<void>;
  getViewData(): string;
  setViewData(data: string, clear: boolean): void;
}

/** `MarkdownView`. */
export interface MarkdownViewLike extends TextViewLike {
  readonly editor: { getValue(): string; setValue(text: string): void };
  getMode(): "source" | "preview";
}

export interface LeafLike {
  readonly view: object;
}

export interface WorkspaceLike {
  iterateAllLeaves(run: (leaf: LeafLike) => unknown): void;
}

/** What tells one kind of Obsidian's objects from another, with `instanceof`. */
export interface ObsidianClasses {
  readonly TFile: abstract new (...args: never[]) => FileLike;
  readonly TFolder: abstract new (...args: never[]) => FolderLike;
  readonly TextFileView: abstract new (...args: never[]) => TextViewLike;
  readonly MarkdownView: abstract new (...args: never[]) => MarkdownViewLike;
}

/** `App.loadLocalStorage` and `App.saveLocalStorage`: outside the vault, one for each vault. */
export interface LocalStorageLike {
  loadLocalStorage(key: string): unknown;
  saveLocalStorage(key: string, data: unknown): void;
}
