/** One paired device that syncs: the host with every port filled in, and what the interface shows. */
import type { AppState, UserChoice } from "@obsidockd/device-core";
import {
  DEFAULT_ASSUMPTIONS,
  type DiskFull,
  HttpSyncClient,
  type ObsidianAssumptions,
  PHONE_ASSUMPTIONS,
  PluginHost,
  platformCapabilities,
  requestUrlHttp,
  type StopReason,
  type WithheldReason,
  webCryptoHasher,
  webLocksGuard,
} from "@obsidockd/plugin-host";
import { openPluginStore, type PluginStore, requireStore, roomLeft } from "@obsidockd/plugin-store";
import {
  type DeviceStore,
  defaultVersionRegistry,
  type MergeInput,
  type MergePolicy,
  type MergeResult,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  ConflictCopyPaths,
  localOnly,
  NoteMerge,
  utf8Text,
  VaultPaths,
} from "@obsidockd/sync-rules";
import type { CoreStatus } from "@obsidockd/ui";
import type { DeviceRecord } from "./device-record.js";
import type { PluginEnvironment } from "./environment.js";
import { isGuardFile, type VaultGate } from "./guard.js";
import { hashMemory } from "./hash-memory.js";
import type { LogBook } from "./log-book.js";
import { NetworkWatch, type ServerWord, StoreWatch } from "./watch.js";

/**
 * What stays on this device and is never sent (specs/004-path-rules, rule 10): Obsidian's settings
 * folder under whatever name the person gave it, its trash, every hidden name, the files a system or
 * an office program writes by itself, and the note that marks the test vault.
 */
export function staysHere(path: VaultPath, settingsFolder?: string, testVault = true): boolean {
  if (testVault && isGuardFile(path)) return true;
  return localOnly(path, settingsFolder === undefined ? {} : { settingsFolder }) !== null;
}

/** What a merge combined, kept in memory only, so it can be shown. */
export interface SeenMerge {
  readonly path: string;
  readonly device: string;
  readonly merged: string;
}

const SEEN_MERGES = 20;
const SMALLEST_CHUNK = 65_536;
const LARGEST_CHUNK = 1024 * 1024;

export interface RuntimeEvents {
  changed(): void;
  status(status: CoreStatus): void;
  coreSaid(code: string, path: string | null, file: string | null, reason: string | null): void;
  serverSaid(word: ServerWord): void;
  withheld(path: string, reason: WithheldReason): void;
  recovered(path: string): void;
  tooLargeForServer(): void;
  choiceAsked(): void;
  stopped(reason: StopReason): void;
}

export interface RuntimeOptions {
  readonly env: PluginEnvironment;
  readonly record: DeviceRecord;
  readonly guard: VaultGate;
  /** False in a release build, where no note marks the vault and none is kept back. */
  readonly testVault?: boolean;
  readonly log: LogBook;
  readonly events: RuntimeEvents;
  readonly assumptions?: Partial<ObsidianAssumptions>;
  /**
   * The largest file the person lets this device download, or null for no limit. Absent: the
   * platform's. It is never above what the platform can read: a larger one is the platform's.
   */
  readonly sizeLimit?: number | null;
  /** The folders this device skips, as they are kept now. */
  readonly skipped: () => readonly string[];
}

export class SyncRuntime {
  readonly record: DeviceRecord;
  readonly host: PluginHost;
  readonly lists: StoreWatch;
  readonly network: NetworkWatch;
  readonly merges: SeenMerge[] = [];
  status: CoreStatus | null = null;
  diskFull: DiskFull | null = null;
  /** Sync says "syncing" and has nothing under way that could end it (the host's `onStalled`). */
  stalled = false;
  readonly sizeLimit: number | null;
  /** The largest file this platform reads at all. No choice of the person goes above it. */
  readonly ceiling: number | null;

