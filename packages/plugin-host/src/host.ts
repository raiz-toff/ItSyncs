/**
 * The host: everything of the plugin that is not Obsidian's and not user interface, put together.
 *
 * `start` is called once the layout is ready, because Obsidian raises a create event for every
 * existing file while the vault loads. `unload` ends every timer, socket and subscription at once,
 * and resolves when the last change in flight has settled. Only then is the lock released, so a
 * plugin loaded again never runs beside its earlier self.
 */
import type { AppState, DeviceConfig, UserChoice } from "@obsidockd/device-core";
import {
  type ContentHash,
  type ContentHasher,
  contentHashFromDigest,
  type VaultPath,
} from "@obsidockd/protocol";
import { DEFAULT_ASSUMPTIONS, type ObsidianAssumptions } from "./assumptions.js";
import type { DiskFull } from "./disk-full.js";
import { DeviceDriver, type DeviceMachine } from "./driver.js";
import type { SyncNetwork } from "./net/client.js";
import { HintChannel, type SocketFactory } from "./net/hints.js";
import type {
  DevicePorts,
  HostClock,
  HostLog,
  HostRandom,
  RunGuard,
  StopReason,
  VaultNotices,
} from "./ports.js";
import { VaultAdapter } from "./vault/adapter.js";
import type { HashCacheStorage } from "./vault/hash-cache.js";
import { Intake } from "./vault/intake.js";
import type { VaultIo } from "./vault/io.js";

export interface PluginHostOptions {
  /** `paths`, `conflictCopyPaths`, `versions`, `capabilities` and the vault this token is for. */
  readonly config: DeviceConfig & { readonly vault: string };
  readonly io: VaultIo;
  readonly ports: DevicePorts;
  readonly network: SyncNetwork;
  /** The hint socket. Without it the periodic pull brings every change. */
  readonly hints?: { readonly socket: SocketFactory; readonly baseUrl: string };
  readonly clock: HostClock;
  readonly random: HostRandom;
  readonly log: HostLog;
  readonly notices: VaultNotices;
  readonly guard: RunGuard;
  readonly hashCache?: HashCacheStorage;
  readonly assumptions?: ObsidianAssumptions;
  /**
   * The folder of Obsidian's settings in this vault (`Vault.configDir`). The adapter writes nothing
   * there under any spelling. Absent: `.obsidian`, and whatever `config.paths` keeps on the device.
   */
  readonly settingsFolder?: string | null;
  readonly onStopped?: (reason: StopReason) => void;
  /** The device is full and sync is paused, or that is over. It goes on by itself. */
  readonly onDiskFull?: (full: DiskFull | null) => void;
  /** Sync says "syncing" and has nothing under way that could end it, or that is over. */
  readonly onStalled?: (stalled: boolean) => void;
  /** A wrapper of the machine, for a driver test. */
  readonly machine?: DeviceMachine;
}

export class PluginHost {
  readonly adapter: VaultAdapter;
  readonly driver: DeviceDriver;
  readonly #options: PluginHostOptions;
  readonly #assumptions: ObsidianAssumptions;
  readonly #intake: Intake;
  readonly #hints: HintChannel | null;
  #lock: { readonly release: () => void } | null = null;
  #state: "idle" | "starting" | "running" | "ended" = "idle";
  #hiddenSince: number | null = null;
  #scanAsked = false;

