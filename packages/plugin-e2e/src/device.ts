/**
 * One device: the plugin exactly as it is built, in a fake Obsidian. Its disk, its database and its
 * local storage outlive the app, which can be closed, killed at any moment and started again.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { GUARD_FILE, GUARD_LINE } from "@obsidockd/plugin";
import { bundlePlugin } from "@obsidockd/plugin/build";
import {
  type FakeClock,
  type FakeVaultBehaviour,
  FakeVaultIo,
} from "@obsidockd/plugin-host/testing";
import { FakeBrowser, FakeDisk } from "@obsidockd/plugin-store/testing";
import { fakeObsidian, Screen } from "./fake-obsidian.js";
import { FakeDocument } from "./nodes.js";

const NEVER = new Promise<never>(() => {});
/** With `ITSYNCS_TRACE` the driver also says what passes through it, for a test that failed. */
const TRACED = process.env.ITSYNCS_TRACE !== undefined;
const bundled = (release: boolean): Promise<{ code: string }> =>
  bundlePlugin({ minify: !TRACED, release }).then(({ code }) => ({
    code: !TRACED
      ? code
      : code
          .replace(
            "async #perform(run, effect) {",
            "async #perform(run, effect) { window.traced(effect);",
          )
          .replace(/feed(input) {/, "feed(input) { window.traced(input);"),
  }));
const built = bundled(false);
/** The release build, made when the first test asks for it. */
let builtForRelease: Promise<{ code: string }> | null = null;
const manifest = JSON.parse(
  readFileSync(
    createRequire(import.meta.url)
      .resolve("@obsidockd/plugin/package.json")
      .replace("package.json", "manifest.json"),
    "utf8",
  ),
) as { id: string; version: string };

export interface DeviceOptions {
  readonly name: string;
  readonly behaviour?: Partial<FakeVaultBehaviour>;
  readonly phone?: boolean;
  /** How many times faster than real the app's time runs. */
  readonly speed?: number;
  /** False makes a vault that does not say it is a test vault. */
  readonly testVault?: boolean;
  /** The vault's own folder, as the platform would name it. */
  readonly folder?: string;
  /** The folder of Obsidian's settings, when the person named it otherwise. */
  readonly settingsFolder?: string;
  /** True runs the plugin as a release build does: no note of a test vault, and a consent. */
  readonly release?: boolean;
}

/** One run of the app. What a dead one asked for never happens. */
interface Run {
  alive: boolean;
  readonly timers: Set<NodeJS.Timeout>;
  readonly sockets: Set<WebSocket>;
  readonly browser: FakeBrowser;
  readonly plugin: { onload(): unknown; unload(): void };
  readonly document: FakeDocument;
  readonly window: { listeners: Map<string, (() => void)[]> };
}

export class Device {
  readonly name: string;
  readonly disk = new FakeDisk();
  /** `saveLocalStorage` of this vault, as text, as it would be on a disk. */
  readonly local = new Map<string, string>();
  readonly #options: DeviceOptions;
  readonly #clock: FakeClock;
  io: FakeVaultIo;
  screen = new Screen();
  /** Everything any run of the app ever said or stored, for a search for secrets. */
  readonly said: string[] = [];
  online = true;
  requests = 0;
  /** Answers a request in the server's place, or null to let it through: for a route of tomorrow. */
  answers: ((url: string, body: string) => { status: number; text: string } | null) | null = null;
  /** The folders this device skips, as the test set them: what it holds there is its own. */
  skipped: string[] = [];
  #run: Run | null = null;
  #runs = 0;
  /** What users and the plugin did to the vault, with times, for a test that failed. */
  readonly acts: string[] = [];
  /** The last messages to and from the server, without their headers, for a test that failed. */
  readonly messages: string[] = [];
  /** When set, what the simulated camera QR detector sees (or `"denied"` for camera refusal). */
  qrShown: string | "denied" | null | undefined = undefined;

  constructor(options: DeviceOptions) {
    this.#options = options;
    this.name = options.name;
    const clock = {
      nowMs: () => performance.now(),
      wallMs: () => Date.now(),
      setTimer: (run: () => void, delayMs: number) => setTimeout(run, delayMs),
      clearTimer: (handle: unknown) => clearTimeout(handle as NodeJS.Timeout),
      sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    };
    this.#clock = clock as unknown as FakeClock;
    this.io = new FakeVaultIo(this.#clock, options.behaviour);
    if (options.testVault !== false && options.release !== true)
      this.io.seed(GUARD_FILE, `${GUARD_LINE}\n`);
  }

  get running(): boolean {
    return this.#run !== null;
  }

  async start(): Promise<void> {
    if (this.#run !== null) throw new Error("the app runs already");
    if (this.#options.release === true) builtForRelease ??= bundled(true);
    const { code } = await (this.#options.release === true && builtForRelease !== null
      ? builtForRelease
      : built);
    const speed = this.#options.speed ?? 1;
    const browser = new FakeBrowser(this.disk);
    const screen = new Screen();
    this.screen = screen;
    const { io } = this;
    const timers = new Set<NodeJS.Timeout>();
    const sockets = new Set<WebSocket>();
    const document = new FakeDocument();
    const listeners = new Map<string, (() => void)[]>();
    const run = { alive: true } as Run;
    io.beforeCall = (call) => {
      this.acts.push(
        `${Math.round(performance.now())} ${this.#runs + 1} ${call.op} ${call.path} ${call.toPath ?? ""}`,
      );
    };
    // A death in one place is the death of the whole app, at that moment.
    const dies = (): void => {
      if (!run.alive) return;
      run.alive = false;
      FakeBrowser.prototype.kill.call(browser);
      io.kill();
    };
    browser.kill = dies;
    void io.died.then(dies);
    const setTimer = (call: () => void, ms = 0): NodeJS.Timeout => {
      const handle = setTimeout(() => {
        timers.delete(handle);
        if (run.alive) call();
      }, ms / speed);
      timers.add(handle);
      return handle;
    };
    const clear = (handle: NodeJS.Timeout): void => {
      clearTimeout(handle);
      timers.delete(handle);
    };
    const window = {
      setTimeout: setTimer,
      clearTimeout: clear,
      setInterval: (call: () => void, ms: number) => {
        const handle = setInterval(() => {
          if (run.alive) call();
        }, ms / speed);
        timers.add(handle);
        return handle;
      },
      clearInterval: clear,
      requestAnimationFrame: (call: () => void) => setTimer(call, 16 * speed),
      open: (address: string) => void screen.opened.push(address),
      indexedDB: browser,
      crypto: globalThis.crypto,
      matchMedia: () => ({ matches: false }),
      ...(this.qrShown === undefined
        ? {}
        : {
            BarcodeDetector: class {
              async detect(): Promise<readonly { rawValue?: string }[]> {
                return typeof device.qrShown === "string" && device.qrShown !== "denied"
                  ? [{ rawValue: device.qrShown }]
                  : [];
              }
            },
          }),
      addEventListener: (type: string, call: () => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), call]);
      },
      listeners,
      traced: (what: unknown) => {
        const text = JSON.stringify(what, (key, value: unknown) =>
          typeof value === "bigint"
            ? String(value)
            : key === "bytes" || key === "state" || ArrayBuffer.isView(value)
              ? "..."
              : value,
        );
        this.#message(`${this.#runs} ! ${text}`);
      },
    };
    const navigator = {
      locks: {
        request: (...asked: Parameters<typeof browser.locks.request>) =>
          run.alive ? browser.locks.request(...asked) : NEVER,
      },
      storage: {
        persist: async () => true,
        persisted: async () => true,
        estimate: async () => ({ usage: 0, quota: Math.max(0, Math.min(2 ** 40, io.free)) }),
      },
      clipboard: {
        writeText: async (text: string) => {
          screen.clipboard = text;
          this.said.push(text);
        },
      },
      ...(this.qrShown === undefined
        ? {}
        : {
            mediaDevices: {
              getUserMedia: async () => {
                if (device.qrShown === "denied") {
                  const err = new Error("Permission denied");
                  err.name = "NotAllowedError";
                  throw err;
                }
                return { getTracks: () => [{ stop: () => {} }] };
              },
            },
          }),
    };
    const device = this;
    Object.defineProperty(navigator, "onLine", { get: () => device.online });
    const Socket = class {
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readonly #socket: WebSocket | null;
      constructor(url: string) {
        if (!device.online) {
          this.#socket = null;
          setTimer(() => this.onclose?.());
          return;
        }
        const socket = new WebSocket(url);
        this.#socket = socket;
        sockets.add(socket);
        const alive = (): boolean => run.alive && device.online;
        socket.onopen = () => {
          if (alive()) this.onopen?.();
        };
        socket.onmessage = (event) => {
          if (alive()) this.onmessage?.({ data: event.data });
        };
        socket.onclose = () => {
          sockets.delete(socket);
          if (run.alive) this.onclose?.();
        };
        socket.onerror = () => {
          if (run.alive) this.onerror?.();
        };
      }
      send(text: string): void {
        this.#socket?.send(text);
      }
      close(): void {
        this.#socket?.close();
      }
    };
    const { module, app, ready } = fakeObsidian({
      io,
      screen,
      phone: this.#options.phone === true,
      ...(this.#options.folder === undefined ? {} : { folder: this.#options.folder }),
      ...(this.#options.settingsFolder === undefined
        ? {}
        : { settingsFolder: this.#options.settingsFolder }),
      storage: {
        get: (key) => JSON.parse(this.local.get(key) ?? "null") as unknown,
        set: (key, value) => {
          if (!run.alive) return;
          if (value === null) this.local.delete(key);
          else this.local.set(key, JSON.stringify(value));
        },
      },
      request: async ({ url, method, contentType, headers, body }) => {
        if (!run.alive) return NEVER;
        if (!this.online) throw new Error("net::ERR_INTERNET_DISCONNECTED");
        this.requests++;
        const stood = this.answers?.(url, body) ?? null;
        if (stood !== null) return stood;
        const about = `${this.#runs} ${url.slice(url.lastIndexOf("/") + 1)}`;
        if (!about.endsWith("pair")) this.#message(`${about} > ${body}`);
        try {
          const answer = await fetch(url, {
            method,
            body,
            headers: { ...headers, "content-type": contentType },
          });
          const text = await answer.text();
          if (!about.endsWith("pair")) {
            this.#message(`${about} ${run.alive ? "<" : "x"} ${answer.status} ${text}`);
          }
          if (!run.alive) return NEVER;
          if (!this.online) throw new Error("net::ERR_NETWORK_CHANGED");
          return { status: answer.status, text };
        } catch {
          if (!run.alive) return NEVER;
          throw new Error("net::ERR_CONNECTION_REFUSED");
        }
      },
    });
    const exported: { default?: new (app: unknown, manifest: unknown) => Run["plugin"] } = {};
    const holder = { exports: exported };
    const load = new Function(
      "module",
      "exports",
      "require",
      "window",
      "navigator",
      "activeDocument",
      "performance",
      "WebSocket",
      "ResizeObserver",
      "Element",
      "MouseEvent",
      "console",
      code,
    );
    const quiet = (...words: unknown[]): void => void this.said.push(words.map(String).join(" "));
    load(
      holder,
      exported,
      (name: string) => {
        if (name !== "obsidian") throw new Error(`the plugin asked for ${name}`);
        return module;
      },
      window,
      navigator,
      document,
      { now: () => performance.now() * speed },
      Socket,
      class {
        observe(): void {}
        disconnect(): void {}
      },
      Object,
      Object,
      { log: quiet, info: quiet, warn: quiet, error: quiet, debug: quiet },
    );
    const Plugin = holder.exports.default;
    if (Plugin === undefined) throw new Error("the plugin exports nothing");
    const plugin = new Plugin(app, manifest);
    Object.assign(run, { timers, sockets, browser, plugin, document, window });
    this.#run = run;
    this.#runs++;
    await plugin.onload();
    for (const call of ready) call();
  }

  /** The app dies in the middle of whatever it does. */
  kill(): void {
    const run = this.#run;
    if (run === null) return;
    this.#keepSaid();
    run.browser.kill();
    this.#run = null;
    for (const timer of run.timers) clearTimeout(timer);
    for (const socket of run.sockets) socket.close();
    this.io = this.io.reopen();
  }

  /** Dies by itself after so many steps of its database's writes. */
  killAfterSteps(steps: number): void {
    this.#run?.browser.killAfterSteps(steps);
  }

  /** True when a scripted death of the vault or the database has happened. */
  get died(): boolean {
    return this.io.dead;
  }

  /** The plugin is switched off. */
  async unload(): Promise<void> {
    const run = this.#run;
    if (run === null) return;
    run.plugin.unload();
    const until = Date.now() + 10_000;
    while (this.disk.lockHolders.size > 0) {
      if (Date.now() > until) throw new Error("the plugin holds its lock after it was unloaded");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    this.#keepSaid();
    run.alive = false;
    this.#run = null;
    for (const timer of run.timers) clearTimeout(timer);
    for (const socket of run.sockets) socket.close();
    this.io = this.io.reopen();
  }

  /** The app goes to the background, or comes back. */
  visible(visible: boolean): void {
    const run = this.#run;
    if (run === null) return;
    run.document.visibilityState = visible ? "visible" : "hidden";
    run.document.raise("visibilitychange");
  }

  goOffline(): void {
    this.online = false;
    for (const socket of this.#run?.sockets ?? []) socket.close();
  }

  goOnline(): void {
    this.online = true;
    for (const call of this.#run?.window.listeners.get("online") ?? []) call();
  }

  command(id: string): void {
    const run = this.screen.commands.get(id);
    if (run === undefined) throw new Error(`no command ${id}`);
    run();
  }

  /** What "Copy details for support" copies, by its lines. */
  async details(): Promise<Record<string, string>> {
    this.screen.clipboard = "";
    this.command("copy-details");
    await wait(() => this.screen.clipboard !== "", "the details to be copied", 5_000);
    const [head = ""] = this.screen.clipboard.split("\n\n");
    return Object.fromEntries(
      head.split("\n").map((line) => {
        const at = line.indexOf(": ");
        return [line.slice(0, at), line.slice(at + 2)];
      }),
    );
  }

  /** Every visible file by path, as the hash of its bytes. The note that marks the vault is left out. */
  files(): Map<string, string> {
    const out = new Map<string, string>();
    for (const { path } of this.io.getFiles()) {
      const bytes = this.io.bytes(path);
      if (path !== GUARD_FILE && bytes !== null) out.set(path, hashOf(bytes));
    }
    return new Map([...out].sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  /** The files of the hidden folder and of the bin, where nothing may be lost either. */
  hidden(): string[] {
    return this.io.hiddenFiles().map(({ bytes }) => hashOf(bytes));
  }

  #message(text: string): void {
    this.messages.push(`${Math.round(performance.now())} ${text}`);
    if (this.messages.length > 60_000) this.messages.splice(0, 10_000);
  }

  /** What the device's database and its vault calls say about a path or a file, for a test that failed. */
  trace(...about: readonly string[]): unknown {
    const rows: string[] = [];
    for (const [name, file] of this.disk.files) {
      for (const [table, { rows: each }] of file.tables) {
        for (const row of each.values()) {
          const text = JSON.stringify(row, (_key, value: unknown) =>
            typeof value === "bigint"
              ? String(value)
              : value instanceof ArrayBuffer || ArrayBuffer.isView(value)
                ? "bytes"
                : value,
          );
          if (about.some((word) => text.includes(word))) {
            rows.push(`${name.slice(-6)} ${table} ${text.slice(0, 700)}`);
          }
        }
      }
    }
    const calls = this.io.calls.filter((call) =>
      about.some((word) => call.path.includes(word) || call.toPath?.includes(word) === true),
    );
    return {
      name: this.name,
      rows,
      calls,
      acts: this.acts.filter((act) => about.some((word) => act.includes(word))),
    };
  }

  /**
   * Every row of the device's database but the large tables, for a device that does not settle: what
   * it still has to do is in its intents, its queue and its sync state.
   */
  rows(without: readonly string[] = ["bindings", "hashes", "staged", "pieces"]): string[] {
    const out: string[] = [];
    for (const [name, file] of this.disk.files) {
      for (const [table, { rows: each }] of file.tables) {
        if (without.includes(table)) continue;
        for (const row of each.values()) {
          const text = JSON.stringify(row, (_key, value: unknown) =>
            typeof value === "bigint"
              ? String(value)
              : value instanceof ArrayBuffer || ArrayBuffer.isView(value)
                ? "bytes"
                : value,
          );
          out.push(`${name.slice(-6)} ${table} ${text.slice(0, 3_000)}`);
        }
      }
    }
    return out;
  }

  #keepSaid(): void {
    const others = [...this.local].filter(([key]) => !key.endsWith(":device"));
    this.said.push(...this.screen.notices, ...others.map(([, value]) => value));
  }
}

export function hashOf(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function wait(
  done: () => boolean | Promise<boolean>,
  what: string,
  limitMs = 60_000,
): Promise<void> {
  const until = Date.now() + limitMs;
  while (!(await done())) {
    if (Date.now() > until) throw new Error(`waited too long for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
