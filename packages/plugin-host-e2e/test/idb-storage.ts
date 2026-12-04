/** The real plugin store over the fake IndexedDB, as one device's durable store. */
import { openPluginStore, type PluginStore, requireStore } from "@obsidockd/plugin-store";
import { FakeBrowser, FakeDisk } from "@obsidockd/plugin-store/testing";
import type { DeviceStore } from "@obsidockd/protocol";
import type { TestStorage } from "#src/index.js";

export class IdbStorage implements TestStorage {
  readonly disk = new FakeDisk();
  #browser = new FakeBrowser(this.disk);
  #ids = 0;
  /** Each write of the store, its opening included, just before it is made. */
  beforeWrite: (kind: "open" | "commit" | "stage") => void = () => {};
  opens = 0;

  async open(): Promise<DeviceStore> {
    this.opens++;
    this.beforeWrite("open");
    const browser = this.#browser;
    const store = requireStore(
      await openPluginStore({
        vaultId: "vault-aaaaaaaa",
        pieceBytes: 8,
        environment: {
          indexedDB: browser,
          locks: browser.locks,
          storage: null,
          now: () => 0,
          every: () => () => {},
          random: (bytes) => new Uint8Array(bytes).fill(++this.#ids),
        },
      }),
    );
    const { commit, stage } = store;
    return Object.assign(store, {
      commit: (...args: Parameters<PluginStore["commit"]>) => {
        this.beforeWrite("commit");
        return commit.apply(store, args);
      },
      stage: (...args: Parameters<PluginStore["stage"]>) => {
        this.beforeWrite("stage");
        return stage.apply(store, args);
      },
    });
  }

  async close(store: DeviceStore): Promise<void> {
    await (store as PluginStore).close();
  }

  kill(): void {
    this.#browser.kill();
    this.#browser = new FakeBrowser(this.disk);
  }

  fill(): void {
    this.disk.quota = 0;
  }

  empty(): void {
    this.disk.quota = Number.POSITIVE_INFINITY;
  }

  get busy(): boolean {
    return [...this.disk.files.values()].some((file) => file.transactions.length > 0);
  }
}

/** Waits until no store has anything under way. A call of IndexedDB takes several turns. */
export function idleWith(storages: readonly IdbStorage[]): () => Promise<void> {
  return async () => {
    for (let quiet = 0; quiet < 12; quiet++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (storages.some((storage) => storage.busy)) quiet = 0;
    }
  };
}
