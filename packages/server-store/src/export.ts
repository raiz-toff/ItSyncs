/**
 * A vault as plain files in a folder, so that a person can always leave with their notes (spec 003,
 * section 5). The source is the journal and the contents at one moment, not the plain files below
 * `vaults/`: it is what the server would give a new device at that moment.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { ContentHash, VaultId, VaultPath } from "@obsidockd/protocol";
import { DataSafetyRefusal } from "./backup.js";
import { breathe, type Measured, NewFile, readMeasured, writeNewFile } from "./checked-copy.js";
import { JOURNAL_FILE } from "./data-folder.js";
import { Connection } from "./database.js";
import { blobName, JOURNAL_AREA, representable } from "./names.js";
import type { SqliteServerStore } from "./store.js";

export const EXPORT_LIST = "export.json";
export const EXPORT_FORMAT = 1;

export interface ExportOptions {
  readonly vault: string;
  /** A folder that is empty or not there yet. */
  readonly to: string;
  /** Also every kept version of every file, deleted files too. */
  readonly history?: boolean;
  readonly nowMs?: () => number;
  readonly onProgress?: (done: number, total: number) => void;
}

export interface ExportedFile {
  /** The path in the vault. */
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  /** Below the export folder, with `/`. */
  readonly writtenAs: string;
  /** True when this computer cannot hold the path, so the file has another name. */
  readonly renamed: boolean;
}

export interface ExportedVersion extends ExportedFile {
  /** Which version of its file: 1 is the first. */
  readonly version: number;
  /** When the server took it in, or null when that is not kept any more. */
  readonly at: string | null;
  /** True for a version of a file that is deleted now. */
  readonly ofDeletedFile: boolean;
}

/** A file or a version whose content the server itself no longer has whole. */
export interface NotExported {
  readonly path: string;
  readonly version: number | null;
  readonly why: "missing" | "corrupt";
}

export interface ExportReport {
  readonly to: string;
  /** The folder to open as a vault. */
  readonly notes: string;
  readonly vault: string;
  readonly createdAt: string;
  readonly head: string;
  readonly files: number;
  readonly bytes: number;
  readonly renamed: number;
  /** Null without `history`. */
  readonly versions: number | null;
  readonly deletedFiles: number | null;
  /** Versions whose content the history no longer keeps. They are not an error. */
  readonly versionsNotKept: number | null;
  readonly notExported: readonly NotExported[];
  readonly tookMs: number;
}

type Row = Record<string, unknown>;

/** A folder name for the things whose own names this computer cannot hold. */
const CHANGED_NAMES = "names-changed";

