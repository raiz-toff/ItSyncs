/**
 * `VaultIo` over a real folder, for the tests of security finding S1. It joins a path to the vault's
 * folder as Obsidian's desktop adapter does and checks nothing itself, so a path with `..`, a short
 * name or a link goes where the real disk takes it. Like Obsidian, it lists no hidden name.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { IoAdapter, IoEvent, IoFile, IoStat, IoTextView, VaultIo } from "#src/vault/io.js";

export interface DiskVaultOptions {
  /** False leaves `realPath` out, as on a platform that cannot follow links. */
  readonly followsLinks?: boolean;
}

export class DiskVaultIo implements VaultIo {
  readonly root: string;
  readonly trashed: string[] = [];
  readonly adapter: IoAdapter;

  constructor(root: string, options: DiskVaultOptions = {}) {
    this.root = root;
    const adapter: IoAdapter = {
      exists: async (file, sensitive) =>
        sensitive ? this.#spelled(file) : existsSync(this.full(file)),
      stat: async (file) => {
        const stat = this.#stat(file);
        if (stat === null) return null;
        return { ...stat.io, type: stat.folder ? "folder" : "file" };
      },
      list: async (folder) => {
        const files: string[] = [];
        const folders: string[] = [];
        for (const name of readdirSync(this.full(folder))) {
          const inner = folder === "" ? name : `${folder}/${name}`;
          (this.#stat(inner)?.folder === true ? folders : files).push(inner);
        }
        return { files, folders };
      },
      readBinary: async (file) => new Uint8Array(readFileSync(this.full(file))),
      writeBinary: async (file, bytes) => writeFileSync(this.full(file), bytes),
      rename: async (file, toPath) => renameSync(this.full(file), this.full(toPath)),
      remove: async (file) => unlinkSync(this.full(file)),
      mkdir: async (folder) => {
        mkdirSync(this.full(folder), { recursive: true });
      },
      trash: async (file) => {
        this.trashed.push(file);
        unlinkSync(this.full(file));
      },
    };
    if (options.followsLinks !== false) {
      adapter.realPath = async (file) => {
        try {
          return realpathSync.native(this.full(file));
        } catch {
          return null;
        }
      };
    }
    this.adapter = adapter;
  }

  /** `FileSystemAdapter.getFullPath`: the vault's folder and the path, joined. */
  full(file: string): string {
    return path.join(this.root, file);
  }

  #stat(file: string): { readonly io: IoStat; readonly folder: boolean } | null {
    try {
      const stat = statSync(this.full(file));
      const io = { ctime: stat.ctimeMs, mtime: stat.mtimeMs, size: stat.size };
      return { io, folder: stat.isDirectory() };
    } catch {
      return null;
    }
  }

  /** Whether every name of the path is on the disk under exactly these letters. */
  #spelled(file: string): boolean {
    let folder = this.root;
    for (const name of file.split("/")) {
      try {
        if (!readdirSync(folder).includes(name)) return false;
      } catch {
        return false;
      }
      folder = path.join(folder, name);
    }
    return true;
  }

  #walk(folder: string, files: IoFile[], folders: string[]): void {
    for (const name of readdirSync(this.full(folder)).sort()) {
      if (name.startsWith(".")) continue;
      const inner = folder === "" ? name : `${folder}/${name}`;
      const stat = this.#stat(inner);
      if (stat === null) continue;
      if (stat.folder) {
        folders.push(inner);
        this.#walk(inner, files, folders);
      } else files.push({ path: inner, stat: stat.io });
    }
  }

  getFiles(): readonly IoFile[] {
    const files: IoFile[] = [];
    this.#walk("", files, []);
    return files;
  }

  getFile(file: string): IoFile | null {
    if (file.split("/").some((name) => name.startsWith("."))) return null;
    if (!this.#spelled(file)) return null;
    const stat = this.#stat(file);
    return stat === null || stat.folder ? null : { path: file, stat: stat.io };
  }

  getFolders(): readonly string[] {
    const folders: string[] = [];
    this.#walk("", [], folders);
    return folders;
  }

  async readBinary(file: string): Promise<Uint8Array> {
    return new Uint8Array(readFileSync(this.full(file)));
  }

  async processText(file: string, change: (text: string) => string): Promise<void> {
    const text = readFileSync(this.full(file), "utf8");
    const next = change(text);
    if (next !== text) writeFileSync(this.full(file), next);
  }

  async createBinary(file: string, bytes: Uint8Array): Promise<void> {
    writeFileSync(this.full(file), bytes, { flag: "wx" });
  }

  async createFolder(folder: string): Promise<void> {
    mkdirSync(this.full(folder));
  }

  async rename(file: string, toPath: string): Promise<void> {
    if (existsSync(this.full(toPath))) throw new Error("the target exists");
    renameSync(this.full(file), this.full(toPath));
  }

  async trash(file: string): Promise<void> {
    this.trashed.push(file);
    unlinkSync(this.full(file));
  }

  openViews(): readonly IoTextView[] {
    return [];
  }

  subscribe(_listener: (event: IoEvent) => void): () => void {
    return () => {};
  }
}

/** Every file and folder below a folder with what each file holds, links not followed. */
export function treeOf(folder: string): string[] {
  const out: string[] = [];
  const walk = (inner: string): void => {
    for (const name of readdirSync(inner).sort()) {
      const full = path.join(inner, name);
      const shown = path.relative(folder, full).split(path.sep).join("/");
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) out.push(`${shown} -> link`);
      else if (stat.isDirectory()) {
        out.push(`${shown}/`);
        walk(full);
      } else out.push(`${shown} = ${readFileSync(full).toString("hex")}`);
    }
  };
  walk(folder);
  return out;
}
