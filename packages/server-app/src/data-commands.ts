/**
 * The commands for the safety of the data: `backup`, `verify`, `restore`, `export` and `data-version`
 * (spec 003, section 7). `backup` and `export` are done by the running server when there is one, and
 * else by this process on the data folder itself. Every answer is in plain words and names the next
 * step.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import {
  type BackupReport,
  backupWords,
  createBackup,
  DATA_DATABASES,
  type DatabaseState,
  DataSafetyRefusal,
  type ExportReport,
  exportVault,
  inspectDataFolder,
  JournalUnusableError,
  restoreBackup,
  SqliteServerStore,
  StoreLockedError,
  sizeWords,
  verifyBackup,
} from "@obsidockd/server-store";
import type { AppConfig } from "./config.js";
import { askControl } from "./control.js";
import { defaultBackupTarget, type Refused, serverVersion } from "./data-safety.js";
import { Logger } from "./log.js";
import { serverRules } from "./rules.js";
import { openDiskStorage } from "./storage.js";

export const DATA_OPTIONS = {
  to: { type: "string" },
  from: { type: "string" },
  replace: { type: "boolean" },
  history: { type: "boolean" },
} as const;

export const DATA_USAGE = `
  backup [--to <folder or file.tar>]      back up everything, while the server runs
  verify --from <backup>                  check that a backup is whole
  restore --from <backup> --to <data folder> [--replace]
                                          bring a backup back into a data folder
  export [--vault <name>] --to <folder> [--history]
                                          write a vault as plain files, to keep or to leave with
  data-version                            show the version of the data folder
`;

export interface DataValues {
  readonly to?: string | undefined;
  readonly from?: string | undefined;
  readonly vault?: string | undefined;
  readonly replace?: boolean | undefined;
  readonly history?: boolean | undefined;
}

/** Done; refused or failed; done, but the server's own data has damage that could not be copied. */
const EXIT = { done: 0, refused: 1, lacking: 3, usage: 64 } as const;
/** At most this many lines name single files. */
const NAMED = 10;

const say = (text: string): void => void process.stdout.write(`${text}\n`);
const complain = (text: string): void => void process.stderr.write(`${text}\n`);
const quoted = (name: string): string => (/\s/.test(name) ? `"${name}"` : name);
const many = (count: number, one: string, more = `${one}s`): string =>
  `${count} ${count === 1 ? one : more}`;

function usage(command: string, problem: string, example: string): number {
  complain(`itsyncs ${command}: ${problem}\n  For example:  itsyncs ${example}`);
  return EXIT.usage;
}

function refused(what: string, cause: DataSafetyRefusal | Refused): number {
  complain(`${what}: ${cause.message}.`);
  for (const detail of cause.details) complain(`  - ${detail}`);
  return EXIT.refused;
}

/** A failure of the disk, in words. Anything else is a fault of the program and is thrown on. */
function failed(what: string, cause: unknown): number {
  const code = (cause as NodeJS.ErrnoException | null)?.code;
  if (typeof code !== "string" || !/^E[A-Z0-9]+$/.test(code)) throw cause;
  const where = (cause as NodeJS.ErrnoException).path;
  const reason =
    code === "ENOSPC"
      ? "the disk is full"
      : code === "EACCES" || code === "EPERM"
        ? "this user may not write there"
        : `the system said ${code}`;
  complain(
    `${what}: ${reason}${where === undefined ? "" : ` (${where})`}. The server's data was not changed.`,
  );
  return EXIT.refused;
}

type Asked<T> =
  | { readonly by: "server"; readonly value: T }
  | { readonly by: "server"; readonly refused: Refused }
  | { readonly by: "nobody" };

/** Asks the running server. `nobody`: no server listens on the control socket. */
async function askServer<T>(config: AppConfig, route: string, body: unknown): Promise<Asked<T>> {
  let answer: { status: number; body: unknown };
  try {
    answer = await askControl(config.controlSocket, "POST", route, body);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ENOTSOCK")
      return { by: "nobody" };
    throw cause;
  }
  if (answer.status === 200) return { by: "server", value: answer.body as T };
  const said = answer.body as Partial<Refused>;
  return {
    by: "server",
    refused: {
      error: said.error ?? "refused",
      message: said.message ?? `the server refused (${String(said.error)})`,
      details: said.details ?? [],
    },
  };
}

