/** What the process stores: one interface, and the real storage on one data directory. */
import {
  type CryptoPort,
  type Seq,
  toByteSize,
  toSafeCount,
  toSeq,
  type VaultId,
} from "@obsidockd/protocol";
import type {
  DeleteHold,
  DeviceStateFacts,
  DiskFindingRecord,
  OpenUpload,
  RestoreEvidencePort,
  RetentionPort,
  ServerStore,
} from "@obsidockd/server-core";
import { genesis, genesisPosition } from "@obsidockd/server-core/journal";
import {
  AdminRecords,
  ALERTS_KEPT,
  ContentDamagedError,
  ContentNotHeldError,
  FileEvidence,
  type FileRow,
  type JournalReads,
  JournalUnusableError,
  type KeyConversionAlert,
  type NameClash,
  type PathIndex,
  type RecordedAlert,
  type RuntimeRecords,
  SqliteServerStore,
  type SqliteServerStoreOptions,
  StoreIoError,
  type StoreProblem,
  type UploadRefusal,
  type VaultSummary,
  type VersionFacts,
} from "@obsidockd/server-store";
import { type DataSafety, dataSafetyOf } from "./data-safety.js";
import type { GroupingStore } from "./group-commit.js";
import { errorFields, type Logger } from "./log.js";
import { serverRules } from "./rules.js";
import { NodeCrypto } from "./runtime-ports.js";
import { KeepEverything } from "./standins.js";
import { DeviceTokens } from "./tokens.js";

/** Says whether an upload may go on, before the core sees the request. */
export interface UploadGate {
  open(command: OpenUpload): UploadRefusal | null;
  chunk(size: number): UploadRefusal | null;
  /** The device was removed. */
  forget(device: string): void;
}

/**
 * Files that got the name of an older file when the stored keys were brought to the real path rules
 * (spec 004, rule 13). Each waits for the running server to move it to a free name.
 */
export interface NameClashes {
  waiting(): readonly NameClash[];
  /** Ends a clash, and tells the owner in the same step when a word is given. */
  end(clash: NameClash, alert: KeyConversionAlert | null): void;
}

/** What the owner can be shown. */
export interface Overview {
  /** True while devices paired before a restore wait for the owner (`confirm-device-list`). */
  devicesSuspended(): boolean;
  summary(vault: VaultId): VaultSummary;
  holds(vault: VaultId): readonly (DeleteHold & { readonly path: string | null })[];
  findings(vault: VaultId): readonly DiskFindingRecord[];
  alerts(limit: number): readonly RecordedAlert[];
}

/** What the admin page is shown of the journal, read beside the write lane. */
export interface JournalView {
  readonly reads: JournalReads;
  readonly head: (vault: VaultId) => Seq;
  deviceStates(vault: VaultId): readonly DeviceStateFacts[];
  /** Another number after any commit to the journal. */
  changeMark(): number;
  disk(): { readonly guarded: boolean; readonly free: number; readonly total: number };
  holdStartedAtMs(): number | null;
  alertsBefore(before: number, limit: number): readonly RecordedAlert[];
  /** The file's versions are its own: the content, or null when it is not there any more. */
  content(version: VersionFacts): Uint8Array | null;
  /**
   * Files whose path holds the text, in any case, by path, those after a file. Null while the index of
   * the names is still being made.
   */
  search(
    vault: VaultId,
    find: string,
    after: { readonly path: string; readonly file: string } | null,
    limit: number,
  ): Promise<readonly FileRow[] | null>;
  /** The number of the oldest alert that is kept, or 0. */
  oldestAlert(): number;
  /**
   * The live files as the first sync reads them, at one position, for the undo's dry run of a first
   * sync (spec 008). A device's own preview reads `/device/files` (`JournalReads.liveFiles`).
   */
  readonly manifest?: ServerStore["readManifest"];
}

/**
 * Why the admin's account cannot be used. Its file is gone while devices or files are there, or it is
 * damaged or of a newer version.
 */
export type AdminProblem = "admin-data-missing" | "admin-data-unusable";

/** The admin's account, and what the admin page reads. */
export interface AdminStorage {
  readonly records: AdminRecords;
  readonly journal: JournalView;
}

