/**
 * The host's `VaultIo` over a real folder, as Obsidian's desktop app gives it: an index of every
 * visible file made once at the start, events for the app's own writes, and the adapter for paths
 * the index does not list. Files and folders whose name starts with a dot are not listed, as in
 * Obsidian. Events reach the listeners in a later turn, as Obsidian's do.
 */
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

const hidden = (rel) => rel.split("/").some((name) => name.startsWith("."));
const parentOf = (rel) => {
  const at = rel.lastIndexOf("/");
  return at < 0 ? "" : rel.slice(0, at);
};

export class NodeVaultIo {
  /** Counters for the report: calls of each kind. */
  calls = new Map();
  #root;
  #files = new Map();
  #folders = new Set();
  #listeners = new Set();
  dead = false;

  constructor(root) {
    this.#root = root;
    mkdirSync(root, { recursive: true });
  }

  /** Obsidian's index of the vault, made once as the app loads. */
  scan() {
    this.#files.clear();
    this.#folders.clear();
    const walk = (rel) => {
      const full = rel === "" ? this.#root : path.join(this.#root, rel);
      for (const entry of readdirSync(full, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) {
          this.#folders.add(child);
          walk(child);
        } else if (entry.isFile()) {
          const s = statSync(path.join(this.#root, child));
          this.#files.set(child, { ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size });
        }
      }
    };
    walk("");
    return { files: this.#files.size, folders: this.#folders.size };
  }

  #count(kind) {
    this.calls.set(kind, (this.calls.get(kind) ?? 0) + 1);
  }

  #full(rel) {
    return path.join(this.#root, ...rel.split("/"));
  }

  #alive() {
    if (this.dead) throw new Error("the app has stopped");
  }

  #raise(event) {
    if (this.dead) return;
    setImmediate(() => {
      if (this.dead) return;
      for (const listener of this.#listeners) listener(event);
    });
  }

  async #restat(rel) {
    const s = await fs.stat(this.#full(rel));
    const stat = { ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size };
    this.#files.set(rel, stat);
    return stat;
  }

  #addFolders(rel) {
    for (let p = parentOf(rel); p !== "" && !this.#folders.has(p); p = parentOf(p)) {
      if (hidden(p)) break;
      this.#folders.add(p);
    }
  }

