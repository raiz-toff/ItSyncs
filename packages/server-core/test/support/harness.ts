/**
 * Runs the real server machine against the real doubles, one effect at a time, and checks rules
 * M1 to M3 on every step. Each effect is performed as soon as it is emitted, and its result is the
 * next input, so a test reads like a script of what the server did.
 */
import assert from "node:assert/strict";
import {
  breaksDurableEffectRule,
  type ContentHash,
  type DeviceId,
  defaultVersionRegistry,
  type EpochId,
  encodeResponse,
  type JournalPosition,
  type LineageId,
  type Operation,
  type PullPage,
  type PushResponse,
  type Response,
  type SequencedRequest,
  type ServerEnv,
  type Step,
  sha256ContentHash,
  toByteSize,
  toSafeCount,
  toSeq,
  toServerTimeMs,
  type VersionRegistry,
} from "@obsidockd/protocol";
import {
  RevisionSuffixCopyPath,
  ScriptedMergePolicy,
  type ScriptedMergePolicyOptions,
  ScriptedPathPolicy,
} from "@obsidockd/protocol/testing";
import type { ServerMachineConfig } from "#src/config.js";
import type { OutboundMessage, ServerEffect, ServerEffectResult } from "#src/effects.js";
import { genesis } from "#src/journal/chain.js";
import { genesisPosition } from "#src/journal/positions.js";
import { type ServerInput, type ServerState, serverMachine, settle } from "#src/machine.js";
import type { CommitTransaction, OwnerAlert, ServerMeta } from "#src/ports/index.js";
import {
  AcceptAllAuth,
  InMemoryServerStore,
  RecordingAlertSink,
  ScriptedDeleteGuard,
  ScriptedRestoreEvidence,
  ScriptedRetention,
} from "#src/testing/index.js";
import { E1, PORT, REPORT, type Signer, signer, VAULT, wire } from "./requests.js";

export const LIVE = (device: DeviceId): string => `live:${device}`;

export interface HarnessOptions {
  readonly paths?: ScriptedPathPolicy;
  readonly copyPaths?: RevisionSuffixCopyPath;
  readonly chunkSize?: number;
  /** The server takes content inside a push, up to these limits. Absent: it takes none. */
  readonly inlineContent?: { readonly maxContentBytes: number; readonly maxRequestBytes: number };
  /** The server answers many contents in one download, up to these limits. Absent: one at a time. */
  readonly downloadMany?: { readonly maxContents: number; readonly maxBytes: number };
  readonly retentionIntervalMs?: number;
  readonly deviceStateIntervalMs?: number;
  /** Leave the vault unopened and the device records absent. */
  readonly bare?: boolean;
  /** Scripts the merge policy the `validate-merge` effect asks (Table M rows 3 and 4). */
  readonly merge?: ScriptedMergePolicyOptions;
  /** The supported versions. Defaults to the shipped registry, version 1 alone. */
  readonly versions?: VersionRegistry;
}

/** The answers one connection received. */
export interface Exchange {
  readonly responses: Response[];
}

export class Harness {
  readonly config: ServerMachineConfig;
  store: InMemoryServerStore;
  readonly retention: ScriptedRetention;
  readonly evidence = new ScriptedRestoreEvidence();
  readonly auth = new AcceptAllAuth(E1);
  readonly guard = new ScriptedDeleteGuard();
  readonly alertSink = new RecordingAlertSink();
  readonly merge: ScriptedMergePolicy;
  state: ServerState;
  readonly effects: ServerEffect[] = [];
  readonly sent: OutboundMessage[] = [];
  readonly timers: { purpose: string; delayMs: number }[] = [];
  /** Runs once, just before the next commit reaches the store, like a concurrent writer. */
  beforeCommit: ((transaction: CommitTransaction) => void) | null = null;
  #queue: ServerEffect[] = [];
  #now = 10_000;
  #random = 1;
  #open = new Map<string, ServerEffect>();