  constructor(options: PluginHostOptions) {
    this.#options = options;
    this.#assumptions = options.assumptions ?? DEFAULT_ASSUMPTIONS;
    const { io, clock, log, notices, random, ports, network } = options;
    const { paths, capabilities } = options.config;
    const assumptions = this.#assumptions;
    this.adapter = new VaultAdapter({
      io,
      paths,
      hasher: ports.hasher,
      clock,
      log,
      notices,
      assumptions,
      settingsFolder: options.settingsFolder ?? null,
      ...(capabilities === undefined
        ? {}
        : { canHold: (path: VaultPath) => capabilities.canRepresent(path) }),
      ...(options.hashCache === undefined ? {} : { hashCache: options.hashCache }),
    });
    this.#intake = new Intake({
      io,
      adapter: this.adapter,
      paths,
      clock,
      log,
      assumptions,
      deliver: (event) => this.driver.feed({ kind: "vault-event", event }),
      scanWanted: () => this.#scan(),
    });
    this.driver = new DeviceDriver({
      config: options.config,
      ...(options.machine === undefined ? {} : { machine: options.machine }),
      ports,
      vault: this.adapter,
      network,
      clock,
      random,
      log,
      holdChangesInBackground: assumptions.holdChangesInBackground,
      onStart: () => this.#intake.begin(),
      onEnd: () => this.#intake.drop(),
      caughtUp: (turn) => this.#intake.caughtUp(turn),
      onGap: (ms) => this.#afterAbsence(ms),
      onDiskFull: (full) => options.onDiskFull?.(full),
      onStalled: (stalled) => options.onStalled?.(stalled),
      onStopped: (reason) => {
        this.#hints?.stop();
        options.onStopped?.(reason);
      },
    });
    const { hints } = options;
    this.#hints =
      hints === undefined
        ? null
        : new HintChannel({
            ...hints,
            vault: options.config.vault,
            identity: ports.identity,
            clock,
            random,
            log,
            silenceLimitMs: assumptions.hintSilenceLimitMs,
            onHint: (hint) => this.driver.feed({ kind: "hint", hint }),
            onOpen: () => this.driver.feed({ kind: "app-state", state: "network-regained" }),
          });
  }

  /** Starts once. Answers why it did not, or null when it runs. */
  async start(): Promise<StopReason | null> {
    if (this.#state !== "idle") return null;
    this.#state = "starting";
    const lock = await this.#options.guard.acquire();
    if (this.#ended()) {
      if (typeof lock === "object") lock.release();
      return "unloaded";
    }
    if (lock === "busy") return this.#refuse("another-copy");
    if (lock === "unsupported") {
      if (!this.#assumptions.runWithoutLock) return this.#refuse("no-lock");
    } else {
      this.#lock = lock;
    }
    await this.adapter.open();
    if (this.#ended()) {
      this.#release();
      return "unloaded";
    }
    this.#state = "running";
    this.#intake.subscribe();
    this.driver.start();
    this.#hints?.start();
    this.#options.log.write("host-started");
    return null;
  }

  /** Ends everything now. Resolves when nothing of this host can still touch the vault. */
  async unload(): Promise<void> {
    if (this.#state === "ended") return;
    const started = this.#state === "running";
    this.#state = "ended";
    this.#intake.close();
    this.#hints?.stop();
    if (!started) return;
    await this.driver.stop();
    await this.adapter.close();
    this.#release();
    this.#options.log.write("host-stopped");
    this.#options.onStopped?.("unloaded");
  }

  // What the plugin's web events and user interface tell the host.

  appState(state: AppState): void {
    if (this.#state !== "running") return;
    const now = this.#options.clock.nowMs();
    if (state === "background" || state === "suspended") this.#hiddenSince ??= now;
    this.driver.feed({ kind: "app-state", state });
    if (state === "network-regained" || state === "returned-to-app") this.#hints?.nudge();
    if (state !== "returned-to-app" || this.#hiddenSince === null) return;
    const away = now - this.#hiddenSince;
    this.#hiddenSince = null;
    this.#afterAbsence(away);
  }

  /** False when no machine runs to take the choice, so the user must be told to choose again. */
  userChoice(choice: UserChoice): boolean {
    return this.#state === "running" && this.driver.feed({ kind: "user-choice", choice });
  }

  /** The user, who may have freed space, asks to sync now. Does nothing while a machine runs. */
  retryNow(): void {
    if (this.#state === "running") this.driver.retryNow();
  }

  selectiveSyncChanged(): void {
    if (this.#state === "running") this.driver.feed({ kind: "selective-sync-changed" });
  }

  /** Resolves once every event that has arrived was decided. For a caller that waits for quiet. */
  eventsSettled(): Promise<void> {
    return this.#intake.settled();
  }

  // Inside.

  #ended(): boolean {
    return this.#state === "ended";
  }

  #refuse(reason: StopReason): StopReason {
    this.#state = "ended";
    this.#options.onStopped?.(reason);
    return reason;
  }

  #release(): void {
    this.#lock?.release();
    this.#lock = null;
  }

  /** X7-C: changes made while the app did not run may have raised no event. */
  #afterAbsence(ms: number): void {
    const { eventsArriveAfterSuspension, rescanAfterSuspensionMs } = this.#assumptions;
    if (eventsArriveAfterSuspension || ms < rescanAfterSuspensionMs) return;
    this.#options.log.write("suspension-noticed", { ms });
    this.#scan();
  }

  /** Asks the core for one scan, however many reasons came in this task. It lists by itself. */
  #scan(): void {
    if (this.#scanAsked) return;
    this.#scanAsked = true;
    this.#options.clock.setTimer(() => {
      this.#scanAsked = false;
      if (this.#state === "running") this.driver.feed({ kind: "scan-result", files: [] });
    }, 0);
  }
}

/** `ContentHasher` over WebCrypto's `subtle.digest`, passed in. */
export function webCryptoHasher(
  digest: (algorithm: "SHA-256", bytes: Uint8Array) => PromiseLike<ArrayBuffer>,
): ContentHasher {
  return {
    async hash(bytes: Uint8Array): Promise<ContentHash> {
      return contentHashFromDigest(new Uint8Array(await digest("SHA-256", bytes)));
    },
  };
}

/** The part of `navigator.locks` the guard uses. */
export interface LocksLike {
  request(
    name: string,
    options: { readonly ifAvailable: true },
    held: (lock: unknown) => PromiseLike<void> | undefined,
  ): PromiseLike<unknown>;
}

/** The run guard over Web Locks (5.4, X7-D). The platform frees the lock when its holder dies. */
export function webLocksGuard(locks: LocksLike | undefined, name: string): RunGuard {
  return {
    acquire() {
      if (locks === undefined) return Promise.resolve("unsupported" as const);
      return new Promise((resolve) => {
        const asked = locks.request(name, { ifAvailable: true }, (lock) => {
          if (lock === null) {
            resolve("busy");
            return undefined;
          }
          return new Promise<void>((release) => resolve({ release: () => release() }));
        });
        Promise.resolve(asked).then(undefined, () => resolve("unsupported"));
      });
    },
  };
}