  /** What the app's watcher does when a path changes outside the Vault API: the index follows. */
  async #seen(rel, kind) {
    if (hidden(rel)) return;
    if (kind === "delete") {
      if (this.#files.delete(rel)) {
        this.#raise({ kind: "delete", path: rel, folder: false, mtime: Date.now() });
      }
      return;
    }
    const known = this.#files.has(rel);
    const stat = await this.#restat(rel);
    this.#addFolders(rel);
    this.#raise({ kind: known ? "modify" : "create", path: rel, folder: false, mtime: stat.mtime });
  }

  /** How many files the index lists now, for the benchmark alone. */
  listedFiles() {
    return this.#files.size;
  }

  // VaultIo.

  getFiles() {
    this.#count("getFiles");
    const out = [];
    for (const [p, stat] of this.#files) out.push({ path: p, stat });
    return out;
  }

  getFile(p) {
    this.#count("getFile");
    const stat = this.#files.get(p);
    return stat === undefined ? null : { path: p, stat };
  }

  /**
   * As the plugin does it in Obsidian (packages/plugin/src/vault-io.ts): every loaded file and folder
   * is looked at, and the folders are kept. So the cost grows with the whole vault, as it does there.
   */
  getFolders() {
    this.#count("getFolders");
    const loaded = [...this.#files.keys(), ...this.#folders];
    return loaded.filter((p) => this.#folders.has(p));
  }

  async readBinary(p) {
    this.#count("readBinary");
    this.#alive();
    if (!this.#files.has(p)) throw new Error("not a file of the vault");
    return new Uint8Array(await fs.readFile(this.#full(p)));
  }

  async processText(p, change) {
    this.#count("processText");
    this.#alive();
    if (!this.#files.has(p)) throw new Error("not a file of the vault");
    const text = await fs.readFile(this.#full(p), "utf8");
    const next = change(text);
    if (next === text) return;
    await fs.writeFile(this.#full(p), next, "utf8");
    const stat = await this.#restat(p);
    this.#raise({ kind: "modify", path: p, folder: false, mtime: stat.mtime });
  }

  async createBinary(p, bytes) {
    this.#count("createBinary");
    this.#alive();
    if (this.#files.has(p) || this.#folders.has(p)) throw new Error("it exists");
    const parent = parentOf(p);
    if (parent !== "" && !existsSync(this.#full(parent))) throw new Error("no such folder");
    await fs.writeFile(this.#full(p), bytes, { flag: "wx" });
    const stat = await this.#restat(p);
    this.#raise({ kind: "create", path: p, folder: false, mtime: stat.mtime });
  }

  async createFolder(p) {
    this.#count("createFolder");
    this.#alive();
    if (this.#folders.has(p)) throw new Error("the folder exists");
    await fs.mkdir(this.#full(p));
    this.#folders.add(p);
  }

  async rename(p, toPath) {
    this.#count("rename");
    this.#alive();
    const stat = this.#files.get(p);
    if (stat === undefined) throw new Error("not a file of the vault");
    if (existsSync(this.#full(toPath)) && p.toLowerCase() !== toPath.toLowerCase()) {
      throw new Error("the target exists");
    }
    await fs.mkdir(path.dirname(this.#full(toPath)), { recursive: true });
    await fs.rename(this.#full(p), this.#full(toPath));
    this.#files.delete(p);
    this.#files.set(toPath, stat);
    this.#addFolders(toPath);
    this.#raise({ kind: "rename", path: p, toPath, folder: false, mtime: stat.mtime });
  }

  async trash(p, _system) {
    this.#count("trash");
    this.#alive();
    if (!this.#files.has(p)) throw new Error("no file at the path");
    await this.adapter.trash(p, false);
  }

  openViews(_p) {
    return [];
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  kill() {
    this.dead = true;
    this.#listeners.clear();
  }

  /** The app after a restart: the folder remains, the index is made again. */
  reopen() {
    this.kill();
    const io = new NodeVaultIo(this.#root);
    io.calls = this.calls;
    io.scan();
    return io;
  }

  get adapter() {
    const io = this;
    return {
      async exists(p, sensitive) {
        io.#count("adapter.exists");
        const full = io.#full(p);
        if (!existsSync(full)) return false;
        if (!sensitive) return true;
        const parent = parentOf(p);
        const names = await fs.readdir(parent === "" ? io.#root : io.#full(parent));
        return names.includes(p.slice(parent === "" ? 0 : parent.length + 1));
      },
      async stat(p) {
        io.#count("adapter.stat");
        try {
          const s = await fs.stat(io.#full(p));
          return {
            ctime: s.ctimeMs,
            mtime: s.mtimeMs,
            size: s.size,
            type: s.isDirectory() ? "folder" : "file",
          };
        } catch {
          return null;
        }
      },
      async list(folder) {
        io.#count("adapter.list");
        const entries = await fs.readdir(folder === "" ? io.#root : io.#full(folder), {
          withFileTypes: true,
        });
        const at = (name) => (folder === "" ? name : `${folder}/${name}`);
        return {
          files: entries.filter((e) => e.isFile()).map((e) => at(e.name)),
          folders: entries.filter((e) => e.isDirectory()).map((e) => at(e.name)),
        };
      },
      async readBinary(p) {
        io.#count("adapter.readBinary");
        io.#alive();
        return new Uint8Array(await fs.readFile(io.#full(p)));
      },
      async writeBinary(p, bytes) {
        io.#count("adapter.writeBinary");
        io.#alive();
        await fs.writeFile(io.#full(p), bytes);
        await io.#seen(p, "write");
      },
      async rename(p, toPath) {
        io.#count("adapter.rename");
        io.#alive();
        await fs.rename(io.#full(p), io.#full(toPath));
        await io.#seen(p, "delete");
        await io.#seen(toPath, "write");
      },
      async remove(p) {
        io.#count("adapter.remove");
        io.#alive();
        await fs.rm(io.#full(p));
        await io.#seen(p, "delete");
      },
      async mkdir(p) {
        io.#count("adapter.mkdir");
        io.#alive();
        await fs.mkdir(io.#full(p), { recursive: true });
        if (!hidden(p)) io.#addFolders(`${p}/x`);
      },
      async trash(p, _system) {
        io.#count("adapter.trash");
        io.#alive();
        // `.trash` of the vault, as Obsidian's local bin.
        const to = `.trash/${p.replaceAll("/", "_")}.${Date.now()}`;
        await fs.mkdir(io.#full(".trash"), { recursive: true });
        await fs.rename(io.#full(p), io.#full(to));
        await io.#seen(p, "delete");
      },
    };
  }
}
