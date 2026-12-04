/**
 * The one interface through which the host touches a vault. It mirrors the parts of Obsidian's
 * `Vault`, `DataAdapter`, `MarkdownView` and `Editor` the plan names, and nothing else, so the whole
 * adapter runs over a fake in tests. The production build wraps the Obsidian API one to one.
 *
 * Paths here are raw: spelled as Obsidian reports them. The host turns them into NFC at its edge.
 * A call that cannot do what it says throws, as Obsidian's do.
 */
export interface IoStat {
  readonly ctime: number;
  readonly mtime: number;
  readonly size: number;
}

/** `TFile`. */
export interface IoFile {
  readonly path: string;
  readonly stat: IoStat;
}

/** The four events of `Vault`. */
export type IoEvent =
  | {
      readonly kind: "create" | "modify" | "delete";
      readonly path: string;
      readonly folder: boolean;
      readonly mtime: number;
    }
  | {
      readonly kind: "rename";
      /** The old path, which Obsidian passes as the second argument. */
      readonly path: string;
      readonly toPath: string;
      readonly folder: boolean;
      readonly mtime: number;
    };

/** A text view of an open note: `TextFileView.save`, and the `Editor` of a `MarkdownView`. */
export interface IoTextView {
  readonly mode: "source" | "reading";
  getValue(): string;
  setValue(text: string): void;
  save(): Promise<void>;
}

/** `DataAdapter`. The host uses it for its hidden folder, and to look past the Vault's index. */
export interface IoAdapter {
  /** With `sensitive`, only the exact spelling counts. */
  exists(path: string, sensitive: boolean): Promise<boolean>;
  stat(path: string): Promise<(IoStat & { readonly type: "file" | "folder" }) | null>;
  /** Full paths, as `DataAdapter.list` answers. Throws when there is no such folder. */
  list(folder: string): Promise<{ readonly files: string[]; readonly folders: string[] }>;
  readBinary(path: string): Promise<Uint8Array>;
  writeBinary(path: string, bytes: Uint8Array): Promise<void>;
  rename(path: string, toPath: string): Promise<void>;
  remove(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  /**
   * `DataAdapter.trashSystem`, or `trashLocal` where there is no system bin or `system` is false. It
   * takes a file at any path, the hidden folder's too.
   */
  trash(path: string, system: boolean): Promise<void>;
  /**
   * Where the path really is once every link and every short name on the way is followed, as a full
   * path of the platform (`fs.realpath` of `FileSystemAdapter.getFullPath`), or null when nothing is
   * there. The empty path is the vault's own folder. Absent where the platform cannot say, such as
   * a phone: then no link is noticed. With it, the adapter writes nothing through a link that leads
   * out of the vault (security review, finding S1).
   */
  realPath?(path: string): Promise<string | null>;
}

export interface VaultIo {
  /** `Vault.getFiles`: every file the app lists, with its stat. */
  getFiles(): readonly IoFile[];
  /** `Vault.getFileByPath`: case-sensitive, exact spelling. */
  getFile(path: string): IoFile | null;
  /** Every folder the app lists, through `Vault.getAllLoadedFiles`. */
  getFolders(): readonly string[];
  /** `Vault.readBinary`, read from the disk. */
  readBinary(path: string): Promise<Uint8Array>;
  /** `Vault.process`: read, change synchronously and save, as one step inside Obsidian. */
  processText(path: string, change: (text: string) => string): Promise<void>;
  /** `Vault.createBinary`: throws when the path exists. */
  createBinary(path: string, bytes: Uint8Array): Promise<void>;
  createFolder(path: string): Promise<void>;
  /** `Vault.rename`. */
  rename(path: string, toPath: string): Promise<void>;
  /** `Vault.trash`. */
  trash(path: string, system: boolean): Promise<void>;
  /** Every open text view of the file, through `workspace.iterateAllLeaves`. */
  openViews(path: string): readonly IoTextView[];
  /** Subscribes to the four events. The result unsubscribes. */
  subscribe(listener: (event: IoEvent) => void): () => void;
  readonly adapter: IoAdapter;
}
