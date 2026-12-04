/**
 * A device for tests: the real device machine in the real host, over the fake Obsidian and the
 * in-memory store. It can be unloaded cleanly, killed at any moment, and started again from what
 * was durable.
 */
import type { DeviceConfig, DeviceInput } from "@obsidockd/device-core";
import {
  type DeviceStoreDisk,
  emptyDeviceTables,
  InMemoryDeviceIdentity,
  InMemoryDeviceStore,
  RecordingHeldItemChoices,
  RecordingStatusSink,
  ScriptedDeviceCapabilities,
} from "@obsidockd/device-core/testing";
import {
  DEFAULT_ASSUMPTIONS,
  type DeviceMachine,
  type DiskFull,
  type HostClock,
  type HostPlatform,
  type HttpPort,
  HttpSyncClient,
  type ObsidianAssumptions,
  PluginHost,
  platformCapabilities,
  type RememberedHash,
  type StopReason,
} from "@obsidockd/plugin-host";
import {
  type FakeClock,
  FakeLock,
  type FakeVaultBehaviour,
  FakeVaultIo,
  NfcPathPolicy,
  RecordingLog,
  RecordingNotices,
  seededRandom,
} from "@obsidockd/plugin-host/testing";
import {
  type DeviceId,
  type DeviceStore,
  defaultVersionRegistry,
  type MergePolicy,
  type PathPolicy,
  sha256ContentHash,
} from "@obsidockd/protocol";
import { RevisionSuffixCopyPath, ScriptedMergePolicy } from "@obsidockd/protocol/testing";
import { CHUNK_SIZE, type TestServer, VAULT } from "./test-server.js";

export const BASE_URL = "https://sync.example.test";

export interface TestDeviceOptions {
  readonly behaviour?: Partial<FakeVaultBehaviour>;
  readonly assumptions?: Partial<ObsidianAssumptions>;
  readonly platform?: HostPlatform;
  readonly machine?: DeviceMachine;
  readonly merge?: MergePolicy;
  /** Whether the hint socket is connected. Defaults to true. */
  readonly live?: boolean;
  /** Wraps the store each start opens. */
  readonly wrapStore?: (store: InMemoryDeviceStore) => DeviceStore;
  /** Another store in place of the in-memory one. */
  readonly storage?: TestStorage;
  /** The free space the host is told, as the browser guesses it. */
  readonly freeSpace?: () => number | null;
  /** The path rules of the next start, in place of the double's. */
  readonly paths?: () => PathPolicy;
  /** The vault's own folder, as the platform names it. */
  readonly root?: string;
}

/** The durable store of a device. It outlives every run of the app. */
export interface TestStorage {
  open(): Promise<DeviceStore>;
  close(store: DeviceStore): Promise<void>;
  /** The app dies. */
  kill(): void;
}

const NEVER = new Promise<never>(() => {});

/** The clock of one run of the app: what a dead app had asked for never happens. */
class RunClock implements HostClock {
  readonly #clock: FakeClock;
  alive = true;
  readonly live = new Set<unknown>();

  constructor(clock: FakeClock) {
    this.#clock = clock;
  }

  nowMs(): number {
    return this.#clock.nowMs();
  }

  wallMs(): number {
    return this.#clock.wallMs();
  }

  setTimer(run: () => void, delayMs: number): unknown {
    const handle = this.#clock.setTimer(() => {
      this.live.delete(handle);
      if (this.alive) run();
    }, delayMs);
    this.live.add(handle);
    return handle;
  }

  clearTimer(handle: unknown): void {
    this.live.delete(handle);
    this.#clock.clearTimer(handle);
  }
}

export class TestDevice {
  readonly name: DeviceId;
  readonly server: TestServer;
  readonly clock: FakeClock;
  readonly options: TestDeviceOptions;
  io: FakeVaultIo;
  readonly storeDisk: DeviceStoreDisk = { tables: emptyDeviceTables() };
  store: InMemoryDeviceStore;
  readonly identity = new InMemoryDeviceIdentity({ user: "user", vault: VAULT });
  readonly capabilities = new ScriptedDeviceCapabilities();
  status = new RecordingStatusSink();
  readonly choices = new RecordingHeldItemChoices();
  readonly log = new RecordingLog();
  readonly notices = new RecordingNotices();
  readonly lock = new FakeLock();
  hashes: readonly RememberedHash[] = [];
  readonly stopped: StopReason[] = [];
  /** What the host said about a full disk, in order. */
  readonly full: (DiskFull | null)[] = [];
  /** Whether the host says that sync is stalled, as it said last. A dead app says nothing. */
  stalled = false;
  /** Every input the running machine was given. */
  readonly inputs: DeviceInput[] = [];
  host: PluginHost | null = null;
  #run: { alive: boolean; clock: RunClock } | null = null;
  #closeLive: () => void = () => {};
  #seed: number;