export interface Storage {
  readonly store: ServerStore;
  /** The store's part in commits made in a group. Absent: every commit is flushed as it is made. */
  readonly grouping?: GroupingStore;
  readonly retention: RetentionPort;
  readonly evidence: RestoreEvidencePort;
  readonly crypto: CryptoPort;
  readonly tokens: DeviceTokens;
  /** Where pairing codes, the delete guard and alerts are kept. Null keeps them in memory alone. */
  readonly records: RuntimeRecords | null;
  readonly uploads: UploadGate | null;
  readonly overview: Overview | null;
  /** Null: there is no admin page. `adminProblem` then says why, when something is wrong. */
  readonly admin: AdminStorage | null;
  readonly adminProblem: AdminProblem | null;
  /** Absent where nothing is on a disk, so no stored key was ever of other rules. */
  readonly names?: NameClashes;
  /** Backup, export and the versions of the data folder. Absent where nothing is on a disk. */
  readonly data?: DataSafety;
  /** From now on what the store notices goes here, what it noticed before included. */
  watchProblems(tell: (problem: StoreProblem) => void): void;
  /** Called once, after the last effect has ended. */
  close(): void | Promise<void>;
}

export interface DiskStorageOptions
  extends Pick<
    SqliteServerStoreOptions,
    "io" | "transactionPoint" | "diskSpace" | "nowMs" | "uploadLimits"
  > {
  readonly directory: string;
  readonly log: Logger;
  /** Allows a new first start where the admin's data is gone. */
  readonly resetAdmin?: boolean;
  /** Other path rules than the server's own. Only a test of an older server gives them. */
  readonly paths?: SqliteServerStoreOptions["paths"];
}

/** Opens the data directory, puts right what a crash interrupted, and holds it for this process. */
export function openDiskStorage(options: DiskStorageOptions): Storage {
  const { directory, log, resetAdmin = false, paths = serverRules().paths, ...rest } = options;
  const problems = new Problems();
  const store = SqliteServerStore.open({
    ...rest,
    directory,
    paths,
    onProblem: (problem) => problems.add(problem),
  });
  // An update of the data folder is rare and worth a line at every level (spec 003, V4).
  for (const { database, from, to } of store.safetyCopies) {
    log.warn("data-folder-updated", { result: `${database}-${from}-to-${to}` });
  }
  const clashes = store.nameClashes().length;
  if (clashes > 0) log.warn("same-names-wait", { count: clashes });
  let evidence: FileEvidence;
  try {
    evidence = new FileEvidence(directory, store);
  } catch (cause) {
    store.close();
    throw cause;
  }
  const { records } = store;
  const used =
    records.tokens().length > 0 || store.loadBoot().vaults.some((vault) => vault.head > 0n);
  const opened = openAdmin(directory, log, used, resetAdmin);
  const admin = typeof opened === "string" ? null : opened;
  const search = new Follower(() => store.paths, log);
  const secret = store.secret();
  return {
    store: portOf(store, log),
    grouping: store,
    retention: new KeepEverything(
      (vault, hash) => store.contentHeld(vault, hash),
      () => {
        const ended = store.sweepUploads();
        const count = ended.sessions + ended.contents;
        if (count > 0) log.info("uploads-abandoned", { count });
      },
    ),
    evidence,
    crypto: new NodeCrypto(secret.key, secret.generation),
    tokens: new DeviceTokens(records),
    records,
    uploads: {
      open: (command) => store.uploadRefusal(command),
      chunk: (size) => store.chunkRefusal(size),
      forget: (device) => store.forgetUploads(device),
    },
    overview: {
      devicesSuspended: () => store.loadBoot().meta.devicesSuspendedSince !== null,
      summary: (vault) => store.summary(vault),
      holds: (vault) =>
        store.openHolds(vault).map((hold) => ({ ...hold, path: store.pathOf(vault, hold.fileId) })),
      findings: (vault) => store.openFindings(vault),
      alerts: (limit) => records.alerts(limit),
    },
    admin:
      admin === null
        ? null
        : {
            records: admin,
            journal: {
              reads: store.journal,
              head: (vault) =>
                store.loadBoot().vaults.find((known) => known.vaultId === vault)?.head ?? toSeq(0n),
              deviceStates: (vault) => store.readDeviceStates(vault),
              changeMark: () => store.changeMark(),
              disk: () => store.diskState(),
              content: (version) => {
                const { vault, hash, size } = version;
                if (!store.contentHeld(vault, hash)) return null;
                try {
                  const length = toByteSize(size);
                  return store.readContent({ vault, hash, offset: toByteSize(0), length });
                } catch (cause) {
                  // The store has told the owner of it.
                  if (cause instanceof ContentDamagedError) return null;
                  if (cause instanceof ContentNotHeldError) return null;
                  throw cause;
                }
              },
              search: async (vault, find, after, limit) => {
                if (!(await search.ready(vault))) return null;
                const found = store.paths.find(vault, find, after, limit);
                return store.journal.filesOf(
                  vault,
                  found.map((row) => row.file),
                );
              },
              holdStartedAtMs: () => store.loadBoot().meta.syncHold?.startedAt ?? null,
              manifest: (query) => store.readManifest(query),
              alertsBefore: (before, limit) => records.alertsBefore(before, limit),
              oldestAlert: () =>
                (records.alertsBefore(Number.MAX_SAFE_INTEGER, 1)[0]?.id ?? 0) - ALERTS_KEPT + 1,
            },
          },
    adminProblem: typeof opened === "string" ? opened : null,
    names: {
      waiting: () => store.nameClashes(),
      end: (clash, alert) => store.endNameClash(clash, alert),
    },
    data: dataSafetyOf(store, log, rest.nowMs),
    watchProblems: (tell) => problems.watch(tell),
    close: () => {
      search.close();
      admin?.close();
      evidence.close();
      store.close();
    },
  };
}

