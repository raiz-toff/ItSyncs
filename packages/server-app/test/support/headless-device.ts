/**
 * The real device core on an in-memory vault and store, over real HTTP and a real WebSocket. It runs
 * its effects one at a time as a plugin would, with the platform's timers.
 */
import { randomBytes } from "node:crypto";
import { type DeviceEffect, type DeviceInput, deviceMachine } from "@obsidockd/device-core";
import { withAttachedContents } from "@obsidockd/device-core/attach";
import {
  emptyDeviceTables,
  InMemoryDeviceIdentity,
  InMemoryDeviceStore,
  LocalVaultDouble,
  RecordingHeldItemChoices,
  RecordingStatusSink,
  ScriptedDeviceCapabilities,
  Sha256ContentHasher,
} from "@obsidockd/device-core/testing";
import {
  decodeCapabilitiesResponse,
  decodeHint,
  decodeResponse,
  defaultVersionRegistry,
  encodeRequest,
  type Request,
  type Response,
  toMessageText,
  type VaultPath,
} from "@obsidockd/protocol";
import { type ServerRules, serverRules } from "#src/rules.js";
import { OpaqueMerge } from "#src/standins.js";
import type { Paired } from "./app.js";

const env = { random: (count: number) => Uint8Array.from(randomBytes(count)) };

type Disk = { tables: ReturnType<typeof emptyDeviceTables> };

/** What a device keeps while the app is closed: its own store and the files of its vault. */
export interface DeviceHome {
  readonly disk: Disk;
  readonly vault: LocalVaultDouble;
}

export interface HeadlessOptions {
  /** Other path rules than the server's own. Only a test of an older device gives them. */
  readonly rules?: ServerRules;
  /** The home of a device that ran before, which this one goes on from. */
  readonly home?: DeviceHome;
  /** True: the device sends and asks for small contents in batches, where the server can. */
  readonly batching?: boolean;
}

export class HeadlessDevice {
  readonly vault: LocalVaultDouble;
  readonly home: DeviceHome;
  readonly status = new RecordingStatusSink();
  /** The words of each answer that was not the machine's. */
  readonly refused: string[] = [];
  readonly pulls: number[] = [];
  readonly hints: string[] = [];
  readonly #paired: Paired;
  readonly #url: string;
  readonly #store: InMemoryDeviceStore;
  readonly #identity: InMemoryDeviceIdentity;
  readonly #capabilities = new ScriptedDeviceCapabilities();
  readonly #choices = new RecordingHeldItemChoices();
  readonly #merge = new OpaqueMerge();
  readonly #hasher = new Sha256ContentHasher();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #inbox: DeviceInput[] = [];
  #state: ReturnType<typeof deviceMachine.start>;
  #socket: WebSocket | null = null;
  #stepping = false;
  #ended = false;
  failure: unknown = null;

