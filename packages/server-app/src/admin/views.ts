/**
 * What the admin page is told. Every list is paged and bounded, and what the server does not know is
 * null or left out, never guessed. Nothing here waits in the write lane.
 */
import type { DeviceRecord } from "@obsidockd/server-core";
import type { AdminRecords, FileRow, RecordedAlert, VersionFacts } from "@obsidockd/server-store";
import type { AppConfig } from "../config.js";
import type { ServerDriver } from "../driver.js";
import { ownerCommands } from "../how-it-runs.js";
import type { PairingCodes } from "../pairing.js";
import { DELETES_PER_DAY } from "../standins.js";
import type { JournalView, Overview } from "../storage.js";
import type { DeviceTokens, ListedDevice } from "../tokens.js";
import type { UpdateCheck } from "../update-check.js";
import { type DiskLevel, diskFacts } from "./disk-level.js";

const DISK_RESULT: Readonly<Record<DiskLevel, string>> = {
  ok: "ok",
  low: "attention",
  full: "stopped",
};

export const MAX_PAGE = 200;
/** How long a costly count is told again as it was. An action makes every count new. */
const COUNTED_MS = 5_000;
const UNDO_POINTS = 20;
const MAX_FIND = 200;
/** A version larger than this is told by its size alone. */
export const MAX_TEXT_BYTES = 1024 * 1024;

export interface ViewsOptions {
  readonly config: AppConfig;
  readonly driver: () => ServerDriver;
  readonly tokens: DeviceTokens;
  readonly codes: PairingCodes;
  readonly records: AdminRecords;
  readonly overview: Overview;
  readonly journal: JournalView;
  readonly version: string;
  readonly nowMs: () => number;
  readonly updates?: UpdateCheck | null;
}

/** A question the server cannot read. */
export class BadQuery extends Error {
  override readonly name = "BadQuery";
}

export type Query = ReadonlyMap<string, string>;
type Place = readonly [vault: string, ...rest: readonly string[]];

function limitOf(query: Query): number {
  const text = query.get("limit");
  if (text === undefined) return MAX_PAGE;
  if (!/^[1-9]\d{0,2}$/.test(text) || Number(text) > MAX_PAGE) throw new BadQuery("limit");
  return Number(text);
}

/** Where the next page begins, as a text the page only hands back. */
const placeText = (place: Place): string =>
  Buffer.from(JSON.stringify(place), "utf8").toString("base64url");

function placeOf(query: Query, parts: number): Place | null {
  const text = query.get("after");
  if (text === undefined) return null;
  if (!/^[A-Za-z0-9_-]{1,6000}$/.test(text)) throw new BadQuery("after");
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    throw new BadQuery("after");
  }
  const right =
    Array.isArray(value) && value.length === parts && value.every((x) => typeof x === "string");
  if (!right) throw new BadQuery("after");
  return value as unknown as Place;
}

function countText(text: string): bigint {
  if (!/^\d{1,18}$/.test(text)) throw new BadQuery("after");
  return BigInt(text);
}

export class AdminViews {
  readonly #options: ViewsOptions;
  readonly #counted = new Map<string, { readonly untilMs: number; readonly value: unknown }>();

  constructor(options: ViewsOptions) {
    this.#options = options;
  }

  /** After an action, so the page sees at once what it did. */
  forget(): void {
    this.#counted.clear();
  }

  /** A costly count of another part of the page, told again for a short time as it was. */
  counted<T>(name: string, count: () => T): T {
    return this.#once(name, count);
  }

