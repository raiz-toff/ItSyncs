/** The disk check (FR-132, rule 20, constitution "Checking the disk"). It only reads. */
import type {
  CanonicalKey,
  ContentHash,
  FileId,
  PathPolicy,
  RevisionId,
  VaultId,
  VaultPath,
} from "@obsidockd/protocol";
import type { DiskFinding, PendingPlainChange, Revision } from "@obsidockd/server-core";
import type { Read } from "./database.js";
import { fileErrorCode } from "./errors.js";
import { foldedName, plainName } from "./names.js";
import type { PlainTree, TreeEntry } from "./plain-tree.js";
import type { Digest, StoreIo } from "./storage.js";
import { pathsOf, pendingOf, textOrder, toRevision } from "./tables.js";

export type ScanPaths = Pick<PathPolicy, "check" | "canonicalKey" | "inSyncedSet">;

export interface ScanParts {
  readonly io: StoreIo;
  readonly tree: PlainTree;
  readonly read: Read;
  readonly paths: ScanPaths;
  /** Whether a step left the change's file at its temporary name. */
  readonly hasMoved: (change: PendingPlainChange) => boolean;
}

type DiskFile = Digest | "absent" | "unreadable";

/** One run of the disk check of one vault. */
export class DiskScan {
  readonly #parts: ScanParts;
  readonly #vault: VaultId;
  readonly #reported = new Map<string, DiskFinding>();
  readonly #unapplied: readonly PendingPlainChange[];
  /** The paths the journal has a file written to, with the revision last written there. */
  readonly #tracked = new Map<VaultPath, Revision>();
  readonly #listed = new Map<VaultPath, TreeEntry>();
  /** Every path, on disk or in the journal, that has the key. */
  readonly #byKey = new Map<CanonicalKey, Set<VaultPath>>();

  constructor(parts: ScanParts, vault: VaultId) {
    this.#parts = parts;
    this.#vault = vault;
    this.#unapplied = pendingOf(parts.read, vault);
  }