  constructor(server: TestServer, name: DeviceId, options: TestDeviceOptions = {}) {
    this.name = name;
    this.server = server;
    this.clock = server.clock;
    this.options = options;
    this.io = new FakeVaultIo(this.clock, options.behaviour);
    this.store = new InMemoryDeviceStore(this.storeDisk);
    this.identity.pair(server.tokenFor(name));
    this.#seed = sha256ContentHash(new TextEncoder().encode(name)).charCodeAt(10);
  }

  /** The app starts, and the plugin with it. */
  start(machine: DeviceMachine | undefined = this.options.machine): PluginHost {
    const clock = new RunClock(this.clock);
    const run = { alive: true, clock };
    this.#run = run;
    const { io } = this;
    const { storage, freeSpace } = this.options;
    const assumptions = { ...DEFAULT_ASSUMPTIONS, ...this.options.assumptions };
    const paths = this.options.paths?.() ?? new NfcPathPolicy();
    const alive = <T>(value: T): T | Promise<never> => (run.alive ? value : NEVER);
    const platform = platformCapabilities({
      platform: this.options.platform ?? "linux",
      root: this.options.root ?? null,
      paths,
      fileLimit: assumptions.fileLimit,
    });
    const config: DeviceConfig & { vault: string } = {
      paths,
      conflictCopyPaths: new RevisionSuffixCopyPath(),
      versions: defaultVersionRegistry(),
      vault: VAULT,
      chunkSize: CHUNK_SIZE,
      capabilities: platform,
    };
    const http = this.server.http(this.name);
    const guarded: HttpPort = {
      post: (url, headers, body) => {
        const call = http.post(url, headers, body);
        return {
          answer: call.answer.then(
            (answer) => alive(answer),
            (error) => (run.alive ? Promise.reject(error) : NEVER),
          ),
          abandon: () => call.abandon(),
        };
      },
    };
    const host: PluginHost = new PluginHost({
      config,
      io,
      network: new HttpSyncClient({
        http: guarded,
        baseUrl: BASE_URL,
        log: this.log,
        notices: { tooLargeForServer: () => {} },
        maxOpenRequests: assumptions.maxOpenRequests,
        forgetOpenRequestMs: assumptions.forgetOpenRequestMs,
        clock,
      }),
      ports: {
        openStore: async () => {
          if (!run.alive) return NEVER;
          if (storage !== undefined) return storage.open();
          this.store = this.store.crash();
          return this.options.wrapStore?.(this.store) ?? this.store;
        },
        ...(storage === undefined
          ? {}
          : {
              closeStore: (store: DeviceStore) => (run.alive ? storage.close(store) : NEVER),
            }),
        ...(freeSpace === undefined ? {} : { freeSpace }),
        hasher: { hash: async (bytes) => alive(sha256ContentHash(bytes)) },
        capabilities: this.capabilities,
        merge: this.options.merge ?? new ScriptedMergePolicy(),
        choices: this.choices,
        status: this.status,
        identity: this.identity,
      },
      clock,
      random: seededRandom(++this.#seed * 7919 + this.name.charCodeAt(0)),
      log: this.log,
      notices: this.notices,
      guard: this.lock.guard(),
      hashCache: {
        load: () => this.hashes,
        save: (entries) => {
          if (run.alive) this.hashes = entries;
        },
      },
      assumptions,
      onStopped: (reason) => this.stopped.push(reason),
      onDiskFull: (full) => this.full.push(full),
      onStalled: (stalled) => {
        if (run.alive) this.stalled = stalled;
      },
      ...(machine === undefined ? {} : { machine }),
      ...(this.options.live === false
        ? {}
        : {
            hints: {
              baseUrl: BASE_URL,
              socket: (_url, handlers) => {
                this.#closeLive = this.server.openLive(this.name, (text) => {
                  if (run.alive) handlers.message(text);
                });
                const opening = clock.setTimer(() => handlers.opened(), 1);
                return {
                  send: () => {},
                  close: () => {
                    clock.clearTimer(opening);
                    this.#closeLive();
                  },
                };
              },
            },
          }),
    });
    this.host = host;
    void host.start();
    return host;
  }

  /** The app dies. Nothing it had asked for happens any more. */
  kill(): void {
    const run = this.#run;
    if (run === null) return;
    run.alive = false;
    run.clock.alive = false;
    this.stalled = false;
    this.#run = null;
    this.#closeLive();
    this.options.storage?.kill();
    this.lock.guard();
    this.io = this.io.reopen();
    // A dead holder loses its lock (X7-D).
    (this as { lock: FakeLock }).lock = new FakeLock();
    this.host = null;
  }

  async unload(): Promise<void> {
    const { host } = this;
    if (host === null) return;
    await host.unload();
    this.host = null;
  }

  /** Timers the running host still holds. */
  get timers(): number {
    return this.#run?.clock.live.size ?? 0;
  }

  files(): Record<string, string> {
    return this.io.snapshot();
  }
}