  #once<T>(name: string, count: () => T): T {
    const now = this.#options.nowMs();
    const known = this.#counted.get(name);
    if (known !== undefined && known.untilMs > now && known.untilMs - now <= COUNTED_MS) {
      return known.value as T;
    }
    const value = count();
    this.#counted.set(name, { untilMs: now + COUNTED_MS, value });
    return value;
  }

  /** The vaults a list goes through, from the one its page begins in. */
  #vaultsFrom(query: Query, place: Place | null): readonly string[] {
    const { vaults } = this.#options.config;
    const wanted = query.get("vault");
    if (wanted !== undefined && !vaults.includes(wanted)) throw new BadQuery("vault");
    const listed = wanted === undefined ? vaults : [wanted];
    if (place === null) return listed;
    const at = listed.indexOf(place[0]);
    if (at < 0) throw new BadQuery("after");
    return listed.slice(at);
  }

  /** One page over several vaults. `read` gives the rows of a vault, each with its place. */
  #page<T>(
    query: Query,
    parts: number,
    read: (
      vault: string,
      place: Place | null,
      limit: number,
    ) => readonly { readonly place: Place; readonly value: T }[],
  ): { readonly rows: readonly T[]; readonly next: string | null } {
    const limit = limitOf(query);
    const place = placeOf(query, parts);
    const rows: { readonly place: Place; readonly value: T }[] = [];
    for (const vault of this.#vaultsFrom(query, place)) {
      const here = place?.[0] === vault ? place : null;
      rows.push(...read(vault, here, limit + 1 - rows.length));
      if (rows.length > limit) break;
    }
    const shown = rows.slice(0, limit);
    const last = rows.length > limit ? shown.at(-1) : undefined;
    return {
      rows: shown.map((row) => row.value),
      next: last === undefined ? null : placeText(last.place),
    };
  }

  status(https: boolean): unknown {
    const { config, driver, overview, journal, records } = this.#options;
    const phase = driver().phase();
    const space = diskFacts(this.#once("disk", () => journal.disk()));
    return {
      phase: phase.kind,
      ...(phase.kind === "held"
        ? { hold: phase.reason, holdStartedAt: journal.holdStartedAtMs() }
        : {}),
      waiting: driver().waiting(),
      vaults: config.vaults,
      vaultNames: Object.fromEntries(records.vaultNames()),
      devicesSuspended: overview.devicesSuspended(),
      contents: config.vaults.map((vault) => ({
        ...this.#once(`summary ${vault}`, () => overview.summary(vault)),
        // Never an older one: a restore names it as the head the owner saw.
        head: journal.head(vault),
        lastChangeAt: journal.reads.lastChangeAtMs(vault),
      })),
      // Only what the server really checks. The page words the numbers of the disk (spec 007).
      disk: space,
      checks: [
        { id: "disk-space", result: DISK_RESULT[space.state], found: null },
        { id: "https", result: https ? "ok" : "attention", found: null },
      ],
    };
  }

  /**
   * A short text that is another one when anything the page shows may have changed: a commit to the
   * journal (a device's first contact or report too), a device paired, named or removed, an alert,
   * a setting. The page asks for it every second and loads everything again only when it changed.
   * When it changed, no count is told again as it was.
   */
  changes(): { readonly mark: string } {
    const { config, tokens, records, journal, driver } = this.#options;
    const seen = JSON.stringify([
      driver().phase().kind,
      journal.changeMark(),
      config.vaults,
      [...records.vaultNames()],
      records.publicUrl(),
      tokens.list().map((row) => [row.device, row.removed]),
      [...records.deviceNames()],
      [...records.dismissed()],
      [...records.replacedDevices()],
      journal.alertsBefore(Number.MAX_SAFE_INTEGER, 1)[0]?.id ?? 0,
      records.setting("default-set"),
      records.recoveryCodesLeft(),
      records.recoveryCodesSaved(),
      this.#options.updates?.mark() ?? "",
    ]);
    if (seen !== this.#seen) {
      this.#seen = seen;
      this.#mark += 1;
      this.forget();
    }
    return { mark: `${this.#started}-${this.#mark}` };
  }

  #seen = "";
  #mark = 0;
  /** A page that asked an earlier run of the server never takes a mark of this one as the same. */
  readonly #started = Date.now().toString(36);

  /** The names of devices, those removed too: the owner's where one was given. */
  #names(): ReadonlyMap<string, string> {
    const names = new Map(this.#options.tokens.list().map((row) => [row.device, row.name]));
    for (const [device, given] of this.#options.records.deviceNames()) names.set(device, given);
    return names;
  }

  nameOf(device: string): string | null {
    const given = this.#options.records.deviceNames().get(device);
    if (given !== undefined) return given;
    return this.#options.tokens.list().find((row) => row.device === device)?.name ?? null;
  }

  devices(query: Query): unknown {
    const { tokens, overview, driver } = this.#options;
    const names = this.#options.records.deviceNames();
    const epoch = driver().epoch();
    const suspendedNow = overview.devicesSuspended();
    const after = query.get("after") ?? "";
    const limit = limitOf(query);
    const found = tokens
      .list()
      .filter((row) => !row.removed && row.device > after)
      .sort((a, b) => (a.device < b.device ? -1 : 1));
    const shown = found.slice(0, limit);
    const states = new Map<string, unknown>();
    for (const vault of new Set(shown.map((row) => row.vault))) {
      for (const state of this.#statesOf(vault)) states.set(state.device, state);
    }
    const shownName = (device: string): string | null =>
      names.get(device) ?? tokens.list().find((row) => row.device === device)?.name ?? null;
    const replaced = this.#options.records.replacedDevices();
    // An older entry of a device that was connected again names the newer one, while it is in use.
    const newerOf = (device: string): string | null => {
      const newer = replaced.get(device);
      const inUse = tokens.list().some((row) => row.device === newer && !row.removed);
      return newer === undefined || !inUse ? null : newer;
    };
    const againAs = (device: string): unknown => {
      const newer = newerOf(device);
      return newer === null ? null : { device: newer, name: shownName(newer) };
    };
    const rowOf = (row: ListedDevice): unknown => ({
      ...row,
      name: names.get(row.device) ?? row.name,
      connectedAgainAs: againAs(row.device),
      suspended: suspendedNow && tokens.issuedUnder(row.device) !== epoch,
      state: states.get(row.device) ?? null,
    });
    const last = found.length > limit ? shown.at(-1) : undefined;
    return { devices: shown.map(rowOf), next: last?.device ?? null };
  }

  #statesOf(vault: string): readonly { readonly device: string }[] {
    return this.#once(`devices ${vault}`, () =>
      this.#options.journal.deviceStates(vault).map(({ device, entriesBehind }) => ({
        device: device.deviceId,
        ...stateOf(device),
        lag: device.lastDeclaredCursor === null ? null : entriesBehind,
      })),
    );
  }

  /** The first of everything that waits for the owner. The rest is paged in its own lists. */
  attention(): unknown {
    const query: Query = new Map([["limit", String(MAX_PAGE)]]);
    const holds = this.holds(query);
    const findings = this.findings(query);
    const alerts = this.alerts(query);
    return {
      holds: holds.rows,
      holdsNext: holds.next,
      findings: findings.rows,
      findingsNext: findings.next,
      alerts: alerts.rows,
      alertsNext: alerts.next,
    };
  }

  holds(query: Query): { readonly rows: readonly unknown[]; readonly next: string | null } {
    const { reads } = this.#options.journal;
    return this.#page(query, 2, (vault, place, limit) =>
      reads
        .holds(vault, countText(place?.[1] ?? "0"), limit)
        .map(({ row, value }) => ({ place: [vault, `${row}`] as const, value })),
    );
  }

  findings(query: Query): { readonly rows: readonly unknown[]; readonly next: string | null } {
    const { reads } = this.#options.journal;
    return this.#page(query, 2, (vault, place, limit) =>
      reads
        .findings(vault, countText(place?.[1] ?? "0"), limit)
        .map(({ row, value }) => ({ place: [vault, `${row}`] as const, value })),
    );
  }

  /** Newest first, without those the owner dismissed. */
  alerts(query: Query): { readonly rows: readonly unknown[]; readonly next: string | null } {
    const { journal, records } = this.#options;
    const limit = limitOf(query);
    const after = query.get("after");
    let before = after === undefined ? Number.MAX_SAFE_INTEGER : Number(countText(after));
    const dismissed = records.dismissed();
    const found: RecordedAlert[] = [];
    while (found.length <= limit) {
      const some = journal.alertsBefore(before, MAX_PAGE);
      found.push(...some.filter((row) => dismissed.get(row.id) !== row.atMs));
      const last = some.at(-1);
      if (last === undefined || some.length < MAX_PAGE) break;
      before = last.id;
    }
    const shown = found.slice(0, limit);
    const next = found.length > limit ? (shown.at(-1)?.id ?? null) : null;
    return {
      rows: shown.map(({ id, atMs, alert }) => ({
        id,
        at: new Date(atMs).toISOString(),
        ...alert,
      })),
      next: next === null ? null : `${next}`,
    };
  }

  /** The alert's time, or null for no such alert. */
  alertAt(id: number): number | null {
    const [row] = this.#options.journal.alertsBefore(id + 1, 1);
    return row?.id === id ? row.atMs : null;
  }

  activity(query: Query): unknown {
    const { journal, config } = this.#options;
    const limit = limitOf(query);
    const wanted = query.get("vault");
    const before = query.get("before");
    if (before !== undefined && wanted === undefined) throw new BadQuery("vault");
    if (wanted !== undefined && !config.vaults.includes(wanted)) throw new BadQuery("vault");
    const from = before === undefined ? null : countText(before);
    const rows = (wanted === undefined ? config.vaults : [wanted]).flatMap((vault) =>
      journal.reads.activity(vault, from, limit).map((row) => ({ vault, ...row })),
    );
    const shown = rows.sort((a, b) => b.atMs - a.atMs || (a.seq < b.seq ? 1 : -1)).slice(0, limit);
    const names = this.#names();
    return {
      activity: shown.map(({ seq, vault, atMs, ...rest }) => ({
        id: `${vault} ${seq}`,
        vault,
        seq,
        at: atMs,
        deviceName: rest.device === null ? null : (names.get(rest.device) ?? null),
        ...rest,
      })),
    };
  }

  /** Null while the index of the names is still being made. */
  async files(query: Query): Promise<unknown> {
    const find = query.get("find") ?? "";
    if (find.length > MAX_FIND) throw new BadQuery("find");
    const limit = limitOf(query);
    const place = placeOf(query, 3);
    const rows: { readonly vault: string; readonly row: FileRow }[] = [];
    for (const vault of this.#vaultsFrom(query, place)) {
      const after = place?.[0] === vault ? { path: place[1] ?? "", file: place[2] ?? "" } : null;
      const left = limit + 1 - rows.length;
      const found = await this.#options.journal.search(vault, find, after, left);
      if (found === null) return null;
      rows.push(...found.map((row) => ({ vault, row })));
      if (rows.length > limit) break;
    }
    const shown = rows.slice(0, limit);
    const last = rows.length > limit ? shown.at(-1) : undefined;
    return {
      files: shown.map(({ vault, row }) => ({
        id: row.file,
        vault,
        path: row.path,
        deleted: row.deleted,
        changedAt: row.changedAtMs,
      })),
      next: last === undefined ? null : placeText([last.vault, last.row.path, last.row.file]),
    };
  }

  /** What a version holds, or null for no such version. */
  version(query: Query): unknown {
    const { config, journal } = this.#options;
    const revision = query.get("revision") ?? "";
    if (revision === "" || revision.length > 100) throw new BadQuery("revision");
    for (const vault of config.vaults) {
      const found = journal.reads.version(vault, revision);
      if (found !== null) return { ...this.#contentOf(found), deleted: found.deleted };
    }
    return null;
  }

  /** What the two files of a conflict hold now, or null when one of them is gone. */
  conflict(query: Query): unknown {
    const { config, journal } = this.#options;
    const id = query.get("id") ?? "";
    if (id === "" || id.length > 100) throw new BadQuery("id");
    for (const vault of config.vaults) {
      const found = journal.reads.conflict(vault, id);
      if (found === null) continue;
      const server = journal.reads.version(vault, found.of.latest);
      const copy = journal.reads.version(vault, found.copy.latest);
      if (server === null || copy === null) return null;
      return { id, vault, server: this.#contentOf(server), copy: this.#contentOf(copy) };
    }
    return null;
  }

  #contentOf(version: VersionFacts): Record<string, unknown> {
    const { vault, revision, path, size } = version;
    const about = { vault, revision, path, size };
    if (size > MAX_TEXT_BYTES) return { ...about, kind: "too-large", text: null };
    const bytes = this.#options.journal.content(version);
    if (bytes === null) return { ...about, kind: "not-kept", text: null };
    const text = textOf(bytes);
    return { ...about, kind: text === null ? "binary" : "text", text };
  }

  /** The versions of one file, or null for no such file. */
  history(query: Query): unknown {
    const { config, journal, driver } = this.#options;
    const id = query.get("file") ?? "";
    if (id === "" || id.length > 100) throw new BadQuery("file");
    const limit = limitOf(query);
    const after = query.get("after");
    const before = after === undefined ? null : Number(countText(after));
    const file = config.vaults
      .map((vault) => journal.reads.file(vault, id))
      .find((found) => found !== null);
    if (file === undefined || file === null) return null;
    const found = journal.reads.versions(file.vault, id, before, limit + 1);
    const names = this.#names();
    const shown = found.slice(0, limit);
    return {
      file: id,
      vault: file.vault,
      path: file.path,
      deleted: file.deleted,
      /** What a restore names as the version the owner saw. */
      base: file.latest,
      serving: driver().phase().kind === "serving",
      versions: shown.map(({ ordinal: _, ...row }) => ({
        ...row,
        deviceName: row.device === null ? null : (names.get(row.device) ?? null),
        current: row.revision === file.latest,
      })),
      next: found.length > limit ? `${shown.at(-1)?.ordinal}` : null,
    };
  }

  /** The second copies that are still there. Their contents are not told. */
  conflicts(query: Query): unknown {
    const { reads } = this.#options.journal;
    const { rows, next } = this.#page(query, 2, (vault, place, limit) =>
      reads.conflicts(vault, place?.[1] ?? null, limit).map((row) => ({
        place: [vault, row.file] as const,
        value: {
          id: row.file,
          vault,
          path: row.path,
          copyPath: row.copyPath,
          ...this.#conflictFacts(vault, row.file),
          madeAt: row.madeAtMs,
        },
      })),
    );
    return { conflicts: rows, next };
  }

  /** The device a conflict copy came from, and the versions that keeping one side names (spec 007). */
  #conflictFacts(vault: string, copy: string): Record<string, unknown> {
    const { reads } = this.#options.journal;
    const found = reads.conflict(vault, copy);
    const device = reads.madeBy(vault, copy);
    return {
      device,
      deviceName: device === null ? null : this.nameOf(device),
      serverRevision: found?.of.latest ?? null,
      copyRevision: found?.copy.latest ?? null,
    };
  }

  /** The newest undo points of each vault. */
  undoPoints(): unknown {
    const { config, journal } = this.#options;
    return {
      undoPoints: config.vaults.flatMap((vault) =>
        journal.reads.undoPoints(vault, UNDO_POINTS).map((row) => ({
          id: row.point.undoPointId,
          vault,
          restoredTo: row.restoredToMs,
          madeAt: row.point.createdAt,
          running: row.running,
          left: row.left,
        })),
      ),
    };
  }

  settings(https: boolean): unknown {
    const { config, records, version, updates } = this.#options;
    const commands = ownerCommands(config);
    return {
      version,
      // The command that makes a backup, as it fits how this server was started.
      backup: { command: commands.backup, runsIn: commands.runsIn, withData: commands.withData },
      // Whether a newer version exists, and the commands of an update that fit this server.
      ...(updates === undefined || updates === null
        ? {}
        : { update: { ...updates.view(), ...commands } }),
      address: config.publicUrl,
      vaultsExplicit: config.vaultsExplicit === true,
      https,
      historyDays: null,
      /** Every version is kept: nothing removes one (spec 007). */
      keepsEveryVersion: true,
      deletesInOneGo: null,
      deletesInOneDay: DELETES_PER_DAY,
      defaultSet: records.setting("default-set"),
    };
  }

  pairing(query: Query): unknown {
    const state = this.#options.codes.stateOf(query.get("id") ?? "");
    if (state.kind !== "connected") return state;
    return { kind: "connected", device: state.device, deviceName: this.nameOf(state.device) };
  }

  vaults(): unknown {
    const { config, overview, records } = this.#options;
    const names = records.vaultNames();
    return {
      vaults: config.vaults.map((vault) => ({
        ...this.#once(`summary ${vault}`, () => overview.summary(vault)),
        displayName: names.get(vault) ?? vault,
      })),
    };
  }
}

/** The text, or null for bytes that are none: not UTF-8, or with a character no text has. */
export function textOf(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what it looks for
    return /[\u0000-\u0008\u000e-\u001a\u001c-\u001f]/.test(text) ? null : text;
  } catch {
    return null;
  }
}

/** What FR-105 tells of a device, without its cursor and its lineage. */
function stateOf(device: DeviceRecord): Record<string, unknown> {
  return {
    report: device.report,
    lastRejection: device.lastRejection,
    lastContactAt: device.lastContactAt,
    flags: device.flags,
  };
}
