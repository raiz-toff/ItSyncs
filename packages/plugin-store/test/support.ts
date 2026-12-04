import assert from "node:assert/strict";
import { type DeviceStore, type DeviceStoreSnapshot, sha256ContentHash } from "@obsidockd/protocol";
import type { StoreEnvironment } from "#src/environment.js";
import { type OpenOptions, openPluginStore, type PluginStore } from "#src/index.js";
import { FakeBrowser, FakeDisk } from "./fake-indexeddb.js";

export const VAULT = "vault-aaaaaaaa";
export const OTHER_VAULT = "vault-bbbbbbbb";

let seed = 0;

/** A clock and timers that a test moves by hand. */
export class ManualClock {
  ms = 1_000_000;
  readonly #timers = new Set<{ readonly every: number; next: number; readonly run: () => void }>();

  readonly every = (every: number, run: () => void): (() => void) => {
    const timer = { every, next: this.ms + every, run };
    this.#timers.add(timer);
    return () => this.#timers.delete(timer);
  };

  advance(by: number): void {
    this.ms += by;
    for (const timer of this.#timers) {
      while (timer.next <= this.ms) {
        timer.next += timer.every;
        timer.run();
      }
    }
  }

  get timers(): number {
    return this.#timers.size;
  }
}

/** One process of the app: a browser over the disk, with the environment a host would give. */
export class Device {
  readonly disk: FakeDisk;
  browser: FakeBrowser;
  readonly clock: ManualClock;

  constructor(disk = new FakeDisk(), clock = new ManualClock()) {
    this.disk = disk;
    this.browser = new FakeBrowser(disk);
    this.clock = clock;
  }

  /** A second process over the same disk. */
  beside(): Device {
    return new Device(this.disk, this.clock);
  }

  environment(changes: Partial<StoreEnvironment> = {}): StoreEnvironment {
    return {
      indexedDB: this.browser,
      locks: this.browser.locks,
      storage: null,
      now: () => this.clock.ms,
      every: this.clock.every,
      random: (bytes) => {
        seed++;
        return Uint8Array.from({ length: bytes }, (_, i) => (seed >> (8 * (i % 4))) & 255);
      },
      ...changes,
    };
  }

  open(changes: Partial<OpenOptions> = {}, environment: Partial<StoreEnvironment> = {}) {
    return openPluginStore({
      vaultId: VAULT,
      environment: this.environment(environment),
      ...changes,
    });
  }

  async store(
    changes: Partial<OpenOptions> = {},
    environment: Partial<StoreEnvironment> = {},
  ): Promise<PluginStore> {
    const opened = await this.open(changes, environment);
    if (opened.kind !== "opened") {
      return assert.fail(`the store did not open: ${JSON.stringify(opened)}`);
    }
    return opened.store;
  }

  /** The process dies at once, and a new one starts over what is durable. */
  restart(): void {
    this.browser.kill();
    this.browser = new FakeBrowser(this.disk);
  }

  /** The database that holds the generation in force. */
  database(store: PluginStore): string {
    const { vaultId, generation } = store.info();
    return `obsidockd-${vaultId}.${generation}`;
  }
}

export async function loaded(store: DeviceStore): Promise<DeviceStoreSnapshot> {
  const result = await store.load();
  return "kind" in result ? assert.fail("the store reported lost") : result;
}

export async function isLost(store: DeviceStore): Promise<boolean> {
  return "kind" in (await store.load());
}

export function content(length: number, salt = 0): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 31 + salt) & 255);
}

export const hashOf = sha256ContentHash;

/** The `failure` of a thrown store error, the name of any other error, or `none`. */
export async function failureOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "none";
  } catch (error) {
    const failure = (error as { failure?: unknown }).failure;
    return typeof failure === "string" ? failure : (error as Error).name;
  }
}
