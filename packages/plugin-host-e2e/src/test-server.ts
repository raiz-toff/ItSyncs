/**
 * A server for tests of the host: the real server machine over its in-memory doubles, behind the
 * host's HTTP and socket ports. It speaks the wire protocol's bytes in both directions.
 */

import type { HttpAnswer, HttpPort } from "@obsidockd/plugin-host";
import { type FakeClock, shown } from "@obsidockd/plugin-host/testing";
import {
  type CapabilitiesResponse,
  type DeviceId,
  decodeResponse,
  defaultVersionRegistry,
  type EpochId,
  encodeCapabilitiesResponse,
  encodeHint,
  encodeResponse,
  type PathPolicy,
  type Response,
  type ServerEnv,
  toMessageText,
  toSafeCount,
  toSeq,
  toServerTimeMs,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  FixedSecretCrypto,
  RevisionSuffixCopyPath,
  ScriptedMergePolicy,
} from "@obsidockd/protocol/testing";
import { type ServerEffect, type ServerInput, serverMachine } from "@obsidockd/server-core";
import { genesis, genesisPosition } from "@obsidockd/server-core/journal";
import {
  AcceptAllAuth,
  InMemoryServerStore,
  RecordingAlertSink,
  ScriptedDeleteGuard,
  ScriptedRestoreEvidence,
  ScriptedRetention,
} from "@obsidockd/server-core/testing";

export const VAULT: VaultId = "vault-1";
export const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
export const CHUNK_SIZE = 65_536;

/** What becomes of one request. */
export type Fate = "answer" | "lose-request" | "lose-answer" | "hang" | { readonly status: number };

export class TestServer {
  readonly clock: FakeClock;
  readonly store: InMemoryServerStore;
  readonly auth = new AcceptAllAuth(EPOCH);
  readonly alerts = new RecordingAlertSink();
  readonly #retention: ScriptedRetention;
  readonly #evidence = new ScriptedRestoreEvidence();
  readonly #guard = new ScriptedDeleteGuard();
  readonly #merge = new ScriptedMergePolicy();
  readonly #env: ServerEnv;
  #state: unknown;
  readonly #inputs: ServerInput[] = [];
  #stepping = false;
  #connections = 0;
  readonly #waiting = new Map<string, (answer: HttpAnswer) => void>();
  readonly #live = new Map<DeviceId, (text: string) => void>();
  /** Decides each request as it leaves. Defaults to an answer. */
  fate: (kind: string, device: string | null) => Fate = () => "answer";
  latencyMs = 5;
  /** Changes an answer before it is sent: a server that is hostile or taken over. */
  tamper: (response: Response) => Response = (response) => response;
  /** Every request that reached the server, in order. */
  readonly requests: { readonly kind: string; readonly body: Record<string, unknown> }[] = [];
  /** Every answer, in order. */
  readonly answers: Response[] = [];

