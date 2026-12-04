/**
 * Backup, export and the versions of the data folder, as the running server offers them (spec 003).
 * The command line reaches these through the control socket. The admin page can call the same three
 * functions: `storage.data.backupNow`, `storage.data.exportVault` and `storage.data.versions`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  type BackupReport,
  createBackup,
  type DatabaseState,
  DataSafetyRefusal,
  type ExportReport,
  exportVault,
  inspectDataFolder,
  type SqliteServerStore,
} from "@obsidockd/server-store";
import type { DataHook } from "./admin/owner-pages.js";
import { errorFields, type Logger } from "./log.js";
import type { Outcome } from "./owner-calls.js";

export interface BackupRequest {
  /** A folder, or one file when the name ends in `.tar`. Null: a new file below `backups/`. */
  readonly to: string | null;
}

export interface ExportRequest {
  readonly vault: string;
  readonly to: string;
  readonly history: boolean;
}

/** What the server does for the safety of its data while it runs. */
export interface DataSafety {
  /** The data folder. */
  readonly directory: string;
  /**
   * Makes a complete backup now, while devices sync. Rejects with a `DataSafetyRefusal` when the
   * place is taken or another backup is running: then nothing was written.
   */
  backupNow(request: BackupRequest): Promise<BackupReport>;
  /** Writes a vault as plain files into an empty folder. Rejects with a `DataSafetyRefusal`. */
  exportVault(request: ExportRequest): Promise<ExportReport>;
  /** The version of each database of the data folder, and the one this server writes. */
  versions(): readonly DatabaseState[];
}

/** The version of this server, as its package says it. */
export function serverVersion(): string {
  const manifest = new URL("../../package.json", import.meta.url);
  return (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
}

const stampOf = (ms: number): string =>
  new Date(ms)
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replaceAll(":", "-");

/** Where a backup goes when nobody names a place: beside the data, in one file named by the time. */
export function defaultBackupTarget(directory: string, nowMs: number): string {
  return path.join(directory, "backups", `itsyncs-backup-${stampOf(nowMs)}.tar`);
}

export function dataSafetyOf(
  store: SqliteServerStore,
  log: Logger,
  nowMs: () => number = Date.now,
): DataSafety {
  return {
    directory: store.directory,
    backupNow: async ({ to }) => {
      try {
        const report = await createBackup(store, {
          to: to ?? defaultBackupTarget(store.directory, nowMs()),
          server: serverVersion(),
          nowMs,
        });
        log.info("backup-made", { files: report.files, bytes: report.bytes, ms: report.tookMs });
        if (report.notCopied.length > 0) {
          log.error("backup-lacks-content", { count: report.notCopied.length });
        }
        return report;
      } catch (cause) {
        if (cause instanceof DataSafetyRefusal)
          log.warn("backup-refused", { result: cause.refusal });
        else log.error("backup-failed", errorFields(cause));
        throw cause;
      }
    },
    exportVault: async ({ vault, to, history }) => {
      try {
        const report = await exportVault(store, { vault, to, history, nowMs });
        log.info("export-made", { vault, files: report.files, bytes: report.bytes });
        return report;
      } catch (cause) {
        if (cause instanceof DataSafetyRefusal)
          log.warn("export-refused", { result: cause.refusal });
        else log.error("export-failed", errorFields(cause));
        throw cause;
      }
    },
    versions: () => inspectDataFolder(store.directory),
  };
}

/**
 * Backup and export as the admin page asks for them (spec 007): each at the server's own place in
 * the data folder, a backup below `backups/` and an export with its history below `exports/`.
 * Nothing of either is sent to the page: it is told the place, the files and the bytes.
 */
export function adminDataOf(data: DataSafety, nowMs: () => number = Date.now): DataHook {
  return {
    backupNow: async () => {
      const { to, files, bytes } = await data.backupNow({ to: null });
      return { place: to, files, bytes };
    },
    exportVault: async (vault) => {
      const to = path.join(data.directory, "exports", `${vault}-${stampOf(nowMs())}`);
      const { notes, files, bytes } = await data.exportVault({ vault, to, history: true });
      return { place: notes, files, bytes };
    },
  };
}

/** Why a request to the control socket was not done, in words for the person at the command line. */
export interface Refused {
  readonly error: string;
  readonly message: string;
  readonly details: readonly string[];
}

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length < 4_000;

function refusedOutcome(cause: unknown): Outcome {
  if (cause instanceof DataSafetyRefusal) {
    const body: Refused = { error: cause.refusal, message: cause.message, details: cause.details };
    return { status: 409, body };
  }
  const code = (cause as NodeJS.ErrnoException | null)?.code;
  const disk = typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? code : null;
  if (disk === null) throw cause;
  const body: Refused = {
    error: "disk",
    message: `the server could not write there (${disk}). Nothing of the server's data was changed. Check that the place exists, has free space, and that the server's user may write to it`,
    details: [],
  };
  return { status: 409, body };
}

/** The control socket's routes of this feature. Each path must be whole: the server has its own folder. */
export function dataRoutes(
  data: DataSafety | null,
): Record<string, (body: Record<string, unknown>) => Promise<Outcome>> {
  const none: Outcome = {
    status: 409,
    body: {
      error: "no-data-folder",
      message: "this server keeps nothing on a disk",
      details: [],
    } satisfies Refused,
  };
  const malformed: Outcome = { status: 400, body: { error: "malformed" } };
  return {
    "POST /backup": async (body) => {
      if (data === null) return none;
      const to = body.to ?? null;
      if (to !== null && (!isText(to) || !path.isAbsolute(to))) return malformed;
      try {
        return { status: 200, body: await data.backupNow({ to }) };
      } catch (cause) {
        return refusedOutcome(cause);
      }
    },
    "POST /export": async (body) => {
      if (data === null) return none;
      const { vault, to, history } = body;
      if (!isText(vault) || !isText(to) || !path.isAbsolute(to)) return malformed;
      try {
        const report = await data.exportVault({ vault, to, history: history === true });
        return { status: 200, body: report };
      } catch (cause) {
        return refusedOutcome(cause);
      }
    },
  };
}