/** Opens the data folder for one command, when no server runs on it. Says why it cannot. */
function openAlone(config: AppConfig, what: string): SqliteServerStore | number {
  const journal = path.join(config.dataDir, "db", "obsidockd.sqlite");
  if (!existsSync(journal)) {
    complain(
      `${what}: there is no server data in ${config.dataDir}. Set ITSYNCS_DATA_DIR to the server's data folder.`,
    );
    return EXIT.refused;
  }
  try {
    return SqliteServerStore.open({ directory: config.dataDir, paths: serverRules().paths });
  } catch (cause) {
    if (cause instanceof StoreLockedError) {
      complain(
        `${what}: a server is running on ${config.dataDir}, but it does not answer at ${config.controlSocket}. Run this command with the same ITSYNCS_CONTROL_SOCKET the server was started with.`,
      );
      return EXIT.refused;
    }
    if (cause instanceof JournalUnusableError) {
      complain(`${what}: ${cause.message}. Nothing was changed in ${config.dataDir}.`);
      return EXIT.refused;
    }
    return failed(what, cause);
  }
}

function sayBackup(report: BackupReport, byServer: boolean, sameDisk: boolean): number {
  say(`Backup made: ${report.to}`);
  const versions = report.vaults.reduce((sum, vault) => sum + vault.versions, 0);
  const files = report.vaults.reduce((sum, vault) => sum + vault.files, 0);
  say(
    `  ${many(report.vaults.length, "vault")}, ${many(files, "file")}, ${many(versions, "version")} in the history, ${sizeWords(report.bytes)}.`,
  );
  if (report.vaults.length > 1) {
    for (const vault of report.vaults) {
      say(`  ${vault.vault}: ${many(vault.files, "file")}, ${many(vault.versions, "version")}`);
    }
  }
  if (byServer) say("  The server kept running. No device was interrupted.");
  say("  Keep it private: it holds your notes and the server's secret.");
  if (sameDisk) {
    say("  It is on the same disk as the data. Copy it to another disk or computer.");
  }
  say(`  Check it at any time:  itsyncs verify --from ${quoted(report.to)}`);
  if (report.findings > 0) {
    say(
      `  Note: ${many(report.findings, "file")} in the data folder ${report.findings === 1 ? "differs" : "differ"} from what the server holds (see: itsyncs attention). The backup holds the server's version.`,
    );
  }
  if (report.notCopied.length === 0) return EXIT.done;
  complain(
    `Warning: the server itself has lost ${many(report.notCopied.length, "content")}. The backup holds everything else, and lists what is lost:`,
  );
  for (const lost of report.notCopied.slice(0, NAMED)) {
    const names = lost.paths.length === 0 ? "a content no file uses now" : lost.paths.join(", ");
    complain(
      `  - ${names} (${lost.damage === "missing" ? "missing" : "damaged"}, vault ${lost.vault})`,
    );
  }
  if (report.notCopied.length > NAMED) complain(`  - and ${report.notCopied.length - NAMED} more`);
  complain(
    "  If an older backup holds these, bring that one back. Check the disk the data is on. See: itsyncs attention",
  );
  return EXIT.lacking;
}

async function backup(config: AppConfig, values: DataValues): Promise<number> {
  const to = values.to === undefined ? null : path.resolve(values.to);
  const sameDisk = to === null;
  const asked = await askServer<BackupReport>(config, "/backup", { to });
  if (asked.by === "server") {
    if ("refused" in asked) return refused("No backup was made", asked.refused);
    return sayBackup(asked.value, true, sameDisk);
  }
  const store = openAlone(config, "No backup was made");
  if (typeof store === "number") return store;
  try {
    const report = await createBackup(store, {
      to: to ?? defaultBackupTarget(store.directory, Date.now()),
      server: serverVersion(),
    });
    return sayBackup(report, false, sameDisk);
  } catch (cause) {
    if (cause instanceof DataSafetyRefusal) return refused("No backup was made", cause);
    return failed("No backup was made", cause);
  } finally {
    store.close();
  }
}

function verify(values: DataValues): number {
  if (values.from === undefined) {
    return usage("verify", "--from is missing.", "verify --from /backups/monday.tar");
  }
  const report = verifyBackup(values.from);
  if (report.ok && report.list !== null) {
    say(`The backup is whole: ${report.from}`);
    say(`  ${backupWords(report.list, report.bytes)}.`);
    say("  Every file in it was read and has the bytes that were backed up.");
    if (report.list.notCopied.length > 0) {
      say(
        `  Note: when it was made, the server had already lost ${many(report.list.notCopied.length, "content")}. They are not in it.`,
      );
    }
    return EXIT.done;
  }
  complain(`The backup is NOT whole: ${report.from}`);
  for (const problem of report.problems) complain(`  - ${problem}`);
  complain("  Do not rely on it. Make a new backup, or use another copy of this one.");
  return EXIT.refused;
}

/**
 * Why a restore stopped with a failed file call, in whole sentences. A backup that cannot be read is
 * told apart from a target that cannot be written: after the first nothing was written at all, and
 * `--replace` would be the wrong advice.
 */