  constructor(url: string, paired: Paired, options: HeadlessOptions = {}) {
    this.#url = url;
    this.#paired = paired;
    const disk = options.home?.disk ?? { tables: emptyDeviceTables() };
    this.#store = new InMemoryDeviceStore(disk);
    this.vault =
      options.home?.vault ??
      new LocalVaultDouble({ staged: (hash) => disk.tables.staged.get(hash) ?? null });
    this.home = { disk, vault: this.vault };
    this.#identity = new InMemoryDeviceIdentity({ user: "user", vault: paired.vault });
    this.#identity.pair(paired.token);
    this.#state = deviceMachine.start({
      ...(options.rules ?? serverRules()),
      versions: defaultVersionRegistry(),
      vault: paired.vault,
      softwareVersion: "headless",
      ...(options.batching === true ? { batching: true } : {}),
    } as Parameters<typeof deviceMachine.start>[0]);
  }

  start(): void {
    this.#give({ kind: "start" });
  }

  /** Opens the live socket. Resolves once the login was sent. */
  async listen(): Promise<void> {
    const socket = new WebSocket(`${this.#url.replace("http", "ws")}/sync/live`);
    this.#socket = socket;
    socket.addEventListener("message", ({ data }) => {
      const hint = decodeHint(JSON.parse(String(data)));
      if (!hint.ok) throw new Error(hint.reason);
      this.hints.push(String(data));
      this.#give({ kind: "hint", hint: hint.value });
    });
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("error", () => reject(new Error("the socket failed")));
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ token: this.#paired.token, vault: this.#paired.vault }));
        resolve();
      });
    });
  }

  /** Opens the live socket, and opens it again whenever it ends, as a plugin does. */
  stayConnected(): void {
    if (this.#ended) return;
    const again = (): void => {
      if (!this.#ended) setTimeout(() => this.stayConnected(), 100);
    };
    this.listen().then(
      () => {
        this.#socket?.addEventListener("close", again);
        // Hints may have been missed while there was no socket.
        this.returnToApp();
      },
      () => again(),
    );
  }

  dropSocket(): void {
    this.#socket?.close();
    this.#socket = null;
  }

  /** The user comes back to the app, which makes a pull due at once (FR-057). */
  returnToApp(): void {
    this.#give({ kind: "app-state", state: "returned-to-app" });
  }

  save(path: string, text: string): void {
    this.vault.userSave(path as VaultPath, new TextEncoder().encode(text));
    this.#platform();
  }

  remove(path: string): void {
    this.vault.userDelete(path as VaultPath);
    this.#platform();
  }

  rename(from: string, to: string): void {
    this.vault.userRename(from as VaultPath, to as VaultPath);
    this.#platform();
  }

  text(path: string): string | null {
    const bytes = this.vault.read(path as VaultPath);
    return bytes === null ? null : new TextDecoder().decode(bytes);
  }

  paths(): readonly string[] {
    return this.vault.list().map((file) => file.path);
  }

  queueLength(): number {
    const snapshot = this.#store.load();
    return "kind" in snapshot ? 0 : snapshot.queue.length;
  }

  /** What waits and why, for a test that failed. */
  waiting(): unknown {
    const snapshot = this.#store.load();
    const said = this.status.received().slice(-12);
    return { queue: "kind" in snapshot ? snapshot : snapshot.queue, said };
  }

  end(): void {
    this.#ended = true;
    this.dropSocket();
    for (const timer of this.#timers.values()) clearTimeout(timer);
  }

  /** Every event the platform has ready reaches the core. */
  #platform(): void {
    this.vault.settle();
    for (const event of this.vault.takeEvents()) this.#give({ kind: "vault-event", event });
  }

  #give(input: DeviceInput): void {
    this.#inbox.push(input);
    if (this.#stepping) return;
    this.#stepping = true;
    try {
      for (let next = this.#inbox.shift(); next !== undefined; next = this.#inbox.shift()) {
        if (this.#ended) return;
        const { state, effects } = deviceMachine.step(this.#state, next, env);
        this.#state = state;
        for (const effect of effects) this.#run(effect);
      }
    } catch (cause) {
      this.failure = cause;
      throw cause;
    } finally {
      this.#stepping = false;
    }
  }

  #run(effect: DeviceEffect): void {
    const work = async (): Promise<void> => {
      const value = await this.#perform(effect);
      this.#platform();
      this.#give({
        kind: "effect-result",
        id: effect.id,
        result: { effect: effect.kind, value },
      } as DeviceInput);
    };
    work().catch((cause: unknown) => {
      this.failure = cause;
    });
  }

  async #perform(effect: DeviceEffect): Promise<unknown> {
    switch (effect.kind) {
      case "load-durable":
        return this.#store.load();
      case "read-capabilities":
        return this.#capabilities.selectiveSyncRules();
      case "device-commit":
        return this.#store.commit(effect.transaction) ?? null;
      case "stage-content":
        return this.#store.stage(effect.hash, effect.bytes) ?? null;
      case "hash-content":
        return this.#hasher.hash(effect.bytes);
      case "vault-read":
        return this.vault.read(effect.path);
      case "vault-hash":
        return this.vault.hash(effect.path);
      case "vault-list":
        return this.vault.list();
      case "read-staged":
        return effect.range === null
          ? this.#store.readStaged(effect.hash)
          : this.#store.readStaged(effect.hash, effect.range);
      case "vault-apply":
        return this.vault.applyIntent(effect.intent);
      case "send":
        if (effect.request.kind === "pull") this.pulls.push(Date.now());
        this.#timer("reply", effect.replyTimeoutMs, effect.id);
        void withAttachedContents(effect, (hash) => this.#store.readStaged(hash))
          .then((request) => this.#exchange(request))
          .then((response) => {
            this.#give(
              response === null ? { kind: "connection-lost" } : { kind: "response", response },
            );
          });
        return null;
      case "transfer":
        this.#timer("reply", effect.replyTimeoutMs, effect.id);
        return this.#exchange(effect.request);
      case "send-capabilities":
        this.#timer("reply", effect.replyTimeoutMs, effect.id);
        void this.#post(effect.request, false).then((raw) => {
          const decoded = raw === null ? null : decodeCapabilitiesResponse(raw);
          this.#give(
            decoded?.ok
              ? { kind: "capabilities", capabilities: decoded.value }
              : { kind: "connection-lost" },
          );
        });
        return null;
      case "merge":
        return this.#merge.merge();
      case "validate":
        return this.#merge.validate();
      case "request-held-choice":
        if (effect.request.scope === "one") this.#choices.requestChoice(effect.request.item);
        else this.#choices.requestBulkChoice(effect.request.items);
        return null;
      case "report-status":
        this.status.status(effect.state, effect.detail);
        return null;
      case "notify-user":
        this.status.notify(effect.code, effect.detail);
        return null;
      case "schedule-timer":
        this.#timer(effect.purpose, effect.delayMs);
        return null;
      default:
        return effect satisfies never;
    }
  }

  #timer(purpose: "periodic-pull" | "retry" | "reply", delayMs: number, effect?: number): void {
    clearTimeout(this.#timers.get(purpose));
    // A test never waits for the retry timer's real length.
    const wait = purpose === "retry" ? 50 : delayMs;
    const fire = (): void => {
      this.#timers.delete(purpose);
      this.#give({ kind: "timer", purpose, ...(effect === undefined ? {} : { effect }) });
    };
    this.#timers.set(purpose, setTimeout(fire, wait));
  }

  /** Any answer that is not the machine's own counts as a lost connection. */
  async #exchange(request: Request): Promise<Response | null> {
    const raw = await this.#post(request, true);
    if (raw === null) return null;
    const decoded = decodeResponse(raw);
    if (!decoded.ok) throw new Error(decoded.reason);
    return decoded.value;
  }

  async #post(request: Request, withToken: boolean): Promise<unknown> {
    const token = this.#identity.token();
    try {
      const answer = await fetch(`${this.#url}/sync/${request.kind}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(withToken && token !== null ? { authorization: `Bearer ${token}` } : {}),
        },
        body: toMessageText(encodeRequest(request)),
      });
      const body: unknown = await answer.json();
      if (answer.status === 200) return body;
      // What a plugin can show its user.
      this.refused.push(String((body as { message?: unknown }).message ?? ""));
      return null;
    } catch {
      return null;
    }
  }
}
