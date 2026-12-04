/**
 * The space vaults take, and how full the server's disk is (spec 007).
 *
 * Answers (constitution X): Is my data safe? What do I do?
 *
 * The server stops taking new changes when the disk is nearly full. These words warn before that,
 * with the numbers, and say what is kept.
 */
import { type BadgeVm, bytes, plural, type StateText } from "@obsidockd/ui";

export type DiskLevel = "ok" | "low" | "full";

export interface DiskFacts {
  readonly free: number;
  readonly total: number;
  /** With less free than this the server takes no new changes. */
  readonly stopsAt: number;
  /** With less free than this the page warns. */
  readonly warnsAt: number;
  readonly state: DiskLevel;
}

/** What one vault keeps. The three "kept for" sizes add up to `keptBytes`. */
export interface VaultStorageFacts {
  readonly vault: string;
  readonly files: number;
  readonly fileBytes: number;
  readonly deletedFiles: number;
  readonly keptBytes: number;
  readonly keptForFiles: number;
  readonly keptForDeleted: number;
  readonly keptForHistory: number;
}

export interface StorageFacts {
  readonly vaults: readonly VaultStorageFacts[];
  readonly disk: DiskFacts | null;
}

export interface DiskVm extends StateText {
  readonly level: DiskLevel;
  readonly badge: BadgeVm;
  /** "41 GB free of 250 GB". */
  readonly free: string;
  /** How full the disk is, 0 to 100. */
  readonly usedPercent: number;
  /** One sentence for a line of a list. */
  readonly line: string;
}

const DISK_BADGE: Readonly<Record<DiskLevel, BadgeVm>> = {
  ok: { tone: "good", icon: "circle-check", word: "Enough space" },
  low: { tone: "attention", icon: "triangle-alert", word: "Low on space" },
  full: { tone: "stopped", icon: "octagon-x", word: "Disk full" },
};

const DISK_TODO =
  "Free space on the server's disk, or move the data folder to a larger disk. The server keeps every version of every file, so it clears nothing by itself.";

export function diskModel(disk: DiskFacts): DiskVm {
  const free = `${bytes(disk.free)} free of ${bytes(disk.total)}`;
  const stops = bytes(disk.stopsAt);
  const used = disk.total <= 0 ? 0 : ((disk.total - disk.free) / disk.total) * 100;
  const base = {
    level: disk.state,
    badge: DISK_BADGE[disk.state],
    free,
    usedPercent: Math.max(0, Math.min(100, used)),
  };
  switch (disk.state) {
    case "ok":
      return {
        ...base,
        line: `${free}.`,
        what: `The server's disk has ${free}.`,
        safe: `Syncing stops taking new changes only when less than ${stops} is free.`,
        todo: "Nothing to do.",
      };
    case "low":
      return {
        ...base,
        line: `${free}. Syncing stops when less than ${stops} is free.`,
        what: `The server's disk is getting full: ${free}.`,
        safe: `Syncing still works. When less than ${stops} is free, the server takes no new changes. Nothing is removed.`,
        todo: DISK_TODO,
      };
    case "full":
      return {
        ...base,
        line: `${free}. The server takes no new changes.`,
        what: `The server's disk is nearly full: ${free}. The server takes no new changes.`,
        safe: `Nothing was removed. Devices keep the changes they have not sent, and send them when more than ${stops} is free.`,
        todo: DISK_TODO,
      };
    default:
      return disk.state satisfies never;
  }
}

export interface StorageRowVm {
  readonly id: "files" | "history" | "deleted" | "total";
  readonly name: string;
  readonly value: string;
  /** What the number counts, in one sentence. */
  readonly help: string;
  readonly bytes: number;
}

export interface VaultStorageVm {
  readonly id: string;
  readonly name: string;
  /** "1,204 files, 310 MB kept". */
  readonly summary: string;
  readonly rows: readonly StorageRowVm[];
}

function rowsOf(of: Omit<VaultStorageFacts, "vault">): readonly StorageRowVm[] {
  return [
    {
      id: "files",
      name: "Files now",
      value: `${plural(of.files, "{n} file", "{n} files")}, ${bytes(of.keptForFiles)}`,
      help: "The newest version of every file that exists.",
      bytes: of.keptForFiles,
    },
    {
      id: "history",
      name: "History",
      value: bytes(of.keptForHistory),
      help: "Earlier versions of files. Every version is kept.",
      bytes: of.keptForHistory,
    },
    {
      id: "deleted",
      name: "Deleted files",
      value: `${plural(of.deletedFiles, "{n} file", "{n} files")}, ${bytes(of.keptForDeleted)}`,
      help: "What a restore of a deleted file brings back.",
      bytes: of.keptForDeleted,
    },
    {
      id: "total",
      name: "Kept in all",
      value: bytes(of.keptBytes),
      help: "A content that several versions share is counted once.",
      bytes: of.keptBytes,
    },
  ];
}

export function vaultStorageModel(facts: VaultStorageFacts): VaultStorageVm {
  return {
    id: facts.vault,
    name: facts.vault,
    summary: `${plural(facts.files, "{n} file", "{n} files")}, ${bytes(facts.keptBytes)} kept`,
    rows: rowsOf(facts),
  };
}

export interface StorageVm {
  readonly disk: DiskVm | null;
  /** All vaults together. Null with one vault: its own numbers say it. */
  readonly all: readonly StorageRowVm[] | null;
  readonly vaults: readonly VaultStorageVm[];
  /** Why the disk holds a little more than "kept in all". */
  readonly note: string;
}

export const STORAGE_NOTE =
  "On the disk, the files of now take their size once more: the server also keeps them as plain files in the server folder.";

export function storageModel(facts: StorageFacts): StorageVm {
  const sum = (pick: (v: VaultStorageFacts) => number): number =>
    facts.vaults.reduce((n, v) => n + pick(v), 0);
  return {
    disk: facts.disk === null ? null : diskModel(facts.disk),
    all:
      facts.vaults.length < 2
        ? null
        : rowsOf({
            files: sum((v) => v.files),
            fileBytes: sum((v) => v.fileBytes),
            deletedFiles: sum((v) => v.deletedFiles),
            keptBytes: sum((v) => v.keptBytes),
            keptForFiles: sum((v) => v.keptForFiles),
            keptForDeleted: sum((v) => v.keptForDeleted),
            keptForHistory: sum((v) => v.keptForHistory),
          }),
    vaults: facts.vaults.map(vaultStorageModel),
    note: STORAGE_NOTE,
  };
}