export function restoreStopped(cause: unknown, from: string, to: string): string | null {
  const error = cause as (NodeJS.ErrnoException & { path?: unknown }) | null;
  const code = error?.code;
  const isCode = typeof code === "string" && /^E[A-Z0-9]+$/.test(code);
  const backup = path.resolve(from);
  const failedAt = typeof error?.path === "string" ? path.resolve(error.path) : null;
  const inBackup =
    failedAt !== null && (failedAt === backup || failedAt.startsWith(backup + path.sep));
  if (isCode && inBackup && (code === "EACCES" || code === "EPERM")) {
    return `Nothing was restored: the backup ${backup} cannot be read by the user this command runs as (${code}). Nothing was written to ${path.resolve(to)}. Make the backup readable for that user, then run the same command again. In Docker the server runs as user 10001: on the host, run "chown 10001 <backup>" or "chmod a+r <backup>", or copy the backup in again as that user.`;
  }
  if (isCode && inBackup) {
    return `Nothing was restored: the backup ${backup} could not be read (${code}). Nothing was written to ${path.resolve(to)}. Check that the backup is there and whole, then run the same command again.`;
  }
  const words =
    code === "ENOSPC"
      ? "the disk is full"
      : isCode
        ? `the system said ${code}`
        : cause instanceof Error
          ? cause.message
          : null;
  if (words === null) return null;
  return `The restore stopped: ${words}. The backup is unharmed. ${path.resolve(to)} is not usable as it is: free what is needed, then run the same command again with --replace.`;
}

function restore(values: DataValues): number {
  const example = "restore --from /backups/monday.tar --to /data";
  if (values.from === undefined) return usage("restore", "--from is missing.", example);
  if (values.to === undefined) {
    return usage("restore", "--to is missing: name the data folder to restore into.", example);
  }
  const what = "Nothing was restored";
  let report: ReturnType<typeof restoreBackup>;
  try {
    report = restoreBackup({
      from: values.from,
      to: values.to,
      replace: values.replace === true,
    });
  } catch (cause) {
    if (cause instanceof DataSafetyRefusal) return refused(what, cause);
    const words = restoreStopped(cause, values.from, values.to);
    if (words === null) throw cause;
    complain(words);
    return EXIT.refused;
  }
  // A restore is done when a server starts from the folder, so that is tried here.
  let opened: string | null = null;
  const updated: string[] = [];
  try {
    const storage = openDiskStorage({
      directory: report.to,
      log: new Logger("warn", (line) => {
        const said = JSON.parse(line) as { code?: string; result?: string };
        if (said.code === "data-folder-updated" && said.result !== undefined) {
          updated.push(said.result);
        }
      }),
    });
    void storage.close();
  } catch (cause) {
    opened = cause instanceof Error ? cause.message : "it could not be opened";
  }
  if (opened !== null) {
    complain(
      `The backup was written into ${report.to}, but a server cannot start from it: ${opened}. Nothing else was changed. Keep the backup, and report this.`,
    );
    return EXIT.refused;
  }
  say(`Restored into: ${report.to}`);
  say(`  ${backupWords(report.list, report.bytes)}.`);
  say(
    `  ${many(report.notes, "note and other file", "notes and other files")} written below vaults.`,
  );
  if (report.replacedInto !== null) {
    say(
      `  What was in the folder before is now in ${report.replacedInto}. Nothing was deleted. Delete that folder yourself once you are sure.`,
    );
  }
  for (const change of updated) {
    say(
      `  The backup was made by an older server, so its data was brought forward (${change.replaceAll("-", " ")}). A copy from before is in ${path.join(report.to, "before-update")}.`,
    );
  }
  say("  Checked: a server starts from this folder.");
  if (report.notWritten.length > 0) {
    say(
      `  Note: ${many(report.notWritten.length, "file")} could not be written as a plain file here. The server will list ${report.notWritten.length === 1 ? "it" : "them"} under: itsyncs attention`,
    );
    for (const note of report.notWritten.slice(0, NAMED)) {
      const why =
        note.why === "name" ? "this computer cannot hold the name" : "its content is lost";
      say(`    - ${note.path} (${why})`);
    }
  }
  say("Next:");
  say("  1. Start the server on this folder.");
  say("  2. Your devices may hold newer changes than this backup. The server notices that by");
  say("     itself, stops syncing and waits for you. Run:  itsyncs status");
  say('     If it says "held", look at:  itsyncs devices');
  say("     then run:  itsyncs action confirm-restore");
  say("     and:       itsyncs action confirm-device-list");
  say("     The devices then send what they have that is newer. Nothing on them is deleted.");
  return EXIT.done;
}

