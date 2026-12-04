/**
 * What the server tells about the disk, the space of vaults and deleted files (spec 007), read into
 * the facts the page draws. A field the server did not send is null, or the row is left out.
 */
import type {
  DeletedFileFacts,
  DiskFacts,
  RestoreResultFacts,
  StorageFacts,
  VaultStorageFacts,
} from "@obsidockd/ui-admin";
import type { DeletedPage } from "./client.js";

type Json = Readonly<Record<string, unknown>>;

const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): readonly Json[] => (Array.isArray(v) ? v.filter(isJson) : []);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

/** So many files go into one request. The server takes no more at once. */
export const RESTORED_AT_ONCE = 40;

export function diskOf(value: unknown): DiskFacts | null {
  if (!isJson(value)) return null;
  const [free, total, stopsAt, warnsAt] = [
    num(value.free),
    num(value.total),
    num(value.stopsAt),
    num(value.warnsAt),
  ];
  const state = (["ok", "low", "full"] as const).find((known) => known === value.state);
  if (free === null || total === null || stopsAt === null || warnsAt === null) return null;
  return state === undefined ? null : { free, total, stopsAt, warnsAt, state };
}

function vaultStorageOf(row: Json): VaultStorageFacts | null {
  const vault = text(row.vault);
  const names = [
    "files",
    "fileBytes",
    "deletedFiles",
    "keptBytes",
    "keptForFiles",
    "keptForDeleted",
    "keptForHistory",
  ] as const;
  const values = names.map((name) => num(row[name]));
  if (vault === null || values.some((value) => value === null)) return null;
  const [files, fileBytes, deletedFiles, keptBytes, keptForFiles, keptForDeleted, keptForHistory] =
    values as number[];
  return {
    vault,
    files: files ?? 0,
    fileBytes: fileBytes ?? 0,
    deletedFiles: deletedFiles ?? 0,
    keptBytes: keptBytes ?? 0,
    keptForFiles: keptForFiles ?? 0,
    keptForDeleted: keptForDeleted ?? 0,
    keptForHistory: keptForHistory ?? 0,
  };
}

export function storageOf(value: Json): StorageFacts {
  return {
    vaults: list(value.vaults).flatMap((row) => {
      const one = vaultStorageOf(row);
      return one === null ? [] : [one];
    }),
    disk: diskOf(value.disk),
  };
}

function deletedFileOf(row: Json): DeletedFileFacts | null {
  const [id, path, base] = [text(row.id), text(row.path), text(row.base)];
  if (id === null || path === null || base === null) return null;
  return {
    id,
    path,
    base,
    deletedAt: num(row.deletedAt),
    deviceName: text(row.deviceName),
    origin: text(row.origin),
    sizeBytes: num(row.size),
    restorable: row.restorable === true,
  };
}

export function deletedPageOf(value: Json): DeletedPage {
  const files = list(value.files).flatMap((row) => {
    const one = deletedFileOf(row);
    return one === null ? [] : [one];
  });
  return {
    files,
    next: text(value.next),
    total: num(value.total) ?? files.length,
    serving: value.serving !== false,
  };
}

const KINDS = ["restored", "restored-elsewhere", "not-restored"] as const;

/**
 * The server's answer for the files that were asked, in their order. A file it said nothing of, or
 * something this page can't read, counts as not restored: never as done.
 */
export function restoreResultsOf(
  asked: readonly Pick<DeletedFileFacts, "id" | "path">[],
  value: Json | null,
  why: string,
): RestoreResultFacts[] {
  const rows = value === null ? [] : list(value.results);
  return asked.map(({ id, path }) => {
    const row = rows.find((one) => one.file === id);
    const kind = KINDS.find((known) => known === row?.kind);
    const restoredAs = text(row?.restoredAs);
    if (row === undefined || kind === undefined) {
      return { id, path, kind: "not-restored", restoredAs: null, reason: why };
    }
    return {
      id,
      path: text(row.path) ?? path,
      kind,
      restoredAs: kind === "restored-elsewhere" ? restoredAs : null,
      reason: kind === "not-restored" ? (text(row.reason) ?? "unknown") : null,
    };
  });
}