  run(): readonly DiskFinding[] {
    this.#readJournal();
    this.#readTree();
    for (const [path, revision] of this.#tracked) this.#report(this.#checkTracked(path, revision));
    for (const entry of this.#listed.values()) {
      if (!this.#tracked.has(entry.path)) this.#report(this.#checkUntracked(entry));
    }
    return [...this.#reported.values()].sort((a, b) => textOrder(a.path, b.path));
  }

  #report(finding: DiskFinding | null): void {
    if (finding !== null && !this.#reported.has(finding.path))
      this.#reported.set(finding.path, finding);
  }

  #noteKey(path: VaultPath, key: CanonicalKey): void {
    const paths = this.#byKey.get(key);
    if (paths === undefined) this.#byKey.set(key, new Set([path]));
    else paths.add(path);
  }

  #readJournal(): void {
    const { read } = this.#parts;
    const written = read.all(
      `SELECT r.* FROM files f
       JOIN revisions r ON r.vault = f.vault AND r.revision = f.last_applied
       WHERE f.vault = ? AND r.state = 'live' ORDER BY f.rowid`,
      this.#vault,
    );
    for (const revision of written.map(toRevision)) {
      // A file whose name this disk cannot hold has no plain copy, so none is missing.
      if (this.#parts.tree.representable(revision.path)) this.#tracked.set(revision.path, revision);
      this.#noteKey(revision.path, revision.canonicalKey);
    }
    const live = read.all(
      "SELECT path, canonical_key FROM files WHERE vault = ? AND state = 'live'",
      this.#vault,
    );
    for (const row of live) {
      this.#noteKey(row.path as VaultPath, row.canonical_key as CanonicalKey);
    }
  }

  #readTree(): void {
    const { tree, paths } = this.#parts;
    for (const entry of tree.entriesBelow(this.#vault, null)) this.#listed.set(entry.path, entry);
    const aliases = this.#aliases();
    for (const entry of [...this.#listed.values()]) {
      if (aliases.has(entry.path)) this.#listed.delete(entry.path);
      else if (entry.kind === "file" && entry.exact && paths.check(entry.path).ok) {
        this.#noteKey(entry.path, paths.canonicalKey(entry.path));
      }
    }
  }

  /**
   * Names on disk that are a journal path in another case or Unicode form, where the file system
   * takes both for one file. They are that file and no second one.
   */
  #aliases(): ReadonlySet<VaultPath> {
    const unlisted = new Map<string, VaultPath>();
    for (const path of this.#tracked.keys()) {
      if (!this.#listed.has(path)) unlisted.set(foldedName(path), path);
    }
    const aliases = new Set<VaultPath>();
    if (unlisted.size === 0) return aliases;
    for (const path of this.#listed.keys()) {
      const tracked = unlisted.get(foldedName(path));
      if (tracked === undefined || this.#tracked.has(path)) continue;
      if (this.#parts.tree.sameEntry(this.#vault, tracked, path)) aliases.add(path);
    }
    return aliases;
  }

  /** Another path with the same canonical key, when there is one. */
  #collision(path: VaultPath, key: CanonicalKey): VaultPath | null {
    const others = [...(this.#byKey.get(key) ?? [])].filter((other) => other !== path);
    return others.find((other) => this.#tracked.has(other)) ?? others.sort(textOrder)[0] ?? null;
  }

  #fileAt(path: VaultPath): DiskFile {
    const { io, tree } = this.#parts;
    try {
      const found = tree.look(this.#vault, path);
      if (found === "absent" || found === "directory") return "absent";
      if (found !== "file") return "unreadable";
      return io.digest(plainName(this.#vault, path)) ?? "absent";
    } catch (error) {
      if (fileErrorCode(error) === null) throw error;
      return "unreadable";
    }
  }

  /** A step on its way to this content is unfinished work, not a difference. */
  #onItsWay(path: VaultPath, hash: ContentHash): boolean {
    const touching = this.#unapplied.filter((change) => pathsOf(change).includes(path));
    const seqs = new Set(touching.map((change) => change.seq));
    return [...seqs].some((seq) => {
      const row = this.#parts.read.get(
        `SELECT 1 AS found FROM plain_changes
         WHERE vault = ? AND seq = ? AND to_path = ? AND hash = ? LIMIT 1`,
        this.#vault,
        seq,
        path,
        hash,
      );
      return row !== undefined;
    });
  }

  #checkTracked(path: VaultPath, applied: Revision): DiskFinding | null {
    const { fileId: file } = applied;
    // A link is never followed, whatever the journal has at its path.
    if (this.#listed.get(path)?.kind === "symlink") return { category: "symlink", path };
    const found = this.#fileAt(path);
    if (found === "unreadable") return { category: "unreadable", path, file };
    if (found === "absent") {
      const moving = this.#unapplied.some(
        (change) => change.fileId === file && this.#parts.hasMoved(change),
      );
      return moving ? null : { category: "missing", path, file };
    }
    const { hash, size } = found;
    if (hash === applied.contentHash || this.#onItsWay(path, hash)) return null;
    const otherPath = this.#collision(path, applied.canonicalKey);
    if (otherPath !== null && this.#listed.has(otherPath)) {
      return { category: "canonical-collision", path, otherPath };
    }
    const older = this.#parts.read.get(
      `SELECT revision FROM revisions
       WHERE vault = ? AND file = ? AND ordinal < ? AND hash = ? ORDER BY ordinal DESC LIMIT 1`,
      this.#vault,
      file,
      applied.fileOrdinal,
      hash,
    );
    if (older !== undefined) {
      const matches = older.revision as RevisionId;
      return { category: "restored-old-copy", path, file, hash, matches };
    }
    if (size === 0) return { category: "emptied", path, file };
    return { category: "genuine-edit", path, file, hash, size };
  }

  #checkUntracked(entry: TreeEntry): DiskFinding | null {
    const { path } = entry;
    const { paths, read } = this.#parts;
    if (entry.exact && paths.check(path).ok && !paths.inSyncedSet(path)) return null;
    if (entry.kind === "symlink") return { category: "symlink", path };
    // A name that is no vault path can be neither read into the vault nor left out in silence.
    if (entry.kind !== "file" || !entry.exact || !paths.check(path).ok) {
      return { category: "unreadable", path, file: null };
    }
    const found = this.#fileAt(path);
    if (found === "absent") return null;
    if (found === "unreadable") return { category: "unreadable", path, file: null };
    const { hash, size } = found;
    if (this.#onItsWay(path, hash)) return null;
    const otherPath = this.#collision(path, paths.canonicalKey(path));
    if (otherPath !== null) return { category: "canonical-collision", path, otherPath };
    // Content a file's revision held at this very path, deleted or moved from it since, is a
    // restored old copy, never a new file.
    const left = read.get(
      `SELECT file, revision FROM revisions
       WHERE vault = ? AND hash = ? AND path = ? AND state = 'live' ORDER BY rowid DESC LIMIT 1`,
      this.#vault,
      hash,
      path,
    );
    if (left === undefined) return { category: "new-file", path, hash, size };
    const file = left.file as FileId;
    const matches = left.revision as RevisionId;
    return { category: "restored-old-copy", path, file, hash, matches };
  }
}