function sayExport(report: ExportReport): number {
  say(`Exported the vault ${report.vault} to: ${report.to}`);
  say(
    `  ${many(report.files, "file")}, ${sizeWords(report.bytes)}, as the server held them at ${report.createdAt}.`,
  );
  say(`  Open this folder as a vault, or copy it anywhere:  ${report.notes}`);
  if (report.versions !== null) {
    say(
      `  History: ${many(report.versions, "version")}, of deleted files too (${report.deletedFiles ?? 0} deleted), in ${report.notes}-history`,
    );
    if ((report.versionsNotKept ?? 0) > 0) {
      say(
        `  ${many(report.versionsNotKept ?? 0, "older version")} could not be written: the history no longer keeps ${report.versionsNotKept === 1 ? "its content" : "their contents"}.`,
      );
    }
  }
  if (report.renamed > 0) {
    say(
      `  ${many(report.renamed, "file has a name", "files have names")} this computer cannot hold. ${report.renamed === 1 ? "It is" : "They are"} in a folder ending in -names-changed, and export.json says which is which.`,
    );
  }
  say(`  The list of everything, with sizes and SHA-256:  ${path.join(report.to, "export.json")}`);
  if (report.notExported.length === 0) return EXIT.done;
  complain(
    `Warning: the server itself has lost the content of ${many(report.notExported.length, "file or version", "files or versions")}. Everything else was exported:`,
  );
  for (const lost of report.notExported.slice(0, NAMED)) {
    const version = lost.version === null ? "the current version" : `version ${lost.version}`;
    complain(`  - ${lost.path}, ${version} (${lost.why === "missing" ? "missing" : "damaged"})`);
  }
  if (report.notExported.length > NAMED)
    complain(`  - and ${report.notExported.length - NAMED} more`);
  complain("  A backup may still hold them. See: itsyncs attention");
  return EXIT.lacking;
}

async function exportCommand(config: AppConfig, values: DataValues): Promise<number> {
  const example = "export --vault notes --to /exports/my-notes";
  if (values.to === undefined) {
    return usage("export", "--to is missing: name a new or empty folder.", example);
  }
  const vault = values.vault ?? (config.vaults.length === 1 ? config.vaults[0] : undefined);
  if (vault === undefined) {
    return usage(
      "export",
      `--vault is missing. This server has: ${config.vaults.join(", ")}.`,
      example,
    );
  }
  const request = { vault, to: path.resolve(values.to), history: values.history === true };
  const asked = await askServer<ExportReport>(config, "/export", request);
  if (asked.by === "server") {
    if ("refused" in asked) return refused("Nothing was exported", asked.refused);
    return sayExport(asked.value);
  }
  const store = openAlone(config, "Nothing was exported");
  if (typeof store === "number") return store;
  try {
    return sayExport(await exportVault(store, request));
  } catch (cause) {
    if (cause instanceof DataSafetyRefusal) return refused("Nothing was exported", cause);
    return failed("Nothing was exported", cause);
  } finally {
    store.close();
  }
}

const AGE_WORDS: Readonly<Record<DatabaseState["age"], string>> = {
  absent: "not there yet",
  current: "current",
  older: "older: the next start of this server brings it forward, after a safety copy",
  "too-old": "too old for this server to bring forward",
  newer: "NEWER than this server knows: start the newer server again",
  unreadable: "cannot be read",
};

function dataVersion(config: AppConfig): number {
  const states = inspectDataFolder(config.dataDir);
  say(`Data folder: ${config.dataDir}`);
  const width = Math.max(...DATA_DATABASES.map(({ title }) => title.length));
  for (const { database, found, age } of states) {
    const version = found === null ? "          " : `version ${String(found).padEnd(2)}`;
    say(`  ${database.title.padEnd(width)}  ${version}  ${AGE_WORDS[age]}`);
  }
  const known = DATA_DATABASES.map(({ title, version }) => `${title} ${version}`).join(", ");
  say(`This server (${serverVersion()}) writes: ${known}.`);
  const wrong = states.some(({ age, database }) =>
    database.needed ? age === "newer" || age === "too-old" || age === "unreadable" : false,
  );
  return wrong ? EXIT.refused : EXIT.done;
}

/** Runs one of this feature's commands. Null: the command is another one. */
export async function dataCommand(
  command: string,
  values: DataValues,
  config: AppConfig,
): Promise<number | null> {
  switch (command) {
    case "backup":
      return backup(config, values);
    case "verify":
      return verify(values);
    case "restore":
      return restore(values);
    case "export":
      return exportCommand(config, values);
    case "data-version":
      return dataVersion(config);
    default:
      return null;
  }
}
