/**
 * The real client. It asks the server's admin API, `api/admin/`, for what the page shows, and sends
 * what the owner decides. What a server does not offer is null or "not offered", never a guess.
 *
 * Every change carries a token the server gave with an earlier answer, and a header no form can send.
 * A restore names the version, or the head, that this page showed when the owner chose.
 */
import {
  JOURNAL_ENTRY_KINDS,
  PRODUCT_NAME,
  REJECTION_CODES,
  REVISION_ORIGINS,
} from "@obsidockd/protocol";
import type { HistoryEntryFacts, HistoryFacts } from "@obsidockd/ui";
import {
  type AlertFacts,
  DELETE_HOLD_STATES,
  type DeletedFileFacts,
  type DeletedSort,
  type DeleteHoldFacts,
  type DeviceFacts,
  diskModel,
  FINDING_CATEGORIES,
  FINDING_STATES,
  type FindingFacts,
  type HealthCheckFacts,
  HOLD_REASONS,
  type RestoreResultFacts,
  type ServerFacts,
  type StorageFacts,
  type VaultFacts,
} from "@obsidockd/ui-admin";
import type {
  AdminClient,
  Answer,
  ChangeProof,
  CodeAnswer,
  CodesAnswer,
  Command,
  DeletedPage,
  FilePage,
  HistoryPage,
  KeepAnswer,
  Offer,
  PairAnswer,
  PairState,
  PasskeyAsk,
  Read,
  SecondProof,
  SelfTest,
  SetupAnswer,
  Snapshot,
} from "./client.js";
import type {
  AccountFacts,
  ActivityFacts,
  ActivityKind,
  AdminFacts,
  CommandFacts,
  ConflictFacts,
  ContentFacts,
  PasskeyFacts,
  PasskeysFacts,
  ResetCommandFacts,
  SettingFacts,
  UndoPointFacts,
  UpdateFacts,
} from "./facts.js";
import { RUNS_IN } from "./facts.js";

import { deletedPageOf, diskOf, RESTORED_AT_ONCE, restoreResultsOf, storageOf } from "./more.js";

type Json = Readonly<Record<string, unknown>>;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): readonly Json[] => (Array.isArray(v) ? v.filter(isJson) : []);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const oneOf = <T extends string>(all: readonly T[], v: unknown): T | null =>
  all.find((x) => x === v) ?? null;

/** What the server has a call for. */
const OFFERED: readonly string[] = [
  "accept-hold",
  "restore-hold",
  "confirm-restore",
  "adopt-volume",
  "confirm-device-list",
  "use-disk-version",
  "web-delete",
  "restore-file",
  "restore-version",
  "restore-vault",
  "undo-vault-restore",
  "delete-undo-point",
  "remove-device",
  "rename-device",
  "dismiss-alert",
  "bring-alert-back",
  "set-default-set",
  "pair",
  "sign-in",
  "check-for-update",
  "set-update-check",
  "dismiss-update",
  "show-update",
];

/** What only the server can say it does (spec 007). A server that says nothing of it does not. */
const SERVER_SAYS: readonly string[] = [
  "storage",
  "deleted-files",
  "keep-conflict",
  "backup-now",
  "export-vault",
  "create-vault",
  "rename-vault",
  "server-address",
];

/** The server's answers come in pages. More than this many are not asked for. */
const MOST_PAGES = 100;
const CHECK_IDS = ["disk-space", "last-backup", "https", "clock"] as const;
const CHECK_RESULTS = ["ok", "attention", "stopped", "not-checked"] as const;
const FLAGS = ["behind", "beyond-retention"] as const;
const SETUP_PROBLEMS = ["wrong", "expired", "too-many-tries", "already-used"] as const;
const ACTIVITY_KINDS: Readonly<Record<string, ActivityKind>> = {
  create: "create",
  edit: "edit",
  merge: "merge",
  "conflict-copy": "conflict-copy",
  revival: "restore",
  move: "move",
  "folder-move": "move",
  delete: "delete",
  restore: "restore",
  "server-disk": "server-disk",
};
const ORIGINS: Readonly<Record<string, string>> = {
  device: "A device",
  "server-disk": "The server folder",
  web: "The admin page",
  api: "Another app",
  restore: "A restore",
};
const LEFT_WHY: Readonly<Record<string, string>> = {
  "content-not-held": "Its content is no longer kept.",
};

/** What the plugin says it runs on, as the kind of device the page draws. */
const KIND_OF: Readonly<Record<string, "phone" | "desktop">> = {
  windows: "desktop",
  win32: "desktop",
  macos: "desktop",
  darwin: "desktop",
  linux: "desktop",
  android: "phone",
  ios: "phone",
};

function vaultNameMap(status: Json): ReadonlyMap<string, string> {
  const raw = isJson(status.vaultNames) ? status.vaultNames : {};
  const out = new Map<string, string>();
  for (const [id, name] of Object.entries(raw)) {
    if (typeof name === "string" && name.trim() !== "") out.set(id, name);
  }
  return out;
}

function deviceOf(row: Json, vaultNames: ReadonlyMap<string, string>): DeviceFacts | null {
  const device = text(row.device);
  if (device === null || row.removed === true) return null;
  const vault = text(row.vault) ?? "";
  const state = isJson(row.state) ? row.state : {};
  const report = isJson(state.report) ? state.report : null;
  return {
    state: {
      device,
      vault,
      lag: num(state.lag),
      report:
        report === null
          ? null
          : {
              queueLength: num(report.queueLength) ?? 0,
              blockedCount: num(report.blockedCount) ?? 0,
              heldCount: num(report.heldCount) ?? 0,
              missingCount: num(report.missingCount) ?? 0,
              lastErrorCode: text(report.lastErrorCode),
              protocolVersion: num(report.protocolVersion) ?? 0,
              softwareVersion: text(report.softwareVersion) ?? "",
            },
      lastRejection: oneOf(REJECTION_CODES, state.lastRejection ?? row.lastRejection),
      lastContactAt: num(state.lastContactAt),
      flags: FLAGS.filter((f) => Array.isArray(state.flags) && state.flags.includes(f)),
    },
    name: text(row.name),
    kind:
      oneOf(["phone", "tablet", "laptop", "desktop"] as const, row.platform) ??
      KIND_OF[text(row.platform) ?? ""] ??
      null,
    vaultName: vaultNames.get(vault) ?? vault,
    connectedAt: num(row.pairedAtMs),
    suspended: typeof row.suspended === "boolean" ? row.suspended : null,
    platform: text(row.platform),
    pluginVersion: text(row.pluginVersion),
    connectedAgainAs: isJson(row.connectedAgainAs)
      ? (text(row.connectedAgainAs.name) ?? "a new entry")
      : null,
  };
}