  constructor(options: RuntimeOptions) {
    const { env, record, guard, log, events } = options;
    this.record = record;
    const assumptions: ObsidianAssumptions = {
      ...(env.phone ? PHONE_ASSUMPTIONS : DEFAULT_ASSUMPTIONS),
      ...options.assumptions,
    };
    const ceiling = assumptions.fileLimit;
    this.ceiling = ceiling;
    const chosen = options.sizeLimit;
    // What is downloaded follows the person's choice; what is read here stays the platform's.
    this.sizeLimit =
      chosen === undefined
        ? ceiling
        : ceiling === null
          ? chosen
          : chosen === null
            ? ceiling
            : Math.min(chosen, ceiling);
    const paths = new VaultPaths((path) =>
      staysHere(path, env.settingsFolder, options.testVault !== false),
    );
    const clock = {
      nowMs: () => env.monotonicMs(),
      wallMs: () => env.nowMs(),
      setTimer: (run: () => void, delayMs: number) => env.setTimer(run, delayMs),
      clearTimer: (handle: unknown) => env.clearTimer(handle),
    };
    this.lists = new StoreWatch(() => events.changed());
    this.network = new NetworkWatch({
      nowMs: () => env.nowMs(),
      pathOf: (file) => this.lists.pathOf(file),
      say: (word) => events.serverSaid(word),
      changed: () => events.changed(),
    });
    const stores = new Map<DeviceStore, PluginStore>();
    const chunk = record.chunkSize ?? SMALLEST_CHUNK;
    this.host = new PluginHost({
      config: {
        paths,
        conflictCopyPaths: new ConflictCopyPaths(),
        versions: defaultVersionRegistry(),
        vault: record.vault as VaultId,
        chunkSize: Math.min(LARGEST_CHUNK, Math.max(SMALLEST_CHUNK, chunk)),
        softwareVersion: env.pluginVersion,
        // Small files travel in batches where the server says it can take them; with a server
        // that says nothing of it, each goes alone as before.
        batching: true,
        capabilities: platformCapabilities({
          platform: env.platform,
          root: env.vaultFolder ?? null,
          paths,
          fileLimit: this.sizeLimit,
        }),
      },
      io: env.vaultIo(guard),
      network: this.network.watched(
        new HttpSyncClient({
          http: requestUrlHttp(env.request),
          baseUrl: record.address,
          log,
          notices: {
            tooLargeForServer: () => events.tooLargeForServer(),
            turnedDown: (word) => this.network.heard(word),
          },
          maxOpenRequests: assumptions.maxOpenRequests,
          forgetOpenRequestMs: assumptions.forgetOpenRequestMs,
          clock,
        }),
      ),
      hints: { baseUrl: record.address, socket: env.socket },
      ports: {
        openStore: async () => {
          const store = requireStore(
            await openPluginStore({
              vaultId: record.storeId,
              environment: {
                indexedDB: env.indexedDB,
                locks: env.locks,
                storage: env.storageManager,
                now: () => env.nowMs(),
                every: (ms, run) => env.every(ms, run),
                random: (count) => {
                  const bytes = new Uint8Array(count);
                  env.fill(bytes);
                  return bytes;
                },
              },
            }),
          );
          void store.persistence().then((kept) => {
            log.write("storage-kept", { granted: kept?.granted === true });
          });
          const watched = this.lists.watched(store);
          stores.set(watched, store);
          return watched;
        },
        closeStore: async (watched) => {
          const store = stores.get(watched);
          stores.delete(watched);
          await store?.close();
        },
        freeSpace: () => roomLeft(env.storageManager),
        hasher: webCryptoHasher((algorithm, bytes) => env.digest(algorithm, bytes)),
        // The rule as it is kept now: the person's change is kept before the core is told of it.
        capabilities: {
          selectiveSyncRules: () => ({ excludedFolders: options.skipped() as VaultPath[] }),
        },
        merge: this.#merging(new NoteMerge()),
        choices: {
          requestChoice: () => events.choiceAsked(),
          requestBulkChoice: () => events.choiceAsked(),
        },
        status: {
          status: (state, detail) => {
            this.status = { state, detail };
            events.status(this.status);
          },
          notify: (code, detail) => events.coreSaid(code, detail.path, detail.file, detail.reason),
        },
        identity: { token: () => record.token },
      },
      clock,
      random: { fill: (bytes) => env.fill(bytes) },
      log,
      notices: {
        withheld: (path, reason) => events.withheld(path, reason),
        recovered: (path) => events.recovered(path),
      },
      // Not the store's own lock: the host holds this one for as long as it runs.
      guard: webLocksGuard(env.locks ?? undefined, `obsidockd-run-${record.storeId}`),
      hashCache: hashMemory(env.indexedDB, record.storeId),
      assumptions,
      onStopped: (reason) => events.stopped(reason),
      onDiskFull: (full) => {
        this.diskFull = full;
        events.changed();
      },
      onStalled: (stalled) => {
        this.stalled = stalled;
        events.changed();
      },
    });
  }

  start(): Promise<StopReason | null> {
    return this.host.start();
  }

  stop(): Promise<void> {
    return this.host.unload();
  }

  appState(state: AppState): void {
    this.host.appState(state);
  }

  syncNow(): void {
    if (this.diskFull !== null) this.host.retryNow();
    else this.host.appState("returned-to-app");
  }

  choose(choice: UserChoice): boolean {
    return this.host.userChoice(choice);
  }

  /**
   * The skipped folders changed, and are kept. The core reads them again before its next write, offer
   * or upload, a check of all files included (FR-066), and a change of them deletes nothing (FR-045).
   */
  rulesChanged(): void {
    this.host.selectiveSyncChanged();
  }

  #merging(policy: MergePolicy): MergePolicy {
    return {
      id: policy.id,
      mergeability: (path) => policy.mergeability(path),
      validate: (input) => policy.validate(input),
      merge: async (input: MergeInput): Promise<MergeResult> => {
        const result = await policy.merge(input);
        if (result.kind === "merged") {
          const device = utf8Text(input.device);
          const merged = utf8Text(result.content);
          if (device !== null && merged !== null) {
            this.merges.unshift({ path: input.path, device, merged });
            this.merges.length = Math.min(this.merges.length, SEEN_MERGES);
          }
        }
        return result;
      },
    };
  }
}