/**
 * The admin's data, or why it cannot be used. Sync needs nothing of it, so the server runs on without
 * the page. Where something is there to protect it is never made anew by itself: whoever could delete
 * one file and read the log would then be the admin.
 */
function openAdmin(
  directory: string,
  log: Logger,
  used: boolean,
  reset: boolean,
): AdminRecords | AdminProblem {
  const exists = AdminRecords.exists(directory);
  if (!exists && used && !reset) {
    log.error("start-without-page", { result: "admin-data-missing" });
    return "admin-data-missing";
  }
  if (reset) log.warn(exists ? "admin-reset-not-needed" : "admin-reset");
  try {
    return AdminRecords.open(directory);
  } catch (cause) {
    if (!(cause instanceof JournalUnusableError)) throw cause;
    log.error("start-without-page", { result: "admin-data-unusable", ...errorFields(cause) });
    return "admin-data-unusable";
  }
}

/** How long a search waits for the index of the names. */
const SEARCH_WAIT_MS = 4_000;

/** Lets the index of the names follow the journal, a little at a time, so nothing else waits for it. */
class Follower {
  readonly #paths: () => PathIndex;
  readonly #log: Logger;
  readonly #running = new Map<VaultId, Promise<boolean>>();
  #closed = false;

  constructor(paths: () => PathIndex, log: Logger) {
    this.#paths = paths;
    this.#log = log;
  }

  close(): void {
    this.#closed = true;
  }

  /** True once the index stands at the head. False: not in time, or it cannot. */
  async ready(vault: VaultId): Promise<boolean> {
    if (this.#closed) return false;
    let running = this.#running.get(vault);
    if (running === undefined) {
      running = this.#follow(vault).finally(() => this.#running.delete(vault));
      this.#running.set(vault, running);
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), SEARCH_WAIT_MS);
    });
    const done = await Promise.race([running, late]);
    clearTimeout(timer);
    // Committed while it ran: so little that it is taken in at once, or the next search waits for it.
    return done && !this.#closed && this.#step(vault);
  }

  async #follow(vault: VaultId): Promise<boolean> {
    while (!this.#closed) {
      if (this.#step(vault)) return true;
      if (this.#failed) return false;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return false;
  }

  #failed = false;

  #step(vault: VaultId): boolean {
    this.#failed = false;
    try {
      return this.#paths().followSome(vault);
    } catch (cause) {
      // A full disk, for one. Only searches need the index.
      this.#failed = true;
      this.#log.error("search-index-failed", errorFields(cause));
      return false;
    }
  }
}