function holdOf(
  row: Json,
  names: ReadonlyMap<string, string | null>,
  vaultNames: ReadonlyMap<string, string>,
): DeleteHoldFacts | null {
  const holdId = text(row.holdId) ?? text(row.id);
  const state = oneOf(DELETE_HOLD_STATES, row.state);
  if (holdId === null || state === null) return null;
  const deviceId = text(row.deviceId) ?? "";
  const vaultId = text(row.vaultId) ?? "";
  return {
    holdId,
    state,
    deviceId,
    deviceName: names.get(deviceId) ?? null,
    vaultName: vaultNames.get(vaultId) ?? vaultId,
    path: text(row.path),
    askedAt: null,
  };
}

function findingOf(row: Json, vaultNames: ReadonlyMap<string, string>): FindingFacts | null {
  const findingId = text(row.findingId) ?? text(row.id);
  const category = oneOf(FINDING_CATEGORIES, row.category);
  const state = oneOf(FINDING_STATES, row.state);
  if (findingId === null || category === null || state === null) return null;
  const vaultId = text(row.vaultId) ?? "";
  return {
    findingId,
    category,
    state,
    path: text(row.path) ?? "a file whose name was not found",
    vaultName: vaultNames.get(vaultId) ?? vaultId,
    unavailableReason: text(row.unavailableReason),
    foundAt: num(row.foundAt) ?? Date.now(),
  };
}

function alertOf(
  row: Json,
  names: ReadonlyMap<string, string | null>,
  vaultNames: ReadonlyMap<string, string>,
): AlertFacts | null {
  const at = text(row.at);
  const id = row.id;
  if (at === null || (typeof id !== "string" && typeof id !== "number")) return null;
  const vaultId = text(row.vault);
  return {
    id: String(id),
    kind: text(row.kind) ?? "",
    vaultName: vaultId === null ? null : (vaultNames.get(vaultId) ?? vaultId),
    deviceName: names.get(text(row.device) ?? "") ?? null,
    path: text(row.path),
    cause: text(row.cause),
    edited: num(row.edited),
    created: num(row.created),
    receivedAt: Date.parse(at),
  };
}

function vaultsOf(
  status: Json,
  devices: readonly DeviceFacts[],
  holds: readonly DeleteHoldFacts[],
  vaultNames: ReadonlyMap<string, string>,
): VaultFacts[] {
  const contents = list(status.contents);
  const ids = Array.isArray(status.vaults)
    ? status.vaults.filter((v) => typeof v === "string")
    : [];
  return ids.map((id) => {
    const summary = contents.find((c) => c.vault === id) ?? {};
    const displayName = vaultNames.get(id) ?? id;
    return {
      id,
      name: displayName,
      files: num(summary.files),
      bytesUsed: num(summary.contentBytes),
      bytesLimit: null,
      historyDays: null,
      lastChangeAt: num(summary.lastChangeAt),
      closed: (num(summary.pendingPlainChanges) ?? 0) > 0,
      devices: devices.filter((d) => d.state.vault === id).length,
      devicesBehind: devices.filter((d) => d.state.vault === id && d.state.flags.length > 0).length,
      deletesWaiting: holds.filter((h) => h.vaultName === displayName && h.state === "pending")
        .length,
    };
  });
}

function checksOf(status: Json): HealthCheckFacts[] {
  return list(status.checks).flatMap((row) => {
    const id = oneOf(CHECK_IDS, row.id);
    const result = oneOf(CHECK_RESULTS, row.result);
    if (id === null || result === null) return [];
    // The numbers of the disk are the check's words.
    const disk = id === "disk-space" ? diskOf(status.disk) : null;
    return [{ id, result, found: disk === null ? text(row.found) : diskModel(disk).line }];
  });
}

function conflictOf(row: Json, vaultNames: ReadonlyMap<string, string>): ConflictFacts | null {
  const [id, path, copyPath] = [text(row.id), text(row.path), text(row.copyPath)];
  // Without the first file there is nothing to choose between.
  if (id === null || path === null || copyPath === null) return null;
  const vaultId = text(row.vault) ?? "";
  return {
    id,
    vaultName: vaultNames.get(vaultId) ?? vaultId,
    path,
    copyPath,
    deviceName: text(row.deviceName),
    madeAt: num(row.madeAt),
    text: null,
  };
}

function undoPointOf(row: Json, vaultNames: ReadonlyMap<string, string>): UndoPointFacts | null {
  const [id, madeAt] = [text(row.id), num(row.madeAt)];
  if (id === null || madeAt === null) return null;
  const vaultId = text(row.vault) ?? "";
  return {
    id,
    vaultName: vaultNames.get(vaultId) ?? vaultId,
    restoredTo: num(row.restoredTo) ?? madeAt,
    madeAt,
    // The server says that a restore runs, and does not count its files: a total of 0 says so.
    running: row.running === true ? { done: 0, total: 0 } : null,
    left: list(row.left).map((l) => ({
      path: text(l.path) ?? "a file whose name was not found",
      why: LEFT_WHY[text(l.reason) ?? ""] ?? "It was kept as it is.",
    })),
  };
}

function activityOf(row: Json): ActivityFacts | null {
  const kind = ACTIVITY_KINDS[text(row.kind) ?? ""];
  const [id, path, at] = [text(row.id), text(row.path), num(row.at)];
  if (kind === undefined || id === null || path === null || at === null) return null;
  const origin = ORIGINS[text(row.origin) ?? ""] ?? "A device";
  const by = origin === "A device" ? (text(row.deviceName) ?? origin) : origin;
  return { id, kind, by, path, at };
}

const timeOf = (v: unknown): number | null => {
  const ms = Date.parse(text(v) ?? "");
  return Number.isNaN(ms) ? null : ms;
};

function passkeyOf(row: Json): PasskeyFacts | null {
  const [id, name, address] = [num(row.id), text(row.name), text(row.address)];
  if (id === null || name === null || address === null) return null;
  return {
    id: `${id}`,
    name,
    addedAt: timeOf(row.addedAt),
    lastUsedAt: timeOf(row.lastUsedAt),
    synced: row.synced === true,
    securityKey: row.securityKey === true,
    address,
    here: row.here === true,
  };
}

