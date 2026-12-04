/**
 * A synchronous driver for device tests. It runs the real machine against the real doubles
 * (`InMemoryDeviceStore`, `LocalVaultDouble`, `Sha256ContentHasher`), checks rules M2 and M3 on
 * every step, and lets a test stop before any effect to crash the device there.
 */
import assert from "node:assert/strict";
import {
  type AuthTag,
  type Binding,
  breaksDurableEffectRule,
  type CapabilitiesRequest,
  type ContentHash,
  type Counter,
  type DeviceEnv,
  type DeviceSyncState,
  defaultVersionRegistry,
  type EpochId,
  type FileId,
  type HistoryCheck,
  type JournalPosition,
  type MergePolicy,
  type MergeResult,
  type OperationResult,
  type PresentedEntry,
  type PullPage,
  type PushResponse,
  type QueueItem,
  type Rejection,
  type RejectionCode,
  type Response,
  type RevisionId,
  type RevisionRef,
  type Seq,
  type SequencedRequest,
  sha256ContentHash,
  type TransferRequest,
  type ValidationResult,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  RevisionSuffixCopyPath,
  ScriptedMergePolicy,
  ScriptedPathPolicy,
} from "@obsidockd/protocol/testing";
import type { DeviceEffect, DeviceEffectResult } from "#src/effects.js";
import { type DeviceInput, deviceMachine } from "#src/machine.js";
import type { DeviceConfig } from "#src/settings.js";
import type { DeviceState } from "#src/state.js";
import {
  InMemoryDeviceStore,
  LocalVaultDouble,
  ScriptedDeviceCapabilities,
  type ScriptedDeviceCapabilitiesOptions,
  Sha256ContentHasher,
} from "#src/testing/index.js";

export const E1 = "11111111-1111-4111-8111-111111111111" as EpochId;
export const E2 = "22222222-2222-4222-8222-222222222222" as EpochId;
export const TAG = "tag" as AuthTag;

export const text = (value: string): Uint8Array => new TextEncoder().encode(value);
export const hashOf = (value: string): ContentHash => sha256ContentHash(text(value));
export const path = (value: string): VaultPath => value as VaultPath;
export const fileId = (value: string): FileId => value as FileId;
export const seq = (value: number | bigint): Seq => BigInt(value) as Seq;
export const rev = (id: string, epoch: EpochId = E1): RevisionRef => ({
  revision: id as RevisionId,
  epoch,
});

export function pos(n: number | bigint, check = `c${n}`, epoch: EpochId = E1): JournalPosition {
  return { seq: seq(n), check: check as HistoryCheck, epoch, tag: TAG };
}

export const C1 = "content one";
export const C2 = "content two";
export const C3 = "content three";
export const C9 = "content nine";
export const F1 = fileId("F1");
export const A_MD = path("notes/a.md");
export const B_MD = path("notes/b.md");

export interface RigOptions {
  readonly capabilities?: ScriptedDeviceCapabilitiesOptions;
  readonly paths?: ScriptedPathPolicy;
  readonly chunkSize?: number;
  /** The protocol versions the device supports (`DeviceConfig.protocolVersions`). */
  readonly protocolVersions?: readonly number[];
  /** `DeviceConfig.batching`. */
  readonly batching?: boolean;
}

export function syncState(overrides: Partial<DeviceSyncState> = {}): DeviceSyncState {
  return {
    storeStamp: new Uint8Array(16).fill(7),
    epoch: { epoch: E1, tag: TAG },
    lineage: { lineage: "L1" as never, epoch: E1, tag: TAG },
    counter: 5n as Counter,
    cursor: pos(100),
    seen: pos(100),
    outstanding: null,
    lastPull: null,
    firstPullPending: false,
    coldStart: null,
    ...overrides,
  };
}

export function binding(overrides: Partial<Binding> & Pick<Binding, "fileId" | "path">): Binding {
  return {
    canonicalKey: overrides.path.toLowerCase() as never,
    base: rev("R1"),
    baseHash: hashOf(C1),
    heldContentSeq: seq(100),
    lastAck: null,
    appliedSeq: seq(100),
    needsCurrent: false,
    pending: null,
    ...overrides,
  };
}