  constructor(options: HarnessOptions = {}) {
    this.merge = new ScriptedMergePolicy(options.merge);
    this.config = {
      paths: options.paths ?? new ScriptedPathPolicy(),
      conflictCopyPaths: options.copyPaths ?? new RevisionSuffixCopyPath(),
      versions: options.versions ?? defaultVersionRegistry(),
      cryptoPort: PORT,
      liveUpdateConnection: LIVE,
      ...(options.chunkSize === undefined ? {} : { chunkSize: options.chunkSize }),
      ...(options.inlineContent === undefined ? {} : { inlineContent: options.inlineContent }),
      ...(options.downloadMany === undefined ? {} : { downloadMany: options.downloadMany }),
      ...(options.retentionIntervalMs === undefined
        ? {}
        : { retentionIntervalMs: options.retentionIntervalMs }),
      ...(options.deviceStateIntervalMs === undefined
        ? {}
        : { deviceStateIntervalMs: options.deviceStateIntervalMs }),
    };
    this.store = new InMemoryServerStore({ meta: firstMeta() });
    this.retention = new ScriptedRetention({
      source: { contentHeld: (vault, hash) => this.store.contentHeld(vault, hash) },
    });
    if (options.bare !== true) this.seed();
    this.state = serverMachine.start(this.config);
  }