  constructor(clock: FakeClock, paths: PathPolicy) {
    this.clock = clock;
    this.store = new InMemoryServerStore({
      meta: {
        currentEpoch: EPOCH,
        secretGeneration: toSafeCount(1),
        secretReplaced: false,
        syncHold: null,
        evidenceAcceptPending: false,
        devicesSuspendedSince: null,
      },
    });
    this.store.plainPaths(VAULT);
    this.#retention = new ScriptedRetention({
      source: { contentHeld: (vault, hash) => this.store.contentHeld(vault, hash) },
    });
    this.store.commit({
      vault: VAULT,
      expect: { head: toSeq(0n), files: [] },
      vaultUpdate: {
        nextSeq: toSeq(1n),
        head: toSeq(0n),
        headCheck: genesis(VAULT),
        entryCount: toSafeCount(0),
      },
      position: genesisPosition(VAULT),
      epochs: [
        {
          epoch: EPOCH,
          status: "current",
          origin: "issued",
          cause: "first-start",
          createdAt: toServerTimeMs(0),
        },
      ],
    } as never);
    let counter = 0;
    this.#env = {
      random: (bytes) => {
        counter++;
        const out = new Uint8Array(bytes);
        for (let i = 0; i < 4 && i < bytes; i++) out[i] = (counter >>> (8 * i)) & 0xff;
        out[bytes - 1] = 0x5e;
        return out;
      },
      nowMs: () => toServerTimeMs(clock.nowMs()),
    };
    this.#state = serverMachine.start({
      paths,
      conflictCopyPaths: new RevisionSuffixCopyPath(),
      versions: defaultVersionRegistry(),
      cryptoPort: new FixedSecretCrypto(),
      chunkSize: CHUNK_SIZE,
      liveUpdateConnection: (device: DeviceId) => `live:${device}`,
    } as never);
    this.input({ kind: "start" });
  }

  tokenFor(device: DeviceId): string {
    return this.auth.tokenFor(device, VAULT);
  }

  /** The plain files, as `shown` shows them. */
  files(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const path of [...this.store.plainPaths(VAULT)].sort()) {
      const bytes = this.store.userRead(VAULT, path as VaultPath);
      if (bytes !== null) out[path] = shown(bytes);
    }
    return out;
  }

  // The network.

  /** The HTTP port of one device. */
  http(device: DeviceId): HttpPort {
    return {
      post: (url, headers, body) => {
        const kind = url.slice(url.lastIndexOf("/") + 1);
        const fate = this.fate(kind, device);
        const answer = new Promise<HttpAnswer>((resolve, reject) => {
          const fail = (): void => reject(new Error("the connection was lost"));
          if (fate === "hang") return;
          if (typeof fate === "object") {
            this.clock.setTimer(() => resolve({ status: fate.status, text: "" }), this.latencyMs);
            return;
          }
          if (fate === "lose-request") {
            this.clock.setTimer(fail, this.latencyMs);
            return;
          }
          this.clock.setTimer(() => {
            this.#receive(headers, body, (text) => {
              const back = fate === "lose-answer" ? fail : () => resolve(text);
              this.clock.setTimer(back, this.latencyMs);
            });
          }, this.latencyMs);
        });
        return { answer, abandon: () => {} };
      },
    };
  }

  /** The device's hint socket. The result closes it. */
  openLive(device: DeviceId, deliver: (text: string) => void): () => void {
    this.#live.set(device, deliver);
    return () => {
      if (this.#live.get(device) === deliver) this.#live.delete(device);
    };
  }

  #receive(
    headers: Readonly<Record<string, string>>,
    text: string,
    answer: (answer: HttpAnswer) => void,
  ): void {
    const connection = `c${++this.#connections}`;
    const bearer = headers.Authorization;
    const token = bearer === undefined ? null : bearer.slice("Bearer ".length);
    const body = JSON.parse(text) as Record<string, unknown>;
    this.requests.push({ kind: String(body.kind), body });
    this.#waiting.set(connection, answer);
    this.input({ kind: "request", connection, token, body });
  }

  // The machine.

  input(input: ServerInput): void {
    this.#inputs.push(input);
    if (this.#stepping) return;
    this.#stepping = true;
    try {
      for (let next = this.#inputs.shift(); next !== undefined; next = this.#inputs.shift()) {
        const { state, effects } = serverMachine.step(this.#state as never, next, this.#env);
        this.#state = state;
        for (const effect of effects) this.#launch(effect);
      }
    } finally {
      this.#stepping = false;
    }
  }

  #launch(effect: ServerEffect): void {
    const value = this.#perform(effect);
    this.#inputs.push({
      kind: "effect-result",
      id: effect.id,
      result: { effect: effect.kind, value: value === undefined ? null : value },
    } as ServerInput);
  }

  #perform(effect: ServerEffect): unknown {
    const { store } = this;
    switch (effect.kind) {
      case "load-boot":
        return store.loadBoot();
      case "startup-check":
        return this.#evidence.startupCheck();
      case "read-pending":
        return store.readPending(effect.vault);
      case "disk-check":
        return store.scanDisk(effect.vault);
      case "consult-disk-guard":
        return this.#guard.consultDiskChanges(effect.batch);
      case "authenticate":
        return this.auth.authenticate(effect.token, effect.vault);
      case "read-request-facts":
        return {
          facts: store.readRequestFacts(effect.query),
          floor: this.#retention.floor(effect.query.vault),
        };
      case "read-op-facts":
        return {
          facts: store.readOpFacts(effect.query),
          floor: this.#retention.floor(effect.query.vault),
        };
      case "read-page":
        return store.readPage(effect.query);
      case "read-manifest":
        return store.readManifest(effect.query);
      case "read-state-at":
        return store.readStateAt(effect.query);
      case "read-device-states":
        return {
          states: store.readDeviceStates(effect.vault),
          floor: this.#retention.floor(effect.vault),
        };
      case "read-content":
        return store.readContent(effect.range);
      case "consult-guard":
        return this.#guard.consult(effect.request);
      case "validate-merge":
        return effect.check === "mergeability"
          ? this.#merge.mergeability(effect.path)
          : this.#merge.validate({ path: effect.path, content: effect.content });
      case "open-upload":
        return store.openUpload(effect.command);
      case "put-chunk":
        return store.putChunk(effect.command);
      case "store-content":
        return store.storeContent(effect.command);
      case "commit":
        return store.commit(effect.transaction);
      case "apply-plain-file":
        return store.applyPlainFile(effect.step);
      case "bind-lineage":
        return this.auth.bindLineage(effect.device, effect.lineage);
      case "record-evidence":
        return this.#evidence.recordServed(effect.served);
      case "accept-journal":
        return this.#evidence.acceptJournal(effect.served);
      case "adopt-volume":
        return this.#evidence.adoptVolume();
      case "run-retention":
        return this.#retention.runMaintenance(effect.vault);
      case "send":
        this.#send(effect);
        return null;
      case "alert":
        this.alerts.alert(effect.alert);
        return null;
      case "schedule-timer":
        this.clock.setTimer(
          () => this.input({ kind: "timer", purpose: effect.purpose }),
          effect.delayMs,
        );
        return null;
      default:
        return effect satisfies never;
    }
  }

  #send(effect: Extract<ServerEffect, { kind: "send" }>): void {
    const { message } = effect;
    switch (message.to) {
      case "connection": {
        const response = this.tamper(message.response);
        const encoded = encodeResponse(response);
        const decoded = decodeResponse(JSON.parse(toMessageText(encoded)));
        if (!decoded.ok) throw new Error(`the server sent what no device reads: ${decoded.reason}`);
        this.answers.push(response);
        this.#answer(message.connection, encoded);
        return;
      }
      case "capabilities":
        this.#answer(
          message.connection,
          encodeCapabilitiesResponse(message.capabilities as CapabilitiesResponse),
        );
        return;
      case "live-update": {
        const device = message.connection.slice("live:".length) as DeviceId;
        const text = toMessageText(encodeHint(message.hint));
        this.clock.setTimer(() => this.#live.get(device)?.(text), this.latencyMs);
        return;
      }
      case "initiator":
        return;
      default:
        message satisfies never;
    }
  }

  #answer(connection: string, encoded: unknown): void {
    const answer = this.#waiting.get(connection);
    this.#waiting.delete(connection);
    answer?.({ status: 200, text: toMessageText(encoded) });
  }
}
