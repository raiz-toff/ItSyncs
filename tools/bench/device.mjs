/**
 * One device for the benchmark: the real plugin host and device machine, as the plugin wires them
 * (packages/plugin/src/runtime.ts), over a real folder, real HTTP to a real server, the real plugin
 * store over the fake IndexedDB of its tests, and SHA-256 of Web Crypto. It can be killed at any
 * moment and started again from what was durable, as an app that dies.
 */
import { webcrypto } from "node:crypto";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import {
  DEFAULT_ASSUMPTIONS,
  fetchHttp,
  HttpSyncClient,
  PluginHost,
  platformCapabilities,
  webCryptoHasher,
} from "@obsidockd/plugin-host";
import { openPluginStore, requireStore } from "@obsidockd/plugin-store";
import { FakeBrowser, FakeDisk } from "@obsidockd/plugin-store/testing";
import { defaultVersionRegistry } from "@obsidockd/protocol";
import { ConflictCopyPaths, NoteMerge, VaultPaths } from "@obsidockd/sync-rules";
import { NodeVaultIo } from "./node-vault-io.mjs";

const NEVER = new Promise(() => {});
const staysHere = (p) => p.split("/").some((name) => name.startsWith("."));

/** Counts what goes over the wire, as the device sees it. */
export class Wire {
  requests = 0;
  kinds = {};
  sent = 0;
  received = 0;
  ms = 0;
  /** For each kind: when its first request left and its last answer came (ms since 1970), and the time in between. */
  spans = {};

  reset() {
    this.requests = 0;
    this.kinds = {};
    this.sent = 0;
    this.received = 0;
    this.ms = 0;
    this.spans = {};
  }

  left(kind, bytes) {
    const span = (this.spans[kind] ??= { first: Date.now(), last: 0, ms: 0, sent: 0, received: 0 });
    span.sent += bytes;
  }

  came(kind, bytes, ms) {
    const span = this.spans[kind];
    if (span === undefined) return;
    span.last = Date.now();
    span.ms += ms;
    span.received += bytes;
  }
}

/**
 * Long tasks of the main thread: every gap of 50 ms or more between two turns of a 10 ms ticker, as
 * the browser's long-task observer counts them. Obsidian's window does not answer during such a gap.
 */
export class LongTasks {
  count = 0;
  totalMs = 0;
  maxMs = 0;
  #timer = null;
  #last = 0;
  #delay = monitorEventLoopDelay({ resolution: 10 });