  get env(): ServerEnv {
    return {
      random: (bytes) => {
        const out = new Uint8Array(bytes);
        let value = this.#random++;
        for (let i = bytes - 1; i >= 0 && value > 0; i--) {
          out[i] = value & 255;
          value = Math.floor(value / 256);
        }
        return out;
      },
      nowMs: () => toServerTimeMs(this.#now),
    };
  }

  advanceClock(ms: number): void {
    this.#now += ms;
  }

  /** Opens the vault at head 0, and pairs devices A and B with their current lineages. */
  seed(): void {
    const commit = this.store.commit({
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
          epoch: E1,
          status: "current",
          origin: "issued",
          cause: "first-start",
          createdAt: toServerTimeMs(1),
        },
      ],
    });
    assert.equal(typeof commit, "object");
    this.pair("device-a", LINEAGE_A);
    this.pair("device-b", LINEAGE_B);
  }

  /** `through` names the vault whose transaction carries the record, so VAULT can stay unopened. */
  pair(device: DeviceId, lineage: LineageId, through = VAULT): void {
    const head = this.store.loadBoot().vaults.find((v) => v.vaultId === through)?.head;
    const result = this.store.commit({
      vault: through,
      expect: { head: head ?? toSeq(0n), files: [] },
      device: {
        deviceId: device,
        vaultId: VAULT,
        currentLineage: lineage,
        lastCounter: null,
        lastRequestDigest: null,
        lastDeclaredCursor: null,
        reconcileOpen: false,
        cursorAdvancedAt: null,
        lastAckAt: null,
        report: null,
        lastContactAt: null,
        lastRejection: null,
        flags: [],
      },
      lineages: [{ lineage, deviceId: device, epoch: E1, status: "current" }],
    });
    assert.equal(typeof result, "object");
  }

  /** Stores content the way a finished upload does. */
  hold(bytes: Uint8Array): ContentHash {
    const hash = sha256ContentHash(bytes);
    this.store.storeContent({
      vault: VAULT,
      hash,
      size: toByteSize(bytes.length),
      source: { kind: "bytes", bytes },
    });
    return hash;
  }

  step(input: ServerInput): ServerEffect[] {
    return this.#take(serverMachine.step(this.state, input, this.env));
  }

  /** Applies a machine function to the state, then settles it as a step would. */
  inject(change: (state: ServerState) => ServerState): ServerEffect[] {
    return this.#take(settle(change(this.state)));
  }

  #take(out: Step<ServerState, ServerEffect>): ServerEffect[] {
    assert.equal(
      breaksDurableEffectRule(out.effects),
      false,
      "M3: a durable effect left with others",
    );
    for (const effect of out.effects) {
      assert.deepEqual(structuredClone(effect), effect, "M2: an effect is plain data");
      for (const open of this.#open.values()) {
        assert.notEqual(open.lane, effect.lane, `M3: ${effect.kind} left a busy lane`);
      }
      this.#open.set(String(effect.id), effect);
      this.effects.push(effect);
    }
    this.state = out.state;
    this.#queue.push(...out.effects);
    return [...out.effects];
  }

  /** Performs every effect until none is left. */
  pump(limit = 10_000): void {
    for (let i = 0; i < limit; i++) {
      const effect = this.#queue.shift();
      if (effect === undefined) return;
      this.#open.delete(String(effect.id));
      const value = this.perform(effect);
      this.step({
        kind: "effect-result",
        id: effect.id,
        result: { effect: effect.kind, value } as ServerEffectResult,
      });
    }
    assert.fail("the server never went idle");
  }

  /** Runs `hook` once, just before the next effect of this kind is performed. */
  before(kind: ServerEffect["kind"], hook: (effect: ServerEffect) => void): void {
    this.#before.set(kind, hook);
  }

  #before = new Map<string, (effect: ServerEffect) => void>();

  perform(effect: ServerEffect): unknown {
    const hook = this.#before.get(effect.kind);
    if (hook !== undefined) {
      this.#before.delete(effect.kind);
      hook(effect);
    }
    const { store, retention, evidence, auth, guard, merge } = this;
    switch (effect.kind) {
      case "load-boot":
        return store.loadBoot();
      case "startup-check":
        return evidence.startupCheck();
      case "read-pending":
        return store.readPending(effect.vault);
      case "disk-check":
        return store.scanDisk(effect.vault);
      case "consult-disk-guard":
        return guard.consultDiskChanges(effect.batch);
      case "authenticate":
        return auth.authenticate(effect.token, effect.vault);
      case "read-request-facts":
        return {
          facts: store.readRequestFacts(effect.query),
          floor: retention.floor(effect.query.vault),
        };
      case "read-op-facts":
        return {
          facts: store.readOpFacts(effect.query),
          floor: retention.floor(effect.query.vault),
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
          floor: retention.floor(effect.vault),
        };
      case "read-content":
        return store.readContent(effect.range);
      case "consult-guard":
        return guard.consult(effect.request);
      case "validate-merge":
        if (effect.check === "mergeability") return merge.mergeability(effect.path);
        return merge.validate({ path: effect.path, content: effect.content });
      case "open-upload":
        store.setNow(this.#now);
        return store.openUpload(effect.command);
      case "put-chunk":
        store.setNow(this.#now);
        return store.putChunk(effect.command);
      case "store-content":
        store.storeContent(effect.command);
        return null;
      case "commit": {
        const hook = this.beforeCommit;
        this.beforeCommit = null;
        hook?.(effect.transaction);
        const receipt = store.commit(effect.transaction);
        // The evidence double models the journal it is told about, as the kernel tells it.
        if (typeof receipt === "object" && effect.transaction.vaultUpdate !== undefined) {
          const epoch = store.loadBoot().meta.currentEpoch;
          const vaults = [{ vault: effect.transaction.vault, ...receipt }];
          evidence.commitJournal({ epoch, vaults });
        }
        return receipt;
      }
      case "apply-plain-file":
        return store.applyPlainFile(effect.step);
      case "bind-lineage":
        auth.bindLineage(effect.device, effect.lineage);
        return null;
      case "record-evidence":
        evidence.recordServed(effect.served);
        return null;
      case "accept-journal":
        evidence.acceptJournal(effect.served);
        return null;
      case "adopt-volume":
        evidence.adoptVolume();
        return null;
      case "run-retention":
        retention.runMaintenance(effect.vault);
        return null;
      case "send":
        if (effect.message.to === "connection") {
          // Every response must be complete enough for the real codec (FR-017, wire section 5).
          const response = effect.message.response;
          const codec = this.config.versions.codec(response.version);
          (codec === null ? encodeResponse : codec.encodeResponse)(response);
        }
        this.sent.push(effect.message);
        return null;
      case "alert":
        this.alertSink.alert(effect.alert);
        return null;
      case "schedule-timer":
        this.timers.push({ purpose: effect.purpose, delayMs: effect.delayMs });
        return null;
      default:
        return effect satisfies never;
    }
  }

  start(): this {
    this.step({ kind: "start" });
    this.pump();
    return this;
  }

  /** A crash: the machine and every effect in flight are lost, and the store loses what it had not flushed. */
  restart(): this {
    this.#queue = [];
    this.#open.clear();
    this.store = this.store.crash();
    this.state = serverMachine.start(this.config);
    return this.start();
  }

  alerts(): readonly OwnerAlert[] {
    return this.alertSink.alerts();
  }

  /** Sends one request on a fresh connection and returns what came back on it. */
  request(body: unknown, token: string | null, connection = `c${this.effects.length}`): Response[] {
    this.step({ kind: "request", connection, token, body });
    this.pump();
    return this.sent.flatMap((message) =>
      message.to === "connection" && message.connection === connection ? [message.response] : [],
    );
  }

  hints(): OutboundMessage[] {
    return this.sent.filter((message) => message.to === "live-update");
  }

  /** A device with its own signer, counter, cursor and seen position. */
  device(name: DeviceId = "device-a", lineage?: LineageId): Device {
    return new Device(this, name, lineage ?? (name === "device-b" ? LINEAGE_B : LINEAGE_A));
  }
}

export const LINEAGE_A = "AQEBAQEBAQEBAQEBAQEBAQ" as LineageId;
export const LINEAGE_B = "BQUFBQUFBQUFBQUFBQUFBQ" as LineageId;

function firstMeta(): ServerMeta {
  return {
    currentEpoch: E1,
    secretGeneration: toSafeCount(1),
    secretReplaced: false,
    syncHold: null,
    evidenceAcceptPending: false,
    devicesSuspendedSince: null,
  };
}

/** Plays a device: signs, counts and keeps its positions as a real device would. */
export class Device {
  readonly sign: Signer;
  readonly token: string;
  counter = 1n;
  cursor: JournalPosition;
  seen: JournalPosition;
  readonly lineage: LineageId;
  readonly epoch: EpochId = E1;
  readonly harness: Harness;
  readonly name: DeviceId;

  constructor(harness: Harness, name: DeviceId, lineage: LineageId) {
    this.harness = harness;
    this.name = name;
    this.sign = signer(name);
    this.lineage = lineage;
    this.token = harness.auth.tokenFor(name, VAULT);
    this.cursor = this.sign.position(0n, genesis(VAULT));
    this.seen = this.cursor;
  }

  envelope() {
    this.counter++;
    return {
      version: 1,
      vault: VAULT,
      epoch: this.sign.epoch(this.epoch),
      nonce: { lineage: this.sign.lineage(this.lineage, this.epoch), counter: this.counter },
      cursor: this.cursor,
      seen: this.seen,
      report: REPORT,
    };
  }

  /** The wire body of a request, built and counted, ready to send or to send again. */
  pushBody(operations: Operation[]): unknown {
    return wire({ ...this.envelope(), kind: "push", operations } as SequencedRequest);
  }

  pullBody(memberOffset: number | null = null, pageSize: number | null = null): unknown {
    return wire({ ...this.envelope(), kind: "pull", memberOffset, pageSize } as SequencedRequest);
  }

  send(body: unknown): Response {
    const responses = this.harness.request(body, this.token);
    assert.equal(responses.length, 1, "one answer per request");
    const response = responses[0] as Response;
    if ("seen" in response) this.seen = response.seen;
    return response;
  }

  push(operations: Operation[]): PushResponse {
    const response = this.send(this.pushBody(operations));
    assert.equal(
      response.kind,
      "push-result",
      JSON.stringify(response, (_k, v) => (typeof v === "bigint" ? `${v}` : v)),
    );
    return response as PushResponse;
  }

  pull(memberOffset: number | null = null, pageSize: number | null = null): PullPage {
    const response = this.send(this.pullBody(memberOffset, pageSize));
    assert.equal(
      response.kind,
      "pull-page",
      JSON.stringify(response, (_k, v) => (typeof v === "bigint" ? `${v}` : v)),
    );
    const page = response as PullPage;
    if (page.continuation === null) this.cursor = page.end;
    return page;
  }

  /** Pulls until no page says more remain, following continuations. */
  pullAll(pageSize: number | null = null): PullPage[] {
    const pages: PullPage[] = [];
    let offset: number | null = null;
    for (let i = 0; i < 100; i++) {
      const page = this.pull(offset, pageSize);
      pages.push(page);
      offset = page.continuation === null ? null : page.continuation.memberOffset;
      if (!page.more) return pages;
    }
    assert.fail("the pull never ended");
  }
}