function passkeysOf(value: unknown): PasskeysFacts | null {
  if (!isJson(value)) return null;
  return {
    here: value.here === true,
    address: text(value.address),
    proved: value.proved === true,
    most: num(value.most) ?? 0,
    list: known(list(value.list).map(passkeyOf)),
  };
}

function accountOf(row: Json): AccountFacts | null {
  const codes = isJson(row.recoveryCodes) ? row.recoveryCodes : null;
  const [left, total] = [num(codes?.left), num(codes?.total)];
  if (codes === null || left === null || total === null) return null;
  const app = isJson(row.authenticator) ? row.authenticator : null;
  const since = Date.parse(text(app?.since) ?? "");
  return {
    codesLeft: left,
    codesTotal: total,
    codesSaved: codes.saved === true,
    authenticator:
      app === null
        ? null
        : {
            on: app.on === true,
            since: Number.isNaN(since) ? null : since,
            proved: app.proved === true,
          },
    passkeys: passkeysOf(row.passkeys),
  };
}

/**
 * A read that is answered like this comes from nobody the server knows: not signed in (401), or over
 * a connection it takes no session from (403). Every read asks the same question the same way.
 */
const isNobody = (status: unknown): boolean => status === 401 || status === 403;

/** What a second proof is called on its way to the server. */
function secondOf(second: SecondProof | null | undefined): Json {
  if (second === null || second === undefined) return {};
  return second.kind === "authenticator"
    ? { authenticator: second.code }
    : { recoveryCode: second.code };
}

const NO_SETTINGS: SettingFacts = {
  version: null,
  address: null,
  https: null,
  historyDays: null,
  keepsEveryVersion: false,
  deletesInOneGo: null,
  deletesInOneDay: null,
  defaultSet: null,
};

/** The same shape the server reads a version by. Nothing else is ever shown as one. */
const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const version = (v: unknown): string | null =>
  typeof v === "string" && VERSION.test(v) ? v : null;

/** A command the server names: one line of plain characters, or nothing. */
const commandLine = (v: unknown): string | null =>
  typeof v === "string" && /^[\x20-\x7e]{1,200}$/.test(v) ? v : null;

function updateOf(value: unknown): UpdateFacts | null {
  if (!isJson(value)) return null;
  const current = version(value.current);
  const check = oneOf(["on", "off", "off-by-setting"] as const, value.check);
  if (current === null || check === null) return null;
  const latest = version(value.latest);
  return {
    current,
    check,
    checkedAt: timeOf(value.checkedAt),
    result: oneOf(["newer", "current", "not-reached"] as const, value.result),
    latest,
    dismissed: latest !== null && value.dismissed === true,
    runsIn: oneOf(RUNS_IN, value.runsIn) ?? "direct",
    start: commandLine(value.start),
    withData: value.withData === true,
  };
}

/** The command that makes a backup, when the server names one. */
function backupOf(value: unknown): CommandFacts | null {
  if (!isJson(value)) return null;
  const [said, runsIn] = [commandLine(value.command), oneOf(RUNS_IN, value.runsIn)];
  if (said === null || runsIn === null) return null;
  return { command: said, runsIn, withData: value.withData === true };
}

/** The command for a lost password, when the server names one. */
function resetOf(state: Json): ResetCommandFacts | null {
  const [said, runsIn] = [commandLine(state.resetCommand), oneOf(RUNS_IN, state.runsIn)];
  if (said === null || runsIn === null) return null;
  return { command: said, runsIn, withData: state.withData === true };
}

function settingsOf(row: Json): SettingFacts {
  return {
    version: text(row.version),
    address: text(row.address),
    vaultsExplicit: row.vaultsExplicit === true,
    https:
      row.https === true ? "Yes" : row.https === false ? "No, opened on the server itself" : null,
    historyDays: num(row.historyDays),
    keepsEveryVersion: row.keepsEveryVersion === true,
    deletesInOneGo: num(row.deletesInOneGo),
    deletesInOneDay: num(row.deletesInOneDay),
    defaultSet: text(row.defaultSet),
    update: updateOf(row.update),
    backup: backupOf(row.backup),
  };
}

function historyEntryOf(row: Json): HistoryEntryFacts | null {
  const revision = text(row.revision);
  const origin = oneOf(REVISION_ORIGINS, row.origin);
  if (revision === null || origin === null) return null;
  return {
    id: revision,
    kind: oneOf(JOURNAL_ENTRY_KINDS, row.kind) ?? "edit",
    origin,
    deviceName: text(row.deviceName),
    atMs: num(row.atMs),
    sizeBytes: num(row.size),
    fromPath: text(row.fromPath),
    toPath: text(row.fromPath) === null ? null : text(row.path),
    revision,
    current: row.current === true,
    contentKept: typeof row.contentKept === "boolean" ? row.contentKept : null,
  };
}

const CONTENT_KINDS = ["text", "binary", "too-large", "not-kept"] as const;

function contentOf(value: unknown): ContentFacts | null {
  if (!isJson(value)) return null;
  const kind = oneOf(CONTENT_KINDS, value.kind);
  const [path, sizeBytes] = [text(value.path), num(value.size)];
  if (kind === null || path === null || sizeBytes === null) return null;
  const words = text(value.text);
  if (kind === "text" && words === null) return null;
  return { path, sizeBytes, kind, text: kind === "text" ? words : null };
}

const from = (after: string | null): string =>
  after === null ? "" : `&after=${encodeURIComponent(after)}`;

const known = <T>(rows: readonly (T | null)[]): T[] => rows.filter((row) => row !== null);

/** What a server may tell besides the first three. Null: it does not. */
export interface MoreAnswers {
  readonly conflicts: readonly Json[] | null;
  readonly undoPoints: readonly Json[] | null;
  readonly activity: readonly Json[] | null;
  readonly settings: Json | null;
  readonly account?: Json | null;
}

const NO_MORE: MoreAnswers = { conflicts: null, undoPoints: null, activity: null, settings: null };