  start() {
    this.count = 0;
    this.totalMs = 0;
    this.maxMs = 0;
    this.#delay.reset();
    this.#delay.enable();
    this.#last = performance.now();
    this.#timer = setInterval(() => {
      const now = performance.now();
      const gap = now - this.#last - 10;
      this.#last = now;
      if (gap >= 50) {
        this.count++;
        this.totalMs += gap;
        this.maxMs = Math.max(this.maxMs, gap);
      }
    }, 10);
  }

  stop() {
    clearInterval(this.#timer);
    this.#delay.disable();
    return {
      longTasks: this.count,
      longTaskMs: Math.round(this.totalMs),
      longestTaskMs: Math.round(this.maxMs),
      loopDelayP99Ms: Math.round(this.#delay.percentile(99) / 1e6),
    };
  }
}

export class BenchDevice {
  name;
  io;
  wire = new Wire();
  disk = new FakeDisk();
  hashes = [];
  host = null;
  /** The last status the core said, and when. */
  state = null;
  stateAt = 0;
  states = [];
  /** The host says sync is stalled: "syncing" with nothing under way that could end it. */
  stalled = false;
  /** How the last wait ended: "synced", "stalled", or the state that stayed. */
  endedAs = null;
  hashCalls = 0;
  hashBytes = 0;
  hashMs = 0;
  log = new Map();
  /** Calls of the device's store, by name, and the bytes staged. */
  storeCalls = {};
  /** What the core and the host told the user, by code. */
  notices = new Map();
  #browser;
  #run = null;
  #url;
  #paired;
  #storeIds = 0;

  constructor({ name, root, url, paired }) {
    this.name = name;
    this.#url = url;
    this.#paired = paired;
    this.io = new NodeVaultIo(root);
    this.#browser = new FakeBrowser(this.disk);
  }

  /** Obsidian loads the vault's index. */
  scan() {
    return this.io.scan();
  }

  /** The app starts, and the plugin with it. */
  start() {
    const run = { alive: true, timers: new Set() };
    this.#run = run;
    const alive = (value) => (run.alive ? value : NEVER);
    const clock = {
      nowMs: () => performance.now(),
      wallMs: () => Date.now(),
      setTimer: (fn, ms) => {
        // BENCH_ZERO_TIMERS=task: a timer of 0 ms is the next task of the event loop. Node on
        // Windows fires a 0 ms timer after 1 to 15 ms; a browser fires it after about 1 ms.
        if (ms === 0 && process.env.BENCH_ZERO_TIMERS === "task") {
          const task = { cleared: false };
          setImmediate(() => {
            if (!task.cleared && run.alive) fn();
          });
          return task;
        }
        const handle = setTimeout(() => {
          run.timers.delete(handle);
          if (run.alive) fn();
        }, ms);
        run.timers.add(handle);
        return handle;
      },
      clearTimer: (handle) => {
        if (handle !== null && typeof handle === "object" && "cleared" in handle) {
          handle.cleared = true;
          return;
        }
        run.timers.delete(handle);
        clearTimeout(handle);
      },
    };
    const paths = new VaultPaths(staysHere);
    const assumptions = { ...DEFAULT_ASSUMPTIONS };
    const wire = this.wire;
    const raw = fetchHttp(fetch, () => new AbortController());
    const http = {
      post: (url, headers, body) => {
        wire.requests++;
        const kind = url.slice(url.lastIndexOf("/") + 1);
        wire.kinds[kind] = (wire.kinds[kind] ?? 0) + 1;
        const leaving = Buffer.byteLength(body);
        wire.sent += leaving;
        wire.left(kind, leaving);
        const began = performance.now();
        const call = raw.post(url, headers, body);
        return {
          answer: call.answer.then(
            (answer) => {
              const coming = Buffer.byteLength(answer.text);
              wire.received += coming;
              wire.ms += performance.now() - began;
              wire.came(kind, coming, performance.now() - began);
              return alive(answer);
            },
            (error) => (run.alive ? Promise.reject(error) : NEVER),
          ),
          abandon: () => call.abandon(),
        };
      },
    };
    const digest = webCryptoHasher((algorithm, bytes) => webcrypto.subtle.digest(algorithm, bytes));
    const device = this;
    const hasher = {
      async hash(bytes) {
        const began = performance.now();
        const value = await digest.hash(bytes);
        device.hashCalls++;
        device.hashBytes += bytes.length;
        device.hashMs += performance.now() - began;
        return alive(value);
      },
    };
    const browser = this.#browser;
    const log = {
      write: (code) => this.log.set(code, (this.log.get(code) ?? 0) + 1),
    };
    const host = new PluginHost({
      config: {
        paths,
        conflictCopyPaths: new ConflictCopyPaths(),
        versions: defaultVersionRegistry(),
        vault: this.#paired.vault,
        chunkSize: 512 * 1024,
        softwareVersion: "bench",
        // BENCH_BATCHING=0 measures the one-by-one routes, as a device of 0.1.0 uses them.
        batching: process.env.BENCH_BATCHING !== "0",
        capabilities: platformCapabilities({ platform: "windows", paths, fileLimit: null }),
      },
      io: this.io,
      network: new HttpSyncClient({
        http,
        baseUrl: this.#url,
        log,
        notices: { tooLargeForServer: () => {}, turnedDown: () => {} },
        maxOpenRequests: assumptions.maxOpenRequests,
        forgetOpenRequestMs: assumptions.forgetOpenRequestMs,
        clock,
      }),
      hints: {
        baseUrl: this.#url,
        socket: (url, handlers) => {
          const socket = new WebSocket(url);
          socket.addEventListener("open", () => run.alive && handlers.opened());
          socket.addEventListener("message", (e) => run.alive && handlers.message(e.data));
          socket.addEventListener("close", () => run.alive && handlers.closed());
          socket.addEventListener("error", () => run.alive && handlers.closed());
          run.socket = socket;
          return { send: (text) => socket.send(text), close: () => socket.close() };
        },
      },
      ports: {
        openStore: async () => {
          if (!run.alive) return NEVER;
          return this.#counted(requireStore(
            await openPluginStore({
              vaultId: "vault-bench0001",
              environment: {
                indexedDB: browser,
                locks: browser.locks,
                storage: null,
                now: () => Date.now(),
                every: () => () => {},
                random: (n) => new Uint8Array(n).fill(++this.#storeIds & 0xff),
              },
            }),
          ));
        },
        closeStore: async (store) => (run.alive ? store.close() : NEVER),
        hasher,
        capabilities: { selectiveSyncRules: () => ({ excludedFolders: [] }) },
        merge: new NoteMerge(),
        choices: { requestChoice: () => {}, requestBulkChoice: () => {} },
        status: {
          status: (state) => {
            if (!run.alive) return;
            this.state = state;
            this.stateAt = performance.now();
            this.states.push(state);
          },
          notify: (code) => this.notices.set(code, (this.notices.get(code) ?? 0) + 1),
        },
        identity: { token: () => this.#paired.token },
      },
      clock,
      random: { fill: (bytes) => webcrypto.getRandomValues(bytes) },
      log,
      notices: {
        withheld: (_p, reason) => this.notices.set(`withheld-${reason}`, (this.notices.get(`withheld-${reason}`) ?? 0) + 1),
        recovered: () => {},
      },
      guard: { acquire: async () => ({ release: () => {} }) },
      hashCache: {
        load: () => this.hashes,
        save: (entries) => {
          if (run.alive) this.hashes = entries;
        },
      },
      assumptions,
      onStalled: (stalled) => {
        if (run.alive) this.stalled = stalled;
      },
    });
    this.host = host;
    this.state = null;
    this.states = [];
    void host.start();
    return host;
  }

  /** Counts what the machine asks of the device's store: each call is one transaction of the database. */
  #counted(store) {
    for (const name of ["commit", "stage", "readStaged", "load"]) {
      const original = store[name];
      if (typeof original !== "function") continue;
      store[name] = (...args) => {
        const calls = this.storeCalls;
        calls[name] = (calls[name] ?? 0) + 1;
        if (name === "stage") calls.stagedBytes = (calls.stagedBytes ?? 0) + args[1].length;
        return original.apply(store, args);
      };
    }
    return store;
  }

  /** The app dies. Nothing it had asked for happens any more; the folder and the store remain. */
  kill() {
    const run = this.#run;
    if (run === null) return;
    run.alive = false;
    for (const handle of run.timers) clearTimeout(handle);
    run.socket?.close();
    this.#run = null;
    this.#browser.kill();
    this.#browser = new FakeBrowser(this.disk);
    this.io = this.io.reopen();
    this.host = null;
  }

  /** The plugin is unloaded cleanly, as when Obsidian closes. */
  async unload() {
    const { host } = this;
    if (host === null) return;
    await host.unload();
    this.#run?.socket?.close();
    this.#run = null;
    this.host = null;
  }

  /**
   * Resolves once the core says "synced" after it said something else since `since`, and has kept
   * saying it for `quietMs`. The time is the moment it said it.
   */
  async synced({ since = performance.now(), quietMs = 1500, timeoutMs = 4 * 3600_000 } = {}) {
    const began = performance.now();
    let requests = this.wire.requests;
    let movedAt = began;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const now = performance.now();
      if (this.wire.requests !== requests) {
        requests = this.wire.requests;
        movedAt = now;
      }
      if (now - began > timeoutMs) throw new Error(`${this.name}: not synced in time (${this.state})`);
      if (this.state === "synced" && this.stateAt >= since && now - this.stateAt >= quietMs) {
        this.endedAs = "synced";
        return this.stateAt;
      }
      // Waiting for the user, or for nothing: no request for a minute and not "synced".
      if ((this.stalled || this.state !== "syncing") && now - movedAt >= 60_000) {
        this.endedAs = this.stalled ? "stalled" : String(this.state);
        console.log(`${this.name}: ended as ${this.endedAs}, ${JSON.stringify(Object.fromEntries(this.notices))}`);
        return movedAt;
      }
      if (now - movedAt >= 600_000) {
        this.endedAs = `quiet-${this.state}`;
        console.log(`${this.name}: no request for 10 minutes, ${this.state}, ${JSON.stringify(Object.fromEntries(this.notices))}`);
        return movedAt;
      }
    }
  }
}