/** Each problem is told once for each start, and never inside the store call that noticed it. */
class Problems {
  readonly #known = new Set<string>();
  #waiting: StoreProblem[] = [];
  #tell: ((problem: StoreProblem) => void) | null = null;

  add(problem: StoreProblem): void {
    const { kind, vault } = problem;
    const what = "hash" in problem ? problem.hash : problem.path;
    const name = JSON.stringify([kind, vault, what]);
    if (this.#known.has(name)) return;
    if (this.#known.size > 10_000) this.#known.clear();
    this.#known.add(name);
    this.#waiting.push(problem);
    if (this.#tell !== null) setImmediate(() => this.#flush());
  }

  watch(tell: (problem: StoreProblem) => void): void {
    this.#tell = tell;
    this.#flush();
  }

  #flush(): void {
    for (const problem of this.#waiting.splice(0)) this.#tell?.(problem);
  }
}

const DISK_FULL = new Set(["ENOSPC", "EDQUOT"]);

/**
 * The store as the core's port. Damaged content and a full disk are no reason to end the server, so
 * they are answered here in the way the device already takes as "this failed, ask again later".
 */
function portOf(store: SqliteServerStore, log: Logger): ServerStore {
  const full = (cause: unknown): boolean =>
    cause instanceof StoreIoError && DISK_FULL.has(cause.code);
  return {
    loadBoot: () => store.loadBoot(),
    readRequestFacts: (query) => store.readRequestFacts(query),
    readOpFacts: (query) => store.readOpFacts(query),
    readPage: (query) => store.readPage(query),
    readManifest: (query) => store.readManifest(query),
    readStateAt: (query) => store.readStateAt(query),
    readDeviceStates: (vault) => store.readDeviceStates(vault),
    readPending: (vault) => store.readPending(vault),
    scanDisk: (vault) => store.scanDisk(vault),
    storeContent: async (command) => {
      try {
        await store.storeContent(command);
      } catch (cause) {
        // Content of a push that found the disk full is not kept. Its operation is then answered
        // `content-missing`, and the upload that follows is refused in the way a device knows.
        const sent = command.source.kind === "bytes" && command.source.from !== undefined;
        if (!sent || !full(cause)) throw cause;
        log.error("disk-full", { vault: command.vault, device: command.source.from?.device });
      }
    },
    commit: (transaction) => store.commit(transaction),
    applyPlainFile: (step) => store.applyPlainFile(step),
    openUpload: (command) => store.openUpload(command),
    putChunk: (command) => {
      try {
        return store.putChunk(command);
      } catch (cause) {
        if (!full(cause)) throw cause;
        log.error("disk-full", { vault: command.vault, device: command.device });
        return { accepted: false, state: "open", receivedChunks: [] };
      }
    },
    readContent: (range) => {
      try {
        return store.readContent(range);
      } catch (cause) {
        // No bytes of a longer content never verify, so the device counts a failed attempt (FR-053).
        if (cause instanceof ContentDamagedError || cause instanceof ContentNotHeldError) {
          return new Uint8Array(0);
        }
        throw cause;
      }
    },
  };
}

/**
 * Opens the record of each vault that has none. It runs before the machine starts, so nothing else
 * can be committing. The core cannot commit a new epoch on a server with no vault.
 */
export async function openVaults(store: ServerStore, vaults: readonly VaultId[]): Promise<void> {
  const boot = await store.loadBoot();
  for (const vault of vaults) {
    if (boot.vaults.some((known) => known.vaultId === vault)) continue;
    const receipt = await store.commit({
      vault,
      expect: { head: toSeq(0n), files: [] },
      vaultUpdate: {
        nextSeq: toSeq(1n),
        head: toSeq(0n),
        headCheck: genesis(vault),
        entryCount: toSafeCount(0),
      },
      position: genesisPosition(vault),
    });
    if (typeof receipt === "string") throw new Error("a vault record could not be opened");
  }
}