/** A device that runs the real machine over the real doubles, one effect at a time. */
export class Rig {
  readonly disk = { tables: undefined as never };
  store: InMemoryDeviceStore;
  vault: LocalVaultDouble;
  readonly hasher = new Sha256ContentHasher();
  readonly capabilities: ScriptedDeviceCapabilities;
  readonly config: DeviceConfig;
  state: DeviceState;
  /** The effect emitted and not yet performed. */
  open: DeviceEffect | null = null;
  readonly sent: SequencedRequest[] = [];
  readonly transfers: TransferRequest[] = [];
  /** Capabilities requests the device sent (FR-094). The rig answers none on its own. */
  readonly capabilitiesAsked: CapabilitiesRequest[] = [];
  readonly notices: string[] = [];
  readonly timers: string[] = [];
  readonly emitted: DeviceEffect[] = [];
  respondTransfer: (request: TransferRequest) => Response | null = () => null;
  /** Performs `merge` and `validate`. Unscripted merges answer "conflict". */
  mergePolicy: MergePolicy = new ScriptedMergePolicy();
  #random = 0;
  readonly env: DeviceEnv = {
    random: (bytes) => {
      this.#random++;
      const out = new Uint8Array(bytes);
      out[0] = this.#random & 255;
      out[1] = (this.#random >> 8) & 255;
      return out;
    },
  };

  constructor(options: RigOptions = {}) {
    this.store = new InMemoryDeviceStore();
    this.vault = new LocalVaultDouble({ staged: (hash) => this.store.readStaged(hash) });
    this.capabilities = new ScriptedDeviceCapabilities(options.capabilities ?? {});
    this.config = {
      paths: options.paths ?? new ScriptedPathPolicy(),
      conflictCopyPaths: new RevisionSuffixCopyPath(),
      versions: defaultVersionRegistry(),
      capabilities: this.capabilities,
      ...(options.chunkSize === undefined ? {} : { chunkSize: options.chunkSize }),
      ...(options.protocolVersions === undefined
        ? {}
        : { protocolVersions: options.protocolVersions }),
      ...(options.batching === undefined ? {} : { batching: options.batching }),
    };
    this.state = deviceMachine.start(this.config);
  }

  /** A synced device: epoch E1, cursor and seen at 100, F1 at notes/a.md holding C1 at R1. */
  static synced(options: RigOptions = {}, extra: readonly Binding[] = []): Rig {
    const rig = new Rig(options);
    rig.seed([binding({ fileId: F1, path: A_MD }), ...extra]);
    rig.vault.seedFile(A_MD, text(C1));
    for (const b of extra) rig.vault.seedFile(b.path, text(C1));
    return rig;
  }

  seed(bindings: readonly Binding[] = [], state: DeviceSyncState = syncState()): void {
    this.store.commit({ state, putBindings: bindings });
  }

  /** One machine step, checking rules M2 and M3. */
  step(input: DeviceInput): DeviceEffect[] {
    const out = deviceMachine.step(this.state, input, this.env);
    assert.equal(
      breaksDurableEffectRule(out.effects),
      false,
      "M3: a durable effect left with another",
    );
    assert.ok(out.effects.length <= 1, "the device runs one lane");
    for (const effect of out.effects) {
      assert.equal(this.open, null, `M3: ${effect.kind} left with an effect in flight`);
      assert.deepEqual(structuredClone(effect), effect, "M2: an effect is plain data");
      this.open = effect;
      this.emitted.push(effect);
    }
    this.state = out.state;
    return [...out.effects];
  }

  /** Performs the open effect against the doubles and returns its result. */
  perform(effect: DeviceEffect): DeviceEffectResult {
    switch (effect.kind) {
      case "load-durable":
        return { effect: "load-durable", value: this.store.load() };
      case "read-capabilities":
        return { effect: "read-capabilities", value: this.capabilities.selectiveSyncRules() };
      case "device-commit":
        this.store.commit(effect.transaction);
        return { effect: "device-commit", value: null };
      case "stage-content":
        this.store.stage(effect.hash, effect.bytes);
        return { effect: "stage-content", value: null };
      case "hash-content":
        return { effect: "hash-content", value: this.hasher.hash(effect.bytes) as ContentHash };
      case "vault-read":
        return { effect: "vault-read", value: this.vault.read(effect.path) };
      case "vault-hash":
        return { effect: "vault-hash", value: this.vault.hash(effect.path) };
      case "vault-list":
        return { effect: "vault-list", value: this.vault.list() };
      case "read-staged":
        return {
          effect: "read-staged",
          value:
            effect.range === null
              ? this.store.readStaged(effect.hash)
              : this.store.readStaged(effect.hash, effect.range),
        };
      case "vault-apply":
        return { effect: "vault-apply", value: this.vault.applyIntent(effect.intent) };
      case "send":
        this.sent.push(effect.request);
        return { effect: "send", value: null };
      case "send-capabilities":
        this.capabilitiesAsked.push(effect.request);
        return { effect: "send-capabilities", value: null };
      case "transfer":
        this.transfers.push(effect.request);
        return { effect: "transfer", value: this.respondTransfer(effect.request) };
      case "notify-user":
        this.notices.push(effect.code);
        return { effect: "notify-user", value: null };
      case "report-status":
        return { effect: "report-status", value: null };
      case "schedule-timer":
        this.timers.push(effect.purpose);
        return { effect: "schedule-timer", value: null };
      case "request-held-choice":
        return { effect: "request-held-choice", value: null };
      case "merge":
        return { effect: "merge", value: this.mergePolicy.merge(effect.input) as MergeResult };
      case "validate":
        return {
          effect: "validate",
          value: this.mergePolicy.validate({
            path: effect.path,
            content: effect.content,
          }) as ValidationResult,
        };
      default:
        return effect satisfies never;
    }
  }

  /**
   * Performs effects until the machine is quiet, or until `stopBefore` matches the next effect,
   * which is then left open and unperformed.
   */
  run(stopBefore?: (effect: DeviceEffect) => boolean): DeviceEffect | null {
    for (let guard = 0; guard < 100_000; guard++) {
      const effect = this.open;
      if (effect === null) return null;
      if (stopBefore?.(effect) === true) return effect;
      const result = this.perform(effect);
      this.open = null;
      this.step({ kind: "effect-result", id: effect.id, result });
    }
    throw new Error("the device never became quiet");
  }

  input(input: DeviceInput, stopBefore?: (effect: DeviceEffect) => boolean): DeviceEffect | null {
    this.step(input);
    return this.run(stopBefore);
  }

  boot(stopBefore?: (effect: DeviceEffect) => boolean): DeviceEffect | null {
    return this.input({ kind: "start" }, stopBefore);
  }

  /** Boots and answers the start pull with an empty page, leaving the device idle. */
  ready(): this {
    this.boot();
    const pull = this.lastSent();
    assert.equal(pull.kind, "pull");
    this.input({ kind: "response", response: page(pull.nonce.counter, []) });
    return this;
  }

  /** Answers every outstanding pull with an empty page that ends at `end`. */
  answerPulls(end: JournalPosition = this.snapshot().state.cursor ?? pos(100)): void {
    for (let guard = 0; guard < 20; guard++) {
      if (this.state.awaiting?.kind !== "pull") return;
      const sync = this.snapshot().state;
      const cursor = sync.cursor ?? pos(100);
      const seen = sync.seen ?? end;
      const head = seen.seq > end.seq ? seen : end;
      this.input({
        kind: "response",
        response: page(this.counter(), [], { start: cursor, end, head }),
      });
    }
  }

  /** The operations of the newest push. */
  lastOps(): Extract<SequencedRequest, { kind: "push" }>["operations"] {
    const request = this.lastSent();
    assert.equal(request.kind, "push");
    return (request as Extract<SequencedRequest, { kind: "push" }>).operations;
  }

  /** Delivers every vault event that is due, as inputs, in order. */
  deliverEvents(stopBefore?: (effect: DeviceEffect) => boolean): void {
    this.vault.settle();
    for (const event of this.vault.takeEvents()) {
      this.step({ kind: "vault-event", event });
    }
    this.run(stopBefore);
  }

  /** Discards the machine and in-flight effects; the store and vault keep what was durable (M6). */
  crash(): void {
    this.store = this.store.crash();
    this.vault = this.vault.crash();
    this.vault.takeEvents();
    this.open = null;
    this.state = deviceMachine.start(this.config);
  }

  /** The newest sequenced request sent. */
  lastSent(): SequencedRequest {
    const request = this.sent[this.sent.length - 1];
    assert.ok(request !== undefined, "nothing was sent");
    return request;
  }

  snapshot() {
    const loaded = this.store.load();
    assert.ok(!("kind" in loaded), "the store is lost");
    return loaded;
  }

  queue(): QueueItem[] {
    return [...this.snapshot().queue];
  }

  bindingOf(file: FileId): Binding | undefined {
    return this.snapshot().bindings.find((b) => b.fileId === file);
  }

  read(at: VaultPath): string | null {
    const bytes = this.vault.read(at);
    return bytes === null ? null : new TextDecoder().decode(bytes);
  }

  /** The counter of the outstanding request, as the server would echo it. */
  counter(): Counter {
    return this.lastSent().nonce.counter;
  }
}

// Responses.

export function pushResult(
  counter: Counter,
  results: OperationResult[],
  seen: JournalPosition = pos(101),
  epoch: EpochId = E1,
): PushResponse {
  return {
    kind: "push-result",
    version: 1,
    epoch,
    signedEpoch: { epoch, tag: TAG },
    requestCounter: counter,
    results,
    seen,
  };
}

export function rejection(
  counter: Counter | null,
  code: RejectionCode,
  reason?: string,
): Rejection {
  return {
    kind: "rejection",
    version: 1,
    epoch: E1,
    signedEpoch: null,
    requestCounter: counter,
    code,
    ...(reason === undefined ? {} : { reason }),
  };
}

export function page(
  counter: Counter,
  entries: PresentedEntry[],
  fields: Partial<
    Pick<PullPage, "start" | "end" | "head" | "more" | "continuation" | "epoch">
  > = {},
): PullPage {
  const last = entries[entries.length - 1];
  const end = fields.end ?? (last === undefined ? pos(100) : pos(last.seq));
  return {
    kind: "pull-page",
    version: 1,
    epoch: fields.epoch ?? E1,
    signedEpoch: { epoch: fields.epoch ?? E1, tag: TAG },
    requestCounter: counter,
    start: fields.start ?? pos(100),
    end,
    entries,
    more: fields.more ?? false,
    remainingBeforePage: entries.length,
    head: fields.head ?? end,
    floor: seq(0),
    continuation: fields.continuation ?? null,
  };
}

export interface EntryFields {
  readonly seq: number;
  readonly file?: FileId;
  readonly revision?: string;
  readonly content?: string;
  readonly path?: VaultPath;
  readonly state?: "live" | "deleted";
  readonly changes?: ("content" | "path")[];
  readonly kind?: PresentedEntry["kind"];
}

export function entry(fields: EntryFields): PresentedEntry {
  const content = fields.content ?? C1;
  return {
    kind: fields.kind ?? (fields.state === "deleted" ? "delete" : "edit"),
    seq: seq(fields.seq),
    file: null,
    revisions: [
      {
        file: fields.file ?? F1,
        revision: rev(fields.revision ?? `R${fields.seq}`),
        hash: hashOf(content),
        size: text(content).length,
        path: fields.path ?? A_MD,
        state: fields.state ?? "live",
        changes: fields.changes ?? ["content"],
        role: "current",
      },
    ],
    members: [],
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

/** The server's answer when it does not hold what a download names, as server-core sends it. */
export function notHeld(): Response {
  return {
    kind: "download-not-held",
    version: 1,
    epoch: E1,
    signedEpoch: null,
    requestCounter: null,
  };
}

/** Serves downloads of the given contents by revision, by hash or as the current revision. */
export function serveContents(
  contents: ReadonlyMap<string, string>,
  current?: { revision: RevisionRef; path: VaultPath; content: string; state?: "live" | "deleted" },
): (request: TransferRequest) => Response | null {
  return (request) => {
    if (request.kind !== "download") return null;
    const source = request.source;
    let content: string | undefined;
    if ("revision" in source) content = contents.get(source.revision.revision);
    else if ("hash" in source) {
      content = [...contents.values()].find((value) => hashOf(value) === source.hash);
    } else content = current?.content;
    if (content === undefined) return notHeld();
    const bytes = text(content);
    const slice = bytes.slice(request.offset, request.offset + request.length);
    return {
      kind: "download",
      version: 1,
      epoch: E1,
      signedEpoch: null,
      requestCounter: null,
      hash: hashOf(content),
      offset: request.offset,
      totalSize: bytes.length,
      bytes: Buffer.from(slice).toString("base64"),
      ...("current" in source && current !== undefined
        ? {
            current: {
              revision: current.revision,
              path: current.path,
              state: current.state ?? "live",
            },
          }
        : {}),
    };
  };
}