export function factsOf(
  status: Json,
  devicesAnswer: Json,
  attention: Json,
  more: MoreAnswers = NO_MORE,
): AdminFacts {
  const vaultNames = vaultNameMap(status);
  const devices = list(devicesAnswer.devices)
    .map((d) => deviceOf(d, vaultNames))
    .filter((d) => d !== null);
  const names = new Map(devices.map((d) => [d.state.device, d.name]));
  const holds = list(attention.holds)
    .map((h) => holdOf(h, names, vaultNames))
    .filter((h) => h !== null);
  const reason = oneOf(HOLD_REASONS, status.hold);
  const phase = oneOf(["starting", "held", "serving"] as const, status.phase) ?? "starting";
  const server: ServerFacts = {
    clock: { nowMs: Date.now(), offsetMinutes: -new Date().getTimezoneOffset() },
    appName: PRODUCT_NAME,
    phase,
    hold: reason === null ? null : { reason, startedAt: num(status.holdStartedAt) ?? 0 },
    devicesWait: status.devicesSuspended === true,
    vaults: vaultsOf(status, devices, holds, vaultNames),
    devices,
    alerts: list(attention.alerts)
      .map((a) => alertOf(a, names, vaultNames))
      .filter((a) => a !== null),
    holds,
    holdWork: {},
    findings: list(attention.findings)
      .map((f) => findingOf(f, vaultNames))
      .filter((f) => f !== null),
    checks: checksOf(status),
    severalUsers: false,
  };
  return {
    server,
    deviceStateKnown: "next" in devicesAnswer,
    conflicts:
      more.conflicts === null ? null : known(more.conflicts.map((c) => conflictOf(c, vaultNames))),
    undoPoints:
      more.undoPoints === null
        ? null
        : known(more.undoPoints.map((u) => undoPointOf(u, vaultNames))),
    activity: more.activity === null ? null : known(more.activity.map(activityOf)),
    backup: null,
    disk: diskOf(status.disk),
    settings: more.settings === null ? NO_SETTINGS : settingsOf(more.settings),
    account: (more.account ?? null) === null ? null : accountOf(more.account as Json),
  };
}

const START: Snapshot = {
  phase: "loading",
  facts: null,
  firstStart: null,
  offline: false,
  loadedAt: null,
};

export class HttpAdminClient implements AdminClient {
  readonly #base: string;
  readonly #fetch: Fetch;
  readonly #listeners = new Set<() => void>();
  #snapshot = START;
  #csrf: string | null = null;
  /** Kept only while the steps of the first start are gone through. */
  #setupCode: string | null = null;
  #inFirstStart = false;
  /** This browser signed in with a recovery code in place of the authenticator app. */
  #lostAuthenticator = false;
  #turn = 0;
  /** What the page showed, which a restore must name. */
  readonly #heads = new Map<string, string>();
  readonly #findings = new Map<
    string,
    { readonly vault: string; readonly path: string; readonly base: string }
  >();
  readonly #seen = new Map<string, { readonly vault: string; readonly base: string }>();

  /** `base` is where the page is, so it works under any path. */
  constructor(base: string, fetcher: Fetch = (url, init) => fetch(url, init)) {
    this.#base = base;
    this.#fetch = fetcher;
  }

  getSnapshot = (): Snapshot => this.#snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** When several run at once, only the newest says what the page shows. */
  async refresh(): Promise<void> {
    const mine = ++this.#turn;
    const snapshot = await this.#load(() => mine === this.#turn);
    if (snapshot !== null && mine === this.#turn) this.#set(snapshot);
  }

  /** The server's mark of what the page shows now. Null: none is known. */
  #mark: string | null = null;
  #checking = false;
  /** An older server has no mark to ask for. Then the page is loaded again from time to time alone. */
  #marks = true;

  async check(): Promise<void> {
    if (this.#checking || !this.#marks || this.#snapshot.facts === null) return;
    this.#checking = true;
    try {
      const answer = await this.#get("changes");
      if (answer === 404 || answer === 501) this.#marks = false;
      // Signed out, or a server that went away: a whole load says which, and what to show.
      if (isNobody(answer) || answer === 0) return await this.refresh();
      if (typeof answer === "number") return;
      const mark = text(answer.mark);
      if (mark !== null && mark !== this.#mark) await this.refresh();
    } finally {
      this.#checking = false;
    }
  }

  /** Null: the snapshot is already as it must be, or this is no longer the newest. */
  async #load(newest: () => boolean): Promise<Snapshot | null> {
    let health: Response;
    try {
      health = await this.#send("healthz");
    } catch {
      return this.#unanswered();
    }
    if (!health.ok) return this.#unanswered();
    const status = await this.#get("status");
    if (status === 503 && this.#locked) return { ...START, phase: "locked" };
    if (status === 404) return { ...START, phase: "not-offered" };
    if (isNobody(status)) return this.#nobody();
    if (typeof status === "number") return this.#unanswered();
    // Asked before the rest, so a change made while the rest is read gives another mark.
    const changes = await this.#get("changes");
    const mark = typeof changes === "number" ? null : text(changes.mark);
    const devices = await this.#pages("devices", "devices");
    const attention = await this.#attention();
    if ([devices, attention].some(isNobody)) return this.#nobody();
    if (typeof devices === "number" || typeof attention === "number") return this.#unanswered();
    const [conflicts, undoPoints, activity, settings, account] = await Promise.all([
      this.#pages("conflicts", "conflicts"),
      this.#get("undo-points"),
      this.#get("activity?limit=30"),
      this.#get("settings"),
      this.#get("account"),
    ]);
    const facts = factsOf(status, devices, attention, {
      conflicts: typeof conflicts === "number" ? null : list(conflicts.conflicts),
      undoPoints: typeof undoPoints === "number" ? null : list(undoPoints.undoPoints),
      activity: typeof activity === "number" ? null : list(activity.activity),
      settings: typeof settings === "number" ? null : settings,
      account: typeof account === "number" ? null : account,
    });
    if (!newest()) return null;
    this.#mark = mark;
    this.#findings.clear();
    for (const row of list(attention.findings)) {
      const id = text(row.findingId);
      const [vault, path, base] = [text(row.vaultId), text(row.path), text(row.latest)];
      if (id !== null && vault !== null && path !== null && base !== null) {
        this.#findings.set(id, { vault, path, base });
      }
    }
    this.#offers = new Set(
      Array.isArray(status.offers) ? status.offers.filter((o) => typeof o === "string") : [],
    );
    this.#conflicts.clear();
    for (const row of typeof conflicts === "number" ? [] : list(conflicts.conflicts)) {
      const [id, server, copy] = [text(row.id), text(row.serverRevision), text(row.copyRevision)];
      if (id !== null && server !== null && copy !== null)
        this.#conflicts.set(id, { server, copy });
    }
    this.#heads.clear();
    for (const row of list(status.contents)) {
      const [vault, head] = [text(row.vault), text(row.head)];
      if (vault !== null && head !== null) this.#heads.set(vault, head);
    }
    const lost = this.#lostAuthenticator && facts.account?.authenticator?.on === true;
    return {
      phase:
        facts.account?.codesSaved === false ? "save-codes" : lost ? "lost-authenticator" : "ready",
      facts,
      firstStart: null,
      offline: false,
      loadedAt: new Date().toTimeString().slice(0, 5),
    };
  }

  /** Why the admin's data cannot be used, by the newest answer. */
  #locked = false;

  /** Every page of a list, as one answer, or the status of one that is none. */
  async #pages(route: string, name: string): Promise<Json | number> {
    const rows: Json[] = [];
    let answer = await this.#get(route);
    const first = answer;
    for (let page = 1; typeof answer !== "number"; page++) {
      rows.push(...list(answer[name]));
      const next = text(answer.next);
      if (next === null || page >= MOST_PAGES) break;
      answer = await this.#get(`${route}?after=${encodeURIComponent(next)}`);
    }
    if (typeof answer === "number") return answer;
    return typeof first === "number" ? first : { ...first, [name]: rows };
  }

  /** All that waits for the owner: a decision about a part of it would be one about the wrong files. */
  async #attention(): Promise<Json | number> {
    const first = await this.#get("attention");
    if (typeof first === "number") return first;
    const all: Record<string, unknown> = { ...first };
    for (const name of ["holds", "findings"] as const) {
      const rows = [...list(first[name])];
      let next = text(first[`${name}Next`]);
      for (let page = 0; next !== null && page < MOST_PAGES; page++) {
        const more = await this.#get(`${name}?after=${encodeURIComponent(next)}`);
        if (typeof more === "number") return more;
        rows.push(...list(more.rows));
        next = text(more.next);
      }
      all[name] = rows;
    }
    return all;
  }