/** One part of a path, made into a name every system can hold. */
function plainPart(part: string): string {
  const cleaned = [...part]
    .map((sign) => (/[<>:"|?*\\/]/.test(sign) || sign.charCodeAt(0) < 32 ? "_" : sign))
    .join("")
    .replace(/[. ]+$/, "_");
  return cleaned === "" || cleaned === "." || cleaned === ".." ? "_" : cleaned.slice(0, 120);
}

const stampOf = (ms: number): string =>
  new Date(ms)
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replaceAll(":", "-");

const endingOf = (at: string): string => {
  const name = at.slice(at.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : plainPart(name.slice(dot)).slice(0, 16);
};

/** Writes files below one folder and never over one that is there. */
class Target {
  readonly #root: string;
  #changed = 0;

  constructor(root: string) {
    this.#root = root;
  }

  /**
   * Writes a content at `wanted` below `area`. When this computer cannot hold that name, or takes it
   * for a name that is there already, the file goes below `<area>-names-changed` under a name it
   * can hold. Returns where it is, or what is wrong with the content.
   */
  write(
    area: string,
    wanted: string,
    from: string,
    hash: string,
  ): (Measured & { writtenAs: string; renamed: boolean }) | "missing" | "corrupt" {
    if (!existsSync(from)) return "missing";
    const direct = representable(wanted as VaultPath) ? `${area}/${wanted}` : null;
    const placed = direct === null ? null : this.#copy(direct, from);
    if (placed !== null && placed !== "taken") return this.#checked(direct as string, placed, hash);
    const base = plainPart(wanted.slice(wanted.lastIndexOf("/") + 1));
    const other = `${area}-${CHANGED_NAMES}/${String(++this.#changed).padStart(4, "0")} ${base}`;
    const again = this.#copy(other, from);
    if (again === "taken") throw new Error(`${other} is taken in a folder that was empty`);
    const result = this.#checked(other, again, hash);
    return typeof result === "string" ? result : { ...result, renamed: true };
  }

  #checked(
    name: string,
    written: Measured,
    hash: string,
  ): (Measured & { writtenAs: string; renamed: boolean }) | "corrupt" {
    if (`sha256:${written.sha256}` === hash) return { ...written, writtenAs: name, renamed: false };
    // Never leave bytes behind that are not the note's.
    rmSync(this.at(name), { force: true });
    return "corrupt";
  }

  at(name: string): string {
    return path.join(this.#root, ...name.split("/"));
  }

  #copy(name: string, from: string): Measured | "taken" {
    let file: NewFile;
    try {
      file = new NewFile(this.at(name));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTDIR" || code === "EISDIR") return "taken";
      throw error;
    }
    try {
      readMeasured(from, (piece) => file.write(piece));
    } catch (error) {
      file.abandon();
      throw error;
    }
    return file.end();
  }
}

function refuseTarget(target: string): void {
  if (!existsSync(target)) return;
  if (statSync(target).isDirectory() && readdirSync(target).length === 0) return;
  throw new DataSafetyRefusal(
    "target-taken",
    `${target} is there already and is not empty. An export never writes over anything: give an empty folder, or a name that is not taken`,
  );
}

/**
 * Writes the vault's current files, and with `history` every kept version of every file, into a
 * folder. Works while the store is in use: everything is read as it was at one moment.
 */
export async function exportVault(
  store: SqliteServerStore,
  options: ExportOptions,
): Promise<ExportReport> {
  const nowMs = options.nowMs ?? Date.now;
  const started = nowMs();
  const target = path.resolve(options.to);
  const { vault } = options;
  refuseTarget(target);
  const wasThere = existsSync(target);
  const release = store.holdContent();
  const journal = new Connection(path.join(store.directory, JOURNAL_AREA, JOURNAL_FILE), {
    readOnly: true,
    timeout: 5000,
  });
  try {
    // One read snapshot for everything, so the files and their history are of one moment.
    journal.exec("BEGIN");
    const known = journal.prepare("SELECT head FROM vaults WHERE vault = ?").get(vault) as
      | Row
      | undefined;
    if (known === undefined) {
      const names = (journal.prepare("SELECT vault FROM vaults ORDER BY vault").all() as Row[])
        .map((row) => row.vault as string)
        .join(", ");
      throw new DataSafetyRefusal(
        "no-such-vault",
        `this server has no vault named ${vault}. Its vaults: ${names === "" ? "none yet" : names}`,
      );
    }
    const notes = plainPart(vault);
    mkdirSync(path.join(target, notes), { recursive: true });
    const out = new Target(target);
    const contentAt = (hash: string): string =>
      path.join(store.directory, ...blobName(vault as VaultId, hash as ContentHash).split("/"));
    const notExported: NotExported[] = [];
    const files: ExportedFile[] = [];
    let bytes = 0;

    const live = journal
      .prepare(
        `SELECT f.path AS path, r.hash AS hash FROM files f
         JOIN revisions r ON r.vault = f.vault AND r.revision = f.latest
         WHERE f.vault = ? AND f.state = 'live' ORDER BY f.path`,
      )
      .all(vault) as { path: string; hash: string }[];
    for (const [index, file] of live.entries()) {
      if (index % 64 === 0) {
        options.onProgress?.(index, live.length);
        await breathe();
      }
      const written = out.write(notes, file.path, contentAt(file.hash), file.hash);
      if (typeof written === "string") {
        notExported.push({ path: file.path, version: null, why: written });
        continue;
      }
      files.push({ path: file.path, ...written });
      bytes += written.size;
    }

    const versions: ExportedVersion[] = [];
    let deletedFiles = 0;
    let versionsNotKept = 0;
    if (options.history === true) {
      const area = `${notes}-history`;
      const rows = journal
        .prepare(
          `SELECT r.file AS file, r.ordinal AS ordinal, r.hash AS hash, r.path AS path,
             r.state AS state, e.committed_at AS at, f.path AS now, f.state AS file_state,
             b.state AS kept
           FROM revisions r
           JOIN files f ON f.vault = r.vault AND f.file = r.file
           LEFT JOIN entries e ON e.vault = r.vault AND e.seq = r.seq
           LEFT JOIN blobs b ON b.vault = r.vault AND b.hash = r.hash
           WHERE r.vault = ? ORDER BY f.path, r.file, r.ordinal`,
        )
        .iterate(vault) as Iterable<Row>;
      // Two files may have had one path, one after the other. Each gets a folder of its own.
      const folders = new Map<string, string>();
      const taken = new Set<string>();
      let lastHash: string | null = null;
      let lastFile: string | null = null;
      let count = 0;
      for (const row of rows) {
        if (++count % 64 === 0) await breathe();
        const file = row.file as string;
        const deleted = row.file_state !== "live";
        if (file !== lastFile) {
          lastFile = file;
          lastHash = null;
          if (deleted) deletedFiles++;
        }
        // A delete has no content of its own, and a move keeps the content it had.
        if (row.state !== "live" || row.hash === lastHash) continue;
        lastHash = row.hash as string;
        const version = Number(row.ordinal);
        const at = row.at === null ? null : Number(row.at);
        if (row.kept === null) {
          versionsNotKept++;
          continue;
        }
        let folder = folders.get(file);
        if (folder === undefined) {
          const wanted = `${deleted ? "deleted" : "kept"}/${row.now as string}`;
          folder = wanted;
          for (let n = 2; taken.has(folder.toLowerCase()); n++) folder = `${wanted} (${n})`;
          taken.add(folder.toLowerCase());
          folders.set(file, folder);
        }
        const name = [String(version).padStart(4, "0"), ...(at === null ? [] : [stampOf(at)])].join(
          " ",
        );
        const wanted = `${folder}/${name}${endingOf(row.path as string)}`;
        const written = out.write(area, wanted, contentAt(lastHash), lastHash);
        if (typeof written === "string") {
          notExported.push({ path: row.path as string, version, why: written });
          continue;
        }
        versions.push({
          path: row.path as string,
          version,
          at: at === null ? null : new Date(at).toISOString(),
          ofDeletedFile: deleted,
          ...written,
        });
      }
    }
    journal.exec("COMMIT");

    const createdAt = new Date(started).toISOString();
    const head = String(known.head);
    const list = {
      kind: "obsidockd-export",
      format: EXPORT_FORMAT,
      vault,
      createdAt,
      head,
      files,
      ...(options.history === true ? { versions, deletedFiles, versionsNotKept } : {}),
      notExported,
    };
    writeNewFile(
      path.join(target, EXPORT_LIST),
      Buffer.from(`${JSON.stringify(list, null, 1)}\n`, "utf8"),
    );
    const renamed = [...files, ...versions].filter((file) => file.renamed).length;
    return {
      to: target,
      notes: path.join(target, notes),
      vault,
      createdAt,
      head,
      files: files.length,
      bytes,
      renamed,
      versions: options.history === true ? versions.length : null,
      deletedFiles: options.history === true ? deletedFiles : null,
      versionsNotKept: options.history === true ? versionsNotKept : null,
      notExported,
      tookMs: nowMs() - started,
    };
  } catch (error) {
    // Half an export helps nobody. The folder was empty, so all that is in it is this call's.
    journal.close();
    if (!wasThere) rmSync(target, { recursive: true, force: true });
    else
      for (const name of readdirSync(target)) rmSync(path.join(target, name), { recursive: true });
    throw error;
  } finally {
    if (journal.isOpen) journal.close();
    release();
  }
}