  /** Nobody is signed in here: there is no admin yet, or the page asks for the password. */
  async #nobody(): Promise<Snapshot> {
    const state = await this.#get("session");
    if (state === 0) return this.#unanswered();
    this.#inFirstStart = false;
    // The token belonged to a session that is over. A new one comes with the next sign-in.
    if (typeof state === "number" || state.state !== "signed-in") this.#csrf = null;
    if (typeof state === "number" || state.state !== "first-start") {
      const told = typeof state !== "number" && typeof state.passkeys === "boolean";
      const reset = typeof state === "number" ? null : resetOf(state);
      return {
        ...START,
        phase: "signed-out",
        ...(told ? { passkeysHere: state.passkeys === true } : {}),
        ...(reset === null ? {} : { reset }),
      };
    }
    const runsIn = oneOf(RUNS_IN, state.runsIn);
    return {
      ...START,
      phase: "first-start",
      firstStart: {
        command: text(state.command) ?? "",
        secure: state.secure === true,
        address: text(state.address),
        ...(runsIn === null ? {} : { runsIn, withData: state.withData === true }),
      },
    };
  }

  async #signedOut(): Promise<void> {
    this.#turn++;
    this.#set(await this.#nobody());
  }

  /** What the server said it does, by its newest answer. */
  #offers: ReadonlySet<string> = new Set();
  /** The two versions of each conflict the page shows, which keeping one side must name. */
  readonly #conflicts = new Map<string, { readonly server: string; readonly copy: string }>();

  offers(kind: Offer): boolean {
    // An older server tells nothing about passkeys, and has no call for one.
    if (kind === "passkeys") {
      const { phase, passkeysHere, facts } = this.#snapshot;
      if (phase === "signed-out") return passkeysHere !== undefined;
      return (facts?.account?.passkeys ?? null) !== null;
    }
    // An older server tells nothing about an authenticator app, and has no call for one.
    if (kind === "authenticator")
      return (this.#snapshot.facts?.account?.authenticator ?? null) !== null;
    if (kind === "keep-conflict")
      return ["keep-server", "keep-copy"].every((k) => this.#offers.has(k));
    return SERVER_SAYS.includes(kind) ? this.#offers.has(kind) : OFFERED.includes(kind);
  }

  async keepConflict(id: string, side: "file" | "copy"): Promise<KeepAnswer> {
    const seen = this.#conflicts.get(id);
    if (seen === undefined) return { kind: "refused", reason: "base-required" };
    const answer = await this.#ask(side === "file" ? "keep-server" : "keep-copy", { id, ...seen });
    if (answer === null) return { kind: "no-answer" };
    const { ok, value } = answer;
    const reason = text(value.reason) ?? text(value.error);
    if (!ok || value.kind !== "done") {
      return reason === null ? { kind: "no-answer" } : { kind: "refused", reason };
    }
    await this.refresh();
    const outcome = text(value.outcome);
    if (outcome === "delete-held") return { kind: "done", outcome: "delete-waits" };
    return { kind: "done", outcome: outcome === "committed" ? "kept" : "copy-not-deleted" };
  }

  async storage(): Promise<Read<StorageFacts>> {
    const answer = await this.#read("storage");
    return answer.kind === "ok" ? { kind: "ok", value: storageOf(answer.value) } : answer;
  }

  async deleted(
    vault: string,
    find: string,
    sort: DeletedSort,
    after: string | null,
  ): Promise<Read<DeletedPage>> {
    const route = `deleted?vault=${encodeURIComponent(vault)}&find=${encodeURIComponent(find)}&sort=${sort}${from(after)}`;
    const answer = await this.#read(route);
    return answer.kind === "ok" ? { kind: "ok", value: deletedPageOf(answer.value) } : answer;
  }

  async restoreDeleted(
    vault: string,
    files: readonly Pick<DeletedFileFacts, "id" | "base" | "path">[],
    told: (done: number) => void = () => {},
  ): Promise<readonly RestoreResultFacts[]> {
    const results: RestoreResultFacts[] = [];
    for (let at = 0; at < files.length; at += RESTORED_AT_ONCE) {
      const some = files.slice(at, at + RESTORED_AT_ONCE);
      const body = { vault, files: some.map(({ id, base }) => ({ file: id, base })) };
      const answer = await this.#ask("restore-deleted", body);
      const refused = answer === null || answer.ok ? null : text(answer.value.error);
      results.push(
        ...restoreResultsOf(
          some,
          answer?.ok === true ? answer.value : null,
          refused ?? "no-answer",
        ),
      );
      told(results.length);
    }
    if (results.some((result) => result.kind !== "not-restored")) await this.refresh();
    return results;
  }

  async act(command: Command): Promise<Answer> {
    if (!this.offers(command.kind)) return { kind: "refused", reason: "not-implemented" };
    const answer = await this.#act(command);
    if (answer.kind === "done") await this.refresh();
    return answer;
  }

  #act(command: Command): Promise<Answer> {
    switch (command.kind) {
      case "remove-device":
        return this.#post("remove-device", { device: command.target });
      case "rename-device":
        return this.#post("rename-device", { device: command.target, name: command.name });
      case "create-vault":
        return this.#post("create-vault", {
          name: command.name,
          ...(command.firstStart === true ? { firstStart: true } : {}),
        });
      case "rename-vault":
        return this.#post("rename-vault", { vault: command.target, name: command.name });
      case "dismiss-alert":
      case "bring-alert-back":
        return this.#post(command.kind, { id: Number(command.target) });
      case "set-default-set":
        return this.#post("default-set", { set: command.set });
      case "check-for-update":
        return this.#post("update-check", {});
      case "set-update-check":
        return this.#post("update-switch", { on: command.on });
      case "dismiss-update":
      case "show-update":
        return this.#post("update-dismiss", {
          version: command.target,
          dismissed: command.kind === "dismiss-update",
        });
      case "web-delete": {
        const seen = this.#findings.get(command.target);
        if (seen === undefined) {
          return Promise.resolve({ kind: "refused", reason: "base-required" });
        }
        return this.#post("web-delete", seen, ["committed", "delete-held"]);
      }
      case "restore-file": {
        const seen = this.#findings.get(command.target);
        if (seen === undefined) {
          return Promise.resolve({ kind: "refused", reason: "base-required" });
        }
        const body = { target: command.target, base: seen.base };
        // The history has this version already. The file itself is written again.
        return this.#post("restore-missing", body, ["already-present"]);
      }
      case "restore-version": {
        const seen = this.#seen.get(command.target);
        if (seen === undefined) {
          return Promise.resolve({ kind: "refused", reason: "base-required" });
        }
        const body = { action: "restore-file", target: command.target, ...seen };
        return this.#post("owner-action", body, ["committed", "revived", "conflict-copy"]);
      }
      case "restore-vault": {
        const head = this.#heads.get(command.target);
        if (head === undefined) {
          return Promise.resolve({ kind: "refused", reason: "head-required" });
        }
        return this.#post("owner-action", {
          action: command.kind,
          vault: command.target,
          to: command.to,
          head,
        });
      }
      case "backup-now":
        return this.#post("backup", {});
      case "export-vault":
        return this.#post("export", { vault: command.target });
      default:
        return this.#post("owner-action", {
          action: command.kind,
          ...("target" in command ? { target: command.target } : {}),
        });
    }
  }

  async pair(vaultId: string, again?: string): Promise<PairAnswer> {
    const server = this.#base.replace(/\/$/, "");
    const answer = await this.#ask("pair", {
      vault: vaultId,
      server,
      ...(again === undefined ? {} : { again }),
    });
    if (answer === null) return { kind: "no-answer" };
    const { value } = answer;
    if (!answer.ok) return { kind: "refused", reason: text(value.error) ?? "unknown" };
    const ends = Date.parse(text(value.expiresAt) ?? "");
    return {
      kind: "made",
      pairing: {
        id: text(value.id) ?? "",
        shortCode: text(value.shortCode) ?? "",
        link: text(value.link),
        worksForMinutes: Number.isNaN(ends) ? null : Math.floor((ends - Date.now()) / 60_000),
      },
    };
  }

  async pairState(id: string): Promise<Read<PairState>> {
    const answer = await this.#read(`pairing?id=${encodeURIComponent(id)}`);
    if (answer.kind !== "ok") return answer;
    const { value } = answer;
    if (value.kind !== "connected") {
      return { kind: "ok", value: { kind: value.kind === "waiting" ? "waiting" : "expired" } };
    }
    const deviceName = text(value.deviceName) ?? "the device";
    return { kind: "ok", value: { kind: "connected", deviceName, progress: null } };
  }

  async files(find: string, after: string | null): Promise<Read<FilePage>> {
    const answer = await this.#read(
      `files?limit=200&find=${encodeURIComponent(find)}${from(after)}`,
    );
    if (answer.kind !== "ok") return answer;
    const files = list(answer.value.files).flatMap((row) => {
      const [id, path] = [text(row.id), text(row.path)];
      if (id === null || path === null) return [];
      return [{ id, path, deleted: row.deleted === true, changedAt: num(row.changedAt) }];
    });
    return { kind: "ok", value: { files, next: text(answer.value.next) } };
  }

  async history(fileId: string, after: string | null): Promise<Read<HistoryPage>> {
    const route = `history?limit=200&file=${encodeURIComponent(fileId)}${from(after)}`;
    const answer = await this.#read(route);
    if (answer.kind !== "ok") return answer;
    const { value } = answer;
    const entries = known(list(value.versions).map(historyEntryOf));
    const [vault, base] = [text(value.vault), text(value.base)];
    if (vault !== null && base !== null) {
      for (const { revision } of entries) {
        if (revision !== null) this.#seen.set(revision, { vault, base });
      }
    }
    const next = text(value.next);
    const facts: HistoryFacts = {
      clock: { nowMs: Date.now(), offsetMinutes: -new Date().getTimezoneOffset() },
      path: text(value.path),
      deleted: value.deleted === true,
      sizeBytes: entries.find((entry) => entry.current)?.sizeBytes ?? null,
      entries,
      moreToLoad: next !== null,
      restoreOff:
        value.serving === true ? null : "Sync is paused. Nothing is restored until it goes on.",
    };
    return { kind: "ok", value: { facts, next } };
  }

  async version(revision: string): Promise<Read<ContentFacts>> {
    const answer = await this.#read(`version?revision=${encodeURIComponent(revision)}`);
    if (answer.kind !== "ok") return answer;
    const value = contentOf(answer.value);
    return value === null ? { kind: "no-answer" } : { kind: "ok", value };
  }

  async conflictContents(
    id: string,
  ): Promise<Read<{ readonly server: ContentFacts; readonly copy: ContentFacts }>> {
    const answer = await this.#read(`conflict?id=${encodeURIComponent(id)}`);
    if (answer.kind !== "ok") return answer;
    const [server, copy] = [contentOf(answer.value.server), contentOf(answer.value.copy)];
    if (server === null || copy === null) return { kind: "no-answer" };
    return { kind: "ok", value: { server, copy } };
  }

  /**
   * The server never calls an address somebody types. This page is the test: whoever reads it was
   * reached at the address it was opened at.
   */
  async selfTest(address: string): Promise<Read<SelfTest>> {
    const here = new URL(this.#base);
    const trimmed = address.trim();
    const candidate =
      trimmed === "" || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const there = URL.canParse(candidate) ? new URL(candidate) : null;
    const notReached = (cause: string): Read<SelfTest> => ({
      kind: "ok",
      value: { reached: false, cause },
    });
    if (there === null) return notReached("That is no address. It starts with https.");
    if (
      there.protocol !== "https:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(there.hostname)
    ) {
      return notReached(
        'This address starts with "http". Devices need an address that starts with https.',
      );
    }
    if (there.origin !== here.origin) {
      return notReached(
        `This page was opened at ${here.origin}. Open ${there.origin} in your browser to test it directly, or save the address below.`,
      );
    }
    try {
      const health = await this.#send("healthz");
      return health.ok
        ? { kind: "ok", value: { reached: true, cause: null } }
        : notReached("The server answered that it is stopping.");
    } catch {
      return { kind: "no-answer" };
    }
  }

  async signIn(password: string, second: SecondProof | null = null): Promise<Answer> {
    if (this.#inFirstStart) {
      // The steps of the first start are done, and the first of them signed in.
      this.#inFirstStart = false;
      await this.refresh();
      return { kind: "done" };
    }
    const answer = await this.#post("sign-in", { password, ...secondOf(second) });
    if (answer.kind === "done") {
      this.#lostAuthenticator = second?.kind === "recovery-code";
      await this.refresh();
    }
    return answer;
  }

  async signOut(everywhere: boolean): Promise<Answer> {
    const answer = await this.#post(everywhere ? "sign-out-everywhere" : "sign-out", {});
    if (answer.kind === "done") {
      this.#csrf = null;
      this.#lostAuthenticator = false;
      await this.#signedOut();
    }
    return answer;
  }

  changePassword(current: string, password: string): Promise<Answer> {
    return this.#post("password", { current, password });
  }

  async newRecoveryCodes(password: string | null): Promise<CodesAnswer> {
    if (password !== null) {
      const proved = await this.#post("reauth", { password });
      if (proved.kind !== "done") return proved;
    }
    const answer = await this.#ask("recovery-codes", {});
    if (answer === null) return { kind: "no-answer" };
    const { value } = answer;
    const codes = Array.isArray(value.codes)
      ? value.codes.filter((code) => typeof code === "string")
      : [];
    if (!answer.ok) return { kind: "refused", reason: text(value.error) ?? "unknown" };
    if (codes.length === 0) return { kind: "no-answer" };
    return { kind: "made", codes };
  }

  async confirmRecoveryCodes(code: string): Promise<Answer> {
    const answer = await this.#post("recovery-codes-saved", { code });
    if (answer.kind === "done") await this.refresh();
    return answer;
  }

  async recover(
    code: string,
    password: string,
    authenticator: string | null = null,
  ): Promise<Answer> {
    const body = { code, password, ...(authenticator === null ? {} : { authenticator }) };
    const answer = await this.#post("recover", body);
    if (answer.kind === "done") await this.refresh();
    return answer;
  }

  /** The password first, when it was typed: the server then takes the change that follows. */
  async #proved(password: string | null): Promise<Answer> {
    return password === null ? { kind: "done" } : this.#post("reauth", { password });
  }

  async setUpAuthenticator(proof: ChangeProof): Promise<SetupAnswer> {
    const proved = await this.#proved(proof.password);
    if (proved.kind !== "done") return proved;
    const answer = await this.#ask("authenticator-setup", secondOf(proof.second));
    if (answer === null) return { kind: "no-answer" };
    const { value } = answer;
    if (!answer.ok) return this.#refusal(value);
    const [key, link, name] = [text(value.key), text(value.link), text(value.name)];
    if (key === null || link === null || name === null) return { kind: "no-answer" };
    // A recovery code may have been used up, and the second proof is fresh now.
    void this.refresh();
    return { kind: "made", setup: { key, link, name } };
  }

  async turnOnAuthenticator(code: string, password: string | null): Promise<Answer> {
    const proved = await this.#proved(password);
    if (proved.kind !== "done") return proved;
    const answer = await this.#post("authenticator-on", { authenticator: code });
    if (answer.kind === "done") await this.refresh();
    return answer;
  }

  async turnOffAuthenticator(proof: ChangeProof): Promise<Answer> {
    const proved = await this.#proved(proof.password);
    if (proved.kind !== "done") return proved;
    const answer = await this.#post("authenticator-off", secondOf(proof.second));
    if (answer.kind === "done") await this.refresh();
    return answer;
  }

  settleLostAuthenticator(): void {
    this.#lostAuthenticator = false;
    if (this.#snapshot.phase === "lost-authenticator") {
      this.#set({ ...this.#snapshot, phase: "ready" });
    }
  }

  /** The answer of a route that hands out what a browser needs for a passkey. */
  async #passkeyOptions(route: string, body: Json): Promise<PasskeyAsk> {
    const answer = await this.#ask(route, body);
    if (answer === null) return { kind: "no-answer" };
    if (!answer.ok) return this.#refusal(answer.value);
    const { options } = answer.value;
    return isJson(options) ? { kind: "asked", options } : { kind: "no-answer" };
  }

  askPasskey(): Promise<PasskeyAsk> {
    const signedOut = this.#snapshot.phase === "signed-out";
    return this.#passkeyOptions(signedOut ? "passkey-ask" : "passkey-again", {});
  }

  async signInWithPasskey(passkey: unknown): Promise<Answer> {
    const answer = await this.#post("passkey-sign-in", { passkey: passkey as Json });
    if (answer.kind === "done") {
      this.#lostAuthenticator = false;
      await this.refresh();
    }
    return answer;
  }

  async proveWithPasskey(passkey: unknown): Promise<Answer> {
    const answer = await this.#post("reauth", { passkey: passkey as Json });
    if (answer.kind === "done") void this.refresh();
    return answer;
  }

  async setUpPasskey(proof: ChangeProof): Promise<PasskeyAsk> {
    const proved = await this.#proved(proof.password);
    if (proved.kind !== "done") return proved;
    const answer = await this.#passkeyOptions("passkey-setup", secondOf(proof.second));
    // A recovery code may have been used up, and the second proof is fresh now.
    if (answer.kind === "asked") void this.refresh();
    return answer;
  }

  async addPasskey(passkey: unknown, name: string): Promise<Answer> {
    const answer = await this.#post("passkey-add", { passkey: passkey as Json, name });
    if (answer.kind === "done") await this.refresh();
    return answer;
  }

  async renamePasskey(id: string, name: string): Promise<Answer> {
    const answer = await this.#post("passkey-rename", { id: Number(id), name });
    if (answer.kind === "done") await this.refresh();
    return answer;
  }

  async removePasskey(id: string, proof: ChangeProof): Promise<Answer> {
    const proved = await this.#proved(proof.password);
    if (proved.kind !== "done") return proved;
    const answer = await this.#post("passkey-remove", {
      id: Number(id),
      ...secondOf(proof.second),
    });
    if (answer.kind === "done") await this.refresh();
    return answer;
  }

  async setPasswordByPasskey(password: string): Promise<Answer> {
    const answer = await this.#post("passkey-password", { password });
    if (answer.kind === "done") await this.refresh();
    return answer;
  }

  #refusal(value: Json): Exclude<Answer, { kind: "done" }> {
    const reason = text(value.reason) ?? text(value.error);
    if (reason === null) return { kind: "no-answer" };
    const serverTime = Date.parse(text(value.serverTime) ?? "");
    return { kind: "refused", reason, ...(Number.isNaN(serverTime) ? {} : { serverTime }) };
  }

  async resetWithServerCode(code: string, password: string): Promise<Answer> {
    const answer = await this.#post("reset", { code, password });
    if (answer.kind === "done") await this.refresh();
    return answer;
  }

  async checkCode(code: string): Promise<CodeAnswer> {
    this.#setupCode = code;
    // Nothing secret goes over a connection anybody can read. The next step says so.
    if (this.#snapshot.firstStart?.secure === false) return { kind: "ok" };
    const answer = await this.#post("setup-check", { code });
    if (answer.kind === "done") return { kind: "ok" };
    if (answer.kind === "no-answer") return answer;
    const reason = answer.reason === "rate-limited" ? "too-many-tries" : answer.reason;
    const problem = oneOf(SETUP_PROBLEMS, reason);
    return problem === null ? { kind: "no-answer" } : { kind: "problem", problem };
  }

  async createAdmin(password: string, address: string | null = null): Promise<Answer> {
    const answer = await this.#post("setup", {
      code: this.#setupCode ?? "",
      password,
      ...(address === null || address.trim() === "" ? {} : { address }),
    });
    if (answer.kind !== "done") return answer;
    this.#setupCode = null;
    this.#inFirstStart = true;
    await this.refresh();
    return answer;
  }

  async setServerAddress(address: string | null, proof: ChangeProof): Promise<Answer> {
    const proved = await this.#proved(proof.password);
    if (proved.kind !== "done") return proved;
    const answer = await this.#post("server-address", { address, ...secondOf(proof.second) });
    if (answer.kind === "done") await this.refresh();
    return answer;
  }

  async #send(route: string, init: RequestInit = {}): Promise<Response> {
    const headers: Record<string, string> =
      init.method === "POST"
        ? {
            "content-type": "application/json",
            "x-requested-with": "itsyncs-admin",
            ...(this.#csrf === null ? {} : { "x-csrf-token": this.#csrf }),
          }
        : { accept: "application/json" };
    const answer = await this.#fetch(new URL(route, this.#base).href, {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      ...init,
      headers,
    });
    this.#csrf = answer.headers.get("x-csrf-token") ?? this.#csrf;
    return answer;
  }

  /** The body, or the status of an answer that is none. 0: nobody answered. */
  async #get(route: string): Promise<Json | number> {
    try {
      const answer = await this.#send(`api/admin/${route}`);
      const value: unknown = await answer.json().catch(() => null);
      this.#locked = isJson(value) && /^admin-data-/.test(text(value.error) ?? "");
      if (!answer.ok) return answer.status;
      return isJson(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  async #read(route: string): Promise<Read<Json>> {
    const answer = await this.#get(route);
    if (typeof answer !== "number") return { kind: "ok", value: answer };
    if (isNobody(answer)) await this.#signedOut();
    return { kind: answer === 404 || answer === 501 ? "not-offered" : "no-answer" };
  }

  /** Null: nobody answered, or nobody can read what. */
  async #ask(
    route: string,
    body: Json,
    again = true,
  ): Promise<{ readonly ok: boolean; readonly value: Json } | null> {
    try {
      const answer = await this.#send(`api/admin/${route}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      const value: unknown = await answer.json().catch(() => null);
      if (!isJson(value)) return null;
      // Refused before anything was done, so it can be asked again with the new token.
      if (again && answer.status === 403 && value.error === "csrf") {
        return this.#ask(route, body, false);
      }
      // Only 401 here. A change that is refused with 403 says why (a wrong code, a password that
      // is asked again), and whoever sent it is still signed in.
      if (answer.status === 401) await this.#signedOut();
      return { ok: answer.ok, value };
    } catch {
      return null;
    }
  }

  /** `outcomes` are those in which what was asked for was done. Any other changed nothing. */
  async #post(route: string, body: Json, outcomes: readonly string[] = []): Promise<Answer> {
    const answer = await this.#ask(route, body);
    if (answer === null) return { kind: "no-answer" };
    const { ok, value } = answer;
    const outcome = text(value.outcome);
    if (ok && outcome !== null && outcomes.length > 0 && !outcomes.includes(outcome)) {
      return { kind: "refused", reason: "not-committed" };
    }
    if (ok && value.kind !== "refused") return { kind: "done" };
    return this.#refusal(value);
  }

  #unanswered(): Snapshot {
    return this.#snapshot.facts === null
      ? { ...START, phase: "failed", offline: true }
      : { ...this.#snapshot, offline: true };
  }

  #set(snapshot: Snapshot): void {
    const { firstStart } = this.#snapshot;
    const signedIn = ["ready", "save-codes", "lost-authenticator"].includes(snapshot.phase);
    // The steps of the first start go on until the last one, with the facts already there.
    this.#snapshot =
      this.#inFirstStart && signedIn ? { ...snapshot, phase: "first-start", firstStart } : snapshot;
    for (const listener of this.#listeners) listener();
  }
}
