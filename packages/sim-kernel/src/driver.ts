/**
 * The effect driver: the one place machines meet the world, and the enforcer of the rules that make
 * a crash test honest (machine-interface rules M2, M3 and M6, simulation-kernel rules K2, K11, K12).
 *
 * An effect moves through three moments, and each is its own scheduled event:
 *
 * 1. emitted: the step returned it. The driver checks it and draws a delay and an instant.
 * 2. performed: at the drawn instant the double is called, so a read observes state and a write
 *    takes effect at that moment and no other.
 * 3. delivered: at the end of the delay the result reaches the machine as an input, after every
 *    other input due in that interval.
 *
 * A crash between the moments is therefore meaningful: before 2 the write never happened, and
 * between 2 and 3 it happened and nobody was told.
 */

import { type DeviceEffect, type DeviceInput, deviceMachine } from "@obsidockd/device-core";
import { SimulatedStoreCrash, SimulatedVaultCrash } from "@obsidockd/device-core/testing";
import {
  breaksDurableEffectRule,
  type CapabilitiesRequest,
  type CapabilitiesResponse,
  type ContentHasher,
  type DeviceCapabilitiesSource,
  type DeviceEnv,
  type DeviceIdentityPort,
  type DeviceStore,
  type HeldItemChoices,
  type Hint,
  isDurableEffectKind,
  type LocalVault,
  type Machine,
  type MachineConfig,
  type MergePolicy,
  type Request,
  type Response,
  type ServerEnv,
  type StatusSink,
  sha256,
  type TransferRequest,
  toServerTimeMs,
  utf8Encode,
} from "@obsidockd/protocol";
import { cloneData } from "@obsidockd/protocol/testing";
import {
  type AlertSink,
  type AuthPort,
  type CommitTransaction,
  type DeleteGuardPort,
  type RestoreEvidencePort,
  type RetentionPort,
  type ServerEffect,
  type ServerInput,
  type ServerStore,
  serverMachine,
} from "@obsidockd/server-core";
import { SimulatedServerCrash } from "@obsidockd/server-core/testing";
import { AmbientAccessError, isAmbientGuardActive, withAmbientGuard } from "./ambient-guard.js";
import { DeviceClocks } from "./clocks.js";
import { type CrashPointId, isCrashPointId } from "./crash-points.js";
import { FaultRegistry, type FaultSetup } from "./faults/registry.js";
import { NO_SERVER_STATE, type ServerStateHooks } from "./faults/restore-faults.js";
import {
  type ConnectionId,
  type LatencyRange,
  type NetworkEvent,
  type NetworkHost,
  type NetworkVersions,
  type NodeId,
  type OutboundFate,
  SERVER_NODE,
  SimNetwork,
} from "./network.js";
import {
  CORE_STREAM_LABELS,
  deviceRandomLabel,
  type RandomStream,
  RandomStreams,
  SERVER_RANDOM_LABEL,
} from "./rng.js";
import { Scheduler } from "./scheduler.js";
import { Trace, type TraceField, type TraceValue } from "./trace.js";

// Rule violations.

export type DriverViolation =
  /** An effect is not plain serialisable data with a usable `id`, `kind` and lane (M2). */
  | "m2-malformed-effect"
  /** A step emitted a durable effect together with another effect (M3). */
  | "m3-durable-not-alone"
  /** A lane emitted an effect before the result of its last one returned (M3). */
  | "m3-lane-busy"
  /** A step threw instead of handling its input (M7). */
  | "m7-step-threw"
  /** A machine's step returned a promise (K2). */
  | "k2-async-machine"
  /** A double returned a promise, or a result holding one (K2). */
  | "k2-async-double"
  /** A double returned something that is not plain data (M2). */
  | "m2-malformed-result"
  /** A `commit` changes a file its `expect` does not name (K12). */
  | "k12-missing-expect"
  /** A transfer lane emitted a durable effect that belongs to the write lane (FR-124). */
  | "fr124-outside-write-lane";

/** Thrown when a machine or double breaks a rule. The run has failed, and nothing is retried. */
export class DriverRuleError extends Error {
  override readonly name = "DriverRuleError";
  readonly violation: DriverViolation;
  readonly node: NodeId;

  constructor(violation: DriverViolation, node: NodeId, message: string, cause?: unknown) {
    super(`${violation} on ${node}: ${message}`, cause === undefined ? undefined : { cause });
    this.violation = violation;
    this.node = node;
  }
}

/** Thrown when a script asks the driver for something that cannot be done. */
export class DriverUsageError extends Error {
  override readonly name = "DriverUsageError";
}

// Ports.

export interface ServerPorts {
  readonly store: ServerStore;
  readonly retention: RetentionPort;
  readonly evidence: RestoreEvidencePort;
  readonly auth: AuthPort;
  readonly guard: DeleteGuardPort;
  readonly merge: MergePolicy;
  readonly alerts: AlertSink;
}

export interface DevicePorts {
  readonly store: DeviceStore;
  readonly vault: LocalVault;
  readonly hasher: ContentHasher;
  readonly capabilities: DeviceCapabilitiesSource;
  readonly merge: MergePolicy;
  readonly choices: HeldItemChoices;
  readonly status: StatusSink;
  readonly identity: DeviceIdentityPort;
}

export type ServerMachine = Machine<unknown, ServerInput, ServerEffect, ServerEnv>;
export type DeviceMachine = Machine<unknown, DeviceInput, DeviceEffect, DeviceEnv>;

export interface ServerNodeOptions {
  readonly config: MachineConfig;
  readonly ports: ServerPorts;
  /** Defaults to the real machine. A wrapper is how a test or planted fault misbehaves. */
  readonly machine?: ServerMachine;
  /** Opens the doubles again after a crash, so what was not flushed is gone. */
  readonly reopen?: (ports: ServerPorts) => ServerPorts;
}

export interface DeviceNodeOptions {
  readonly id: NodeId;
  readonly config: MachineConfig;
  readonly ports: DevicePorts;
  readonly machine?: DeviceMachine;
  readonly reopen?: (ports: DevicePorts) => DevicePorts;
}

/**
 * What the kernel's independent record is told. Every hook only observes: it is called with what
 * really crossed the wire or really happened to a node, and it cannot change the run.
 */
export interface DriverObserver {
  /** A device put a sequenced request on the wire. */
  requestSent?(device: NodeId, request: Request): void;
  /** A request reached the server, before the machine saw it. */
  requestArrived?(connection: ConnectionId, token: string | null, body: unknown): void;
  /** Any input reached the running server, before the machine saw it. */
  serverInput?(input: { readonly kind: string }): void;
  /** The server's write lane emitted an effect, which has not been performed yet. */
  writeLaneEffect?(kind: string): void;
  /** A server step ended with nothing in flight in the write lane. */
  writeLaneIdle?(): void;
  /** The server answered on a connection. */
  responseSent?(connection: ConnectionId, response: Response): void;
  /** A response reached a device, before the machine saw it. */
  responseArrived?(device: NodeId, response: Response): void;
  /**
   * The response to a transfer is handed to the device machine that asked for it, before the
   * machine sees it. Not called for a transfer that failed, or whose device crashed first.
   */
  transferDelivered?(device: NodeId, request: TransferRequest, response: Response): void;
  /** The server sent a live-update hint on a connection. */
  hintSent?(connection: ConnectionId, hint: Hint): void;
  /** A device put a capabilities request on the wire (FR-094). */
  capabilitiesRequested?(device: NodeId, request: CapabilitiesRequest): void;
  /** The server answered a capabilities request on its connection. */
  capabilitiesSent?(connection: ConnectionId, capabilities: CapabilitiesResponse): void;
  /** A capabilities answer reached the device that asked, before the machine saw it. */
  capabilitiesArrived?(device: NodeId, capabilities: CapabilitiesResponse): void;
  /** A node's machine was started. The first start has `incarnation` 1. */
  nodeStarted?(node: NodeId, incarnation: number): void;
  /** A node crashed, at a named point when one was armed. */
  nodeCrashed?(node: NodeId, point: CrashPointId | null): void;
}

export interface EffectDriverOptions {
  /** Unsigned 32-bit. Every random choice of the run derives from it (K4). */
  readonly seed: number;
  readonly server: ServerNodeOptions;
  readonly devices: readonly DeviceNodeOptions[];
  /** The delay before an effect's result is delivered. At least 1 ms, so an interval exists. */
  readonly effectLatency?: LatencyRange;
  readonly networkLatency?: LatencyRange;
  readonly failureDetectMs?: number;
  /** The server clock's reading at virtual time zero. */
  readonly serverClockStartMs?: number;
  readonly captureTrace?: boolean;
  readonly observer?: DriverObserver;
  /** Fault types to register, each disabled unless enabled here. Defaults to none. */
  readonly faults?: FaultSetup;
  /** What the device faults do to a device's durable state. Needed only when one fires. */
  readonly deviceState?: DeviceStateHooks;
  /** The server's durable state, for the restore fault types. Defaults to none. */
  readonly serverState?: ServerStateHooks;
  /** Protocol versions on the wire beyond the shipped one. Defaults to version 1 alone. */
  readonly networkVersions?: NetworkVersions;
}

/**
 * The run's hands on a device's durable state, which the driver itself never holds. Each is called
 * by the driver at the moment a device fault fires, and records what it did in the ghost ledger.
 */
export interface DeviceStateHooks {
  /** Destroys the store of a device that has just crashed. Its vault and identity stay. */
  loseState(device: NodeId): void;
  /**
   * Copies the durable store, the vault and the identity of `source` onto `target`, a device that
   * has never started, as an image of one machine restored onto another would.
   */
  clone(source: NodeId, target: NodeId): void;
}

export const DEFAULT_EFFECT_LATENCY: LatencyRange = { minMs: 1, maxMs: 20 };

// Crash points.

type ServerSend = Extract<ServerEffect, { kind: "send" }>;

export type CrashPhase =
  /** An input reached the node, and the machine has not seen it. */
  | "input-received"
  /** A step emitted the effect, and it has not been performed. */
  | "effect-emitted"
  /** A double crashed while performing the effect. */
  | "effect-inside"
  /** The effect took effect, and its result has not been delivered. */
  | "effect-performed"
  /** The machine took the result, and nothing it emitted in reply has been performed. */
  | "result-delivered";

export interface CrashContext {
  readonly node: NodeId;
  readonly phase: CrashPhase;
  /** The input kind for `input-received`, otherwise the effect kind. */
  readonly kind: string;
  readonly subject: unknown;
}

/** Where a named crash point falls in the life of an input or effect. */
export interface CrashBoundary {
  readonly phase: CrashPhase;
  readonly kind: string;
  /** Crashes at this matching occurrence, counted from 1. */
  readonly occurrence?: number;
  readonly where?: (context: CrashContext) => boolean;
}

export interface CrashPlan {
  readonly node: NodeId;
  readonly point: CrashPointId;
  /** Required for a point with no entry in `CRASH_BOUNDARIES`. */
  readonly at?: CrashBoundary;
  /** What happens to messages the node had already sent. Defaults to `drop`. */
  readonly outbound?: OutboundFate;
}

/** A crash a random fault type chose, and when the driver brings the node back. */
export interface RandomCrash {
  /** What happens to messages the node had already sent. */
  readonly outbound: OutboundFate;
  /** How long the node stays down before the driver restarts it. At least 1 ms. */
  readonly downMs: number;
}

/**
 * A source of random crashes: one registered fault type, drawing only from its own `fault:<id>`
 * stream (FR-110). At every crash boundary of a running node that no armed crash took, every source
 * is asked in the order the sources were added, whatever another source chose, so one source's draws
 * never depend on another's. The first to choose a crash wins. A double that crashes while it
 * performs an effect already ends the node, so no source is asked about `effect-inside`.
 */
export interface RandomCrashes {
  readonly id: string;
  /** The crash for this boundary, or null to leave the node running. */
  decide(context: CrashContext, now: number): RandomCrash | null;
}

/** What a flush-delay source is asked about: one durable effect, as it is emitted. */
export interface FlushContext {
  readonly node: NodeId;
  readonly kind: string;
  /** The effect itself, as plain data. */
  readonly subject: unknown;
}

/**
 * A source of storage flush delays: one registered fault type, drawing only from its own
 * `fault:<id>` stream (FR-110). It is asked about every durable effect as it is emitted, in the
 * order the sources were added, whatever another source chose. The first to choose a delay wins.
 *
 * A held flush delays the moment the write becomes durable, and so the moment its result can be
 * delivered. Until then the write is in no durable layer: a read does not see it, and a crash loses
 * it, exactly as a write held in a volatile layer is lost (S3-commit-unflushed). The lane stays busy
 * throughout, so nothing the machine does next can depend on it.
 */
export interface FlushDelays {
  readonly id: string;
  /** How long the flush is held, in whole milliseconds, or null to leave it alone. */
  decide(context: FlushContext, now: number): number | null;
}

/** A device fault a random source chose at one crash boundary of a running device. */
export type RandomDeviceFault =
  /** The device crashes, its store is destroyed, and it restarts after `downMs`. Its vault stays. */
  | { readonly kind: "lose-state"; readonly downMs: number }
  /**
   * The device's durable store, vault and identity are copied onto `target`, a device that has
   * never started, which then starts. The device itself keeps running.
   */
  | { readonly kind: "clone"; readonly target: NodeId };

/**
 * A source of random device faults (FR-110), drawing only from its own `fault:<id>` stream. At every
 * crash boundary of a running device, after every source of random crashes, every source is asked
 * in the order the sources were added, whatever another source chose. A random crash chosen at the
 * same boundary wins, and otherwise the first device fault chosen.
 */
export interface RandomDeviceFaults {
  readonly id: string;
  /** `spares` are the devices that have never started, in the order the run names them. */
  decide(context: CrashContext, now: number, spares: readonly NodeId[]): RandomDeviceFault | null;
}

export interface ArmedCrash {
  readonly plan: CrashPlan;
  readonly fired: boolean;
}

/**
 * The points that one effect or input identifies by itself. Every other point depends on what the
 * operation is doing, so its script must state the boundary.
 */
export const CRASH_BOUNDARIES: Readonly<Partial<Record<CrashPointId, CrashBoundary>>> = {
  "S1-received": { phase: "input-received", kind: "request" },
  "S2-content-stored": { phase: "effect-performed", kind: "store-content" },
  "S3-commit-unflushed": { phase: "effect-emitted", kind: "commit" },
  "S4-committed": { phase: "effect-performed", kind: "commit" },
  "S5-plain-partial": { phase: "effect-inside", kind: "apply-plain-file" },
  "S6-plain-applied": { phase: "effect-performed", kind: "apply-plain-file" },
  "S7-sent": {
    phase: "effect-performed",
    kind: "send",
    // A hint is also a `send`, and it is not the result this point is about.
    where: ({ subject }) => (subject as ServerSend).message.to === "connection",
  },
  "D1-staged": { phase: "effect-performed", kind: "stage-content" },
  "D3-counter": { phase: "effect-emitted", kind: "send" },
  "D4-sent": { phase: "effect-performed", kind: "send" },
  "D5-received": { phase: "input-received", kind: "response" },
  "P2-inside-intent": { phase: "effect-inside", kind: "vault-apply" },
};

/** The only durable effects a transfer lane may emit. Chunk transfers decide nothing (FR-124). */
const TRANSFER_LANE_DURABLE: ReadonlySet<string> = new Set(["open-upload", "put-chunk"]);

const INPUT_KINDS: ReadonlySet<string> = new Set<ServerInput["kind"] | DeviceInput["kind"]>([
  "start",
  "request",
  "effect-result",
  "owner-action",
  "server-origin-change",
  "timer",
  "response",
  "connection-lost",
  "capabilities",
  "hint",
  "vault-event",
  "scan-result",
  "app-state",
  "selective-sync-changed",
  "user-choice",
]);

/**
 * The effect kinds each machine may emit. The driver keeps its own lists rather than trusting the
 * machines' tables, and the types make a kind added to a machine a compile error here.
 */
const SERVER_EFFECTS: Readonly<Record<ServerEffect["kind"], true>> = {
  "load-boot": true,
  "startup-check": true,
  "read-pending": true,
  "disk-check": true,
  "consult-disk-guard": true,
  authenticate: true,
  "read-request-facts": true,
  "read-op-facts": true,
  "read-page": true,
  "read-manifest": true,
  "read-state-at": true,
  "read-device-states": true,
  "read-content": true,
  "consult-guard": true,
  "validate-merge": true,
  "open-upload": true,
  "put-chunk": true,
  "store-content": true,
  commit: true,
  "apply-plain-file": true,
  "bind-lineage": true,
  "record-evidence": true,
  "accept-journal": true,
  "adopt-volume": true,
  "run-retention": true,
  send: true,
  alert: true,
  "schedule-timer": true,
};

const DEVICE_EFFECTS: Readonly<Record<DeviceEffect["kind"], true>> = {
  "load-durable": true,
  "read-capabilities": true,
  "device-commit": true,
  "stage-content": true,
  "hash-content": true,
  "vault-read": true,
  "vault-hash": true,
  "vault-list": true,
  "read-staged": true,
  "vault-apply": true,
  send: true,
  transfer: true,
  "send-capabilities": true,
  merge: true,
  validate: true,
  "request-held-choice": true,
  "report-status": true,
  "notify-user": true,
  "schedule-timer": true,
};

function isKnownEffectKind(kind: string): boolean {
  return Object.hasOwn(SERVER_EFFECTS, kind) || Object.hasOwn(DEVICE_EFFECTS, kind);
}

// Plain data.

const TAG_NULL = 0;
const TAG_FALSE = 1;
const TAG_TRUE = 2;
const TAG_NUMBER = 3;
const TAG_BIGINT = 4;
const TAG_STRING = 5;
const TAG_BYTES = 6;
const TAG_LIST = 7;
const TAG_RECORD = 8;

/** Says why a value is not plain data. */
class NotPlainData extends Error {
  readonly at: string;
  readonly thenable: boolean;

  constructor(at: string, problem: string, thenable = false) {
    super(`${at} ${problem}`);
    this.at = at;
    this.thenable = thenable;
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  return typeof (value as { then?: unknown }).then === "function";
}

const TWO_32 = 4294967296;

/**
 * Writes exactly the bytes protocol's `ByteWriter` writes for `u8`, `u32` and `string`, into one
 * growing buffer instead of an array of numbers. Every effect is encoded at every step, so this is
 * on the kernel's hot path. A string with no character outside ASCII is its own UTF-8 form.
 */
export class CanonicalWriter {
  #buffer = new Uint8Array(1024);
  #length = 0;

  #reserve(count: number): void {
    const needed = this.#length + count;
    if (needed <= this.#buffer.length) return;
    const grown = new Uint8Array(Math.max(needed, this.#buffer.length * 2));
    grown.set(this.#buffer.subarray(0, this.#length));
    this.#buffer = grown;
  }

  u8(value: number): this {
    this.#reserve(1);
    this.#buffer[this.#length++] = value & 255;
    return this;
  }

  /** A 4-byte big-endian length or count. */
  u32(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value >= TWO_32) {
      throw new RangeError("value does not fit in four bytes");
    }
    this.#reserve(4);
    const buffer = this.#buffer;
    buffer[this.#length++] = (value >>> 24) & 255;
    buffer[this.#length++] = (value >>> 16) & 255;
    buffer[this.#length++] = (value >>> 8) & 255;
    buffer[this.#length++] = value & 255;
    return this;
  }

  /** Raw bytes, each written as `u8` would write it. */
  bytes(value: Uint8Array): this {
    this.#reserve(value.length);
    this.#buffer.set(value, this.#length);
    this.#length += value.length;
    return this;
  }

  /** A string: 4-byte big-endian length of its UTF-8 form, then those bytes. */
  string(value: string): this {
    const count = value.length;
    for (let i = 0; i < count; i++) {
      if (value.charCodeAt(i) >= 0x80) {
        const encoded = utf8Encode(value);
        return this.u32(encoded.length).bytes(encoded);
      }
    }
    this.u32(count);
    this.#reserve(count);
    const buffer = this.#buffer;
    for (let i = 0; i < count; i++) buffer[this.#length++] = value.charCodeAt(i);
    return this;
  }

  toBytes(): Uint8Array {
    return this.#buffer.slice(0, this.#length);
  }
}

function writeRecord(
  out: CanonicalWriter,
  value: object,
  at: string,
  ancestors: Set<object>,
): void {
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new NotPlainData(at, "is an instance of a class");
  }
  const record = value as Record<string, unknown>;
  // Code-unit order, so the digest never depends on a locale (K6) or on insertion order.
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  out.u8(TAG_RECORD).u32(keys.length);
  for (const key of keys) {
    out.string(key);
    writeCanonical(out, record[key], `${at}.${key}`, ancestors);
  }
}

function writeCanonical(
  out: CanonicalWriter,
  value: unknown,
  at: string,
  ancestors: Set<object>,
): void {
  if (value === null) {
    out.u8(TAG_NULL);
  } else if (value === false || value === true) {
    out.u8(value ? TAG_TRUE : TAG_FALSE);
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new NotPlainData(at, "is not a finite number");
    out.u8(TAG_NUMBER).string(String(value));
  } else if (typeof value === "bigint") {
    out.u8(TAG_BIGINT).string(value.toString());
  } else if (typeof value === "string") {
    out.u8(TAG_STRING).string(value);
  } else if (value instanceof Uint8Array) {
    out.u8(TAG_BYTES).u32(value.length).bytes(value);
  } else if (typeof value === "object") {
    if (isThenable(value)) throw new NotPlainData(at, "is a promise", true);
    if (ancestors.has(value)) throw new NotPlainData(at, "refers to itself");
    ancestors.add(value);
    if (Array.isArray(value)) {
      out.u8(TAG_LIST).u32(value.length);
      value.forEach((item, index) => {
        writeCanonical(out, item, `${at}[${index}]`, ancestors);
      });
    } else {
      writeRecord(out, value, at, ancestors);
    }
    ancestors.delete(value);
  } else {
    throw new NotPlainData(at, `is a ${typeof value}, which is not data`);
  }
}

/** The canonical bytes of plain data. Anything else throws `NotPlainData`. */
function canonicalBytes(value: unknown, at: string): Uint8Array {
  const out = new CanonicalWriter();
  writeCanonical(out, value, at, new Set());
  return out.toBytes();
}

// Rule K12.

function filesChangedBy(transaction: CommitTransaction): readonly string[] {
  const changed = new Set<string>();
  for (const file of transaction.files ?? []) changed.add(file.fileId);
  for (const revision of transaction.revisions ?? []) changed.add(revision.fileId);
  for (const member of transaction.entry?.members ?? []) changed.add(member.fileId);
  for (const change of transaction.pendingPlain ?? []) changed.add(change.fileId);
  return [...changed];
}

function missingExpect(transaction: CommitTransaction): string | null {
  const expect = (transaction as { expect?: CommitTransaction["expect"] }).expect;
  if (expect === undefined || expect === null) return "the commit has no expect";
  if (typeof expect.head !== "bigint") return "the commit's expect names no head";
  if (!Array.isArray(expect.files)) return "the commit's expect names no files";
  const named = new Set(expect.files.map((entry) => entry.file as string));
  const missing = filesChangedBy(transaction).filter((file) => !named.has(file));
  return missing.length === 0 ? null : `no expect entry for ${missing.join(", ")}`;
}

// Nodes.

interface EffectLike {
  readonly id: number;
  readonly kind: string;
  readonly lane?: unknown;
}

interface StepLike {
  readonly state: unknown;
  readonly effects: readonly EffectLike[];
}

/** Marks a transfer, whose value arrives with its response. */
const AWAITING_RESPONSE = Symbol("awaiting-response");

interface Ticket {
  readonly node: NodeRuntime;
  readonly effect: EffectLike;
  readonly lane: string;
  readonly delayMs: number;
  readonly instantMs: number;
  value: unknown;
}

interface NodeRuntime {
  readonly id: NodeId;
  readonly role: "server" | "device";
  readonly machine: {
    start(config: MachineConfig): unknown;
    step(state: unknown, input: never, env: never): StepLike;
  };
  readonly config: MachineConfig;
  readonly env: DeviceEnv | ServerEnv;
  readonly perform: (ticket: Ticket) => unknown;
  readonly reopen: () => void;
  alive: boolean;
  state: unknown;
  incarnation: number;
  readonly inFlight: Map<string, Ticket>;
  readonly usedEffectIds: Set<number>;
  /** Every scheduled event that dies with this node. */
  readonly events: Set<number>;
  readonly timers: Map<string, number>;
}

type DriverEvent =
  | NetworkEvent
  | { readonly type: "input"; readonly node: NodeId; readonly input: unknown }
  | {
      readonly type: "timer";
      readonly node: NodeId;
      readonly purpose: string;
      /** For a device `reply` timer, the `send` or `transfer` that started it (FR-145). */
      readonly effect?: number;
    }
  /** Moves virtual time forward and does nothing else. */
  | { readonly type: "tick" }
  | { readonly type: "perform"; readonly ticket: Ticket }
  | { readonly type: "deliver"; readonly ticket: Ticket }
  /** Brings back a node a random crash took down, unless it was restarted since. */
  | { readonly type: "restart"; readonly node: NodeId; readonly incarnation: number };

interface Arm {
  readonly plan: CrashPlan;
  readonly at: CrashBoundary;
  fired: boolean;
  seen: number;
}

export interface DriverRunOptions {
  /** Stop after this many events. */
  readonly maxSteps?: number;
}

export interface DriverRunOutcome {
  readonly steps: number;
  readonly stopped: "condition" | "idle" | "max-steps";
}

/** The typed answer to an owner action or a web or API change. */
export interface InitiatorResult {
  readonly correlation: string;
  readonly result: unknown;
}

const DEFAULT_MAX_STEPS = 1_000_000;

function assertEffectLatency(range: LatencyRange): void {
  if (!Number.isSafeInteger(range.minMs) || range.minMs < 1 || range.maxMs < range.minMs) {
    throw new RangeError("effect latency must be whole milliseconds from at least 1, in order");
  }
}

/**
 * Device timers that count only active time: the periodic pull stops counting while the operating
 * system has suspended Obsidian, and the driver performs that (machine-interface, `schedule-timer`;
 * FR-057, FR-123, SP-328). The reply and retry timers count machine time (FR-145).
 */
const ACTIVE_TIME_TIMERS: readonly string[] = ["periodic-pull"];

/** App states that end a suspension, as the device core reads them (`appStateWork`). */
const ENDS_SUSPENSION: readonly unknown[] = ["resumed", "returned-to-app", "network-regained"];

function kindOfInput(input: unknown): string {
  const kind = (input as { kind?: unknown } | null)?.kind;
  return typeof kind === "string" ? kind : "malformed";
}

function randomBytes(stream: RandomStream, count: number): Uint8Array {
  const out = new Uint8Array(count);
  for (let index = 0; index < count; index += 4) {
    const word = stream.nextUint32();
    for (let offset = 0; offset < 4 && index + offset < count; offset++) {
      out[index + offset] = (word >>> (offset * 8)) & 255;
    }
  }
  return out;
}

export class EffectDriver {
  readonly trace: Trace;
  readonly streams: RandomStreams;
  readonly network: SimNetwork;
  /** The run's registered fault types. Empty unless the options name some. */
  readonly faults: FaultRegistry;
  /** The device wall clocks, which fault types can skew. Virtual time is never skewed. */
  readonly clocks = new DeviceClocks();
  private readonly scheduler = new Scheduler<DriverEvent>();
  private readonly nodes = new Map<NodeId, NodeRuntime>();
  private readonly latencyStream: RandomStream;
  private readonly effectLatency: LatencyRange;
  private readonly arms: Arm[] = [];
  private readonly randomCrashes: RandomCrashes[] = [];
  private readonly flushDelays: FlushDelays[] = [];
  private readonly deviceFaults: RandomDeviceFaults[] = [];
  private readonly deviceState: DeviceStateHooks | undefined;
  private readonly reached: CrashPointId[] = [];
  private readonly transfers = new Map<ConnectionId, Ticket>();
  /** Each suspended device's active-time timers, paused with the time they had left. */
  private readonly suspensions = new Map<NodeId, Map<string, number>>();
  /** When each running active-time timer is due, by its event ID. */
  private readonly timerDue = new Map<number, number>();
  private readonly initiatorResults: InitiatorResult[] = [];
  private readonly observer: DriverObserver;
  private started = false;

  constructor(options: EffectDriverOptions) {
    this.effectLatency = options.effectLatency ?? DEFAULT_EFFECT_LATENCY;
    assertEffectLatency(this.effectLatency);
    this.observer = options.observer ?? {};
    this.deviceState = options.deviceState;
    this.trace = new Trace({ hash: sha256, capture: options.captureTrace === true });
    this.streams = new RandomStreams(options.seed);
    for (const label of CORE_STREAM_LABELS) this.streams.register(label);
    this.latencyStream = this.streams.stream("effect-latency");
    this.network = new SimNetwork({
      timer: this.scheduler,
      random: this.streams.stream("network"),
      host: this.networkHost(),
      record: (kind, fields) => this.record(kind, fields),
      ...(options.networkLatency === undefined ? {} : { latency: options.networkLatency }),
      ...(options.failureDetectMs === undefined
        ? {}
        : { failureDetectMs: options.failureDetectMs }),
      ...(options.networkVersions === undefined ? {} : { versions: options.networkVersions }),
    });
    this.faults = new FaultRegistry(this.streams, options.faults);
    this.faults.install({
      network: this.network,
      crashes: { addRandomCrashes: (source) => this.addRandomCrashes(source) },
      clock: this.clocks,
      storage: { addFlushDelays: (source) => this.addFlushDelays(source) },
      devices: { addRandomDeviceFaults: (source) => this.addRandomDeviceFaults(source) },
      now: () => this.scheduler.now,
      record: (kind, fields) => this.record(kind, fields),
      server: options.serverState ?? NO_SERVER_STATE,
    });
    this.addServer(options.server, options.serverClockStartMs ?? 0);
    for (const device of options.devices) this.addDevice(device);
  }

  /** The current virtual time. */
  get now(): number {
    return this.scheduler.now;
  }

  /** How many events are still due. */
  get pendingEvents(): number {
    return this.scheduler.pending;
  }

  /** The scheduler event of the node's armed timer for this purpose, or null when none is armed. */
  armedTimer(node: NodeId, purpose: string): number | null {
    return this.nodeOf(node).timers.get(purpose) ?? null;
  }

  /** Events still due that are not timers, so a waiting timer never counts as work in progress. */
  get pendingWork(): number {
    let timers = 0;
    for (const node of this.nodes.values()) timers += node.timers.size;
    return this.scheduler.pending - timers;
  }

  /** The crash points reached so far, in order. */
  get reachedCrashPoints(): readonly CrashPointId[] {
    return [...this.reached];
  }

  /** Answers to owner actions and web or API changes, in the order they were sent. */
  get initiatorAnswers(): readonly InitiatorResult[] {
    return [...this.initiatorResults];
  }

  /** The machine state of a running node. A crashed node has none. */
  stateOf(node: NodeId): unknown {
    return this.nodeOf(node).state;
  }

  isUp(node: NodeId): boolean {
    return this.nodeOf(node).alive;
  }

  /** How many times this node has been started. */
  incarnationOf(node: NodeId): number {
    return this.nodeOf(node).incarnation;
  }

  /**
   * Starts every machine, or only the nodes named. Each `start` input is a scheduled event like any
   * other. A node left out stays down until `startNode` starts it.
   */
  start(only?: readonly NodeId[]): void {
    if (this.started) throw new DriverUsageError("the driver has already started");
    if (only !== undefined) for (const node of only) this.nodeOf(node);
    this.started = true;
    for (const node of this.nodes.values()) {
      if (only === undefined || only.includes(node.id)) this.boot(node);
    }
  }

  /** Starts, for the first time, a node that `start` left out. */
  startNode(node: NodeId): void {
    const runtime = this.nodeOf(node);
    if (!this.started) throw new DriverUsageError("the driver has not started");
    if (runtime.incarnation > 0) throw new DriverUsageError(`${node} has already started`);
    this.boot(runtime);
  }

  /** Gives the server an input, such as an owner action, after `delayMs`. */
  injectServer(input: ServerInput, delayMs = 0): void {
    this.inject(SERVER_NODE, input, delayMs);
  }

  /** Gives a device an input, such as a vault event, after `delayMs`. */
  injectDevice(device: NodeId, input: DeviceInput, delayMs = 0): void {
    this.inject(device, input, delayMs);
  }

  /** Makes sure virtual time reaches `delayMs` from now, even with nothing else due. */
  scheduleTick(delayMs: number): void {
    this.scheduler.schedule(delayMs, { type: "tick" });
  }

  /** Runs until no event is due. */
  run(options: DriverRunOptions = {}): DriverRunOutcome {
    return this.runUntil(() => false, options);
  }

  /**
   * Runs until `done` returns true. The ambient guard is active throughout (K5), and the loop never
   * yields to the host (K2).
   */
  runUntil(done: () => boolean, options: DriverRunOptions = {}): DriverRunOutcome {
    const loop = (): DriverRunOutcome => this.loop(done, options.maxSteps ?? DEFAULT_MAX_STEPS);
    return isAmbientGuardActive() ? loop() : withAmbientGuard(loop);
  }

  /** Crashes a node when it reaches a named point. */
  armCrash(plan: CrashPlan): ArmedCrash {
    this.nodeOf(plan.node);
    if (!isCrashPointId(plan.point)) {
      throw new DriverUsageError(`unknown crash point ${String(plan.point)}`);
    }
    const at = plan.at ?? CRASH_BOUNDARIES[plan.point];
    if (at === undefined) {
      throw new DriverUsageError(`crash point ${plan.point} needs a stated boundary`);
    }
    const known =
      at.phase === "input-received" ? INPUT_KINDS.has(at.kind) : isKnownEffectKind(at.kind);
    if (!known) throw new DriverUsageError(`crash boundary names unknown kind ${at.kind}`);
    const arm: Arm = { plan, at, fired: false, seen: 0 };
    this.arms.push(arm);
    return arm;
  }

  /** Armed crashes that have not fired. A scripted test must not pass with one left over. */
  unfiredCrashes(): readonly ArmedCrash[] {
    return this.arms.filter((arm) => !arm.fired);
  }

  /** Crashes a node now, outside any named point. */
  crash(node: NodeId, outbound: OutboundFate = "drop"): void {
    const runtime = this.nodeOf(node);
    if (!runtime.alive) throw new DriverUsageError(`${node} is not running`);
    this.crashNode(runtime, null, outbound);
  }

  /**
   * Adds a source of random crashes (FR-110). Only an enabled fault type is ever added, so a run
   * without one behaves exactly as before.
   */
  addRandomCrashes(source: RandomCrashes): void {
    if (this.randomCrashes.some((other) => other.id === source.id)) {
      throw new DriverUsageError(`random crashes ${source.id} were already added`);
    }
    this.randomCrashes.push(source);
  }

  /** Adds a source of storage flush delays (FR-110). Only an enabled fault type is ever added. */
  addFlushDelays(source: FlushDelays): void {
    if (this.flushDelays.some((other) => other.id === source.id)) {
      throw new DriverUsageError(`flush delays ${source.id} were already added`);
    }
    this.flushDelays.push(source);
  }

  /** Adds a source of random device faults (FR-110). Only an enabled fault type is ever added. */
  addRandomDeviceFaults(source: RandomDeviceFaults): void {
    if (this.deviceFaults.some((other) => other.id === source.id)) {
      throw new DriverUsageError(`random device faults ${source.id} were already added`);
    }
    this.deviceFaults.push(source);
  }

  /**
   * Ends every random crash, flush delay and device fault (the heal phase). A node a random crash
   * or a lost state took down still comes back when its time is up, unless something restarts it
   * first, and a flush already held still completes when its time is up.
   */
  endRandomCrashes(): void {
    this.randomCrashes.length = 0;
    this.flushDelays.length = 0;
    this.deviceFaults.length = 0;
  }

  /** Restarts a crashed node from nothing but its durable state (M6). */
  restart(node: NodeId): void {
    const runtime = this.nodeOf(node);
    if (runtime.alive) throw new DriverUsageError(`${node} is already running`);
    this.boot(runtime);
  }

  // Building the nodes.

  private addServer(options: ServerNodeOptions, clockStartMs: number): void {
    let ports = options.ports;
    const random = this.streams.register(SERVER_RANDOM_LABEL);
    const env: ServerEnv = {
      random: (bytes) => randomBytes(random, bytes),
      nowMs: () => toServerTimeMs(clockStartMs + this.scheduler.now),
    };
    this.addNode({
      id: SERVER_NODE,
      role: "server",
      machine: (options.machine ?? serverMachine) as NodeRuntime["machine"],
      config: options.config,
      env,
      perform: (ticket) => this.performServer(ticket, ticket.effect as ServerEffect, ports),
      reopen: () => {
        if (options.reopen !== undefined) ports = options.reopen(ports);
      },
    });
  }

  private addDevice(options: DeviceNodeOptions): void {
    let ports = options.ports;
    this.network.addDevice(options.id);
    const random = this.streams.register(deviceRandomLabel(options.id));
    const env: DeviceEnv = { random: (bytes) => randomBytes(random, bytes) };
    this.addNode({
      id: options.id,
      role: "device",
      machine: (options.machine ?? deviceMachine) as NodeRuntime["machine"],
      config: options.config,
      env,
      perform: (ticket) =>
        this.performDevice(ticket, options.id, ticket.effect as DeviceEffect, ports),
      reopen: () => {
        if (options.reopen !== undefined) ports = options.reopen(ports);
      },
    });
  }

  private addNode(
    parts: Pick<NodeRuntime, "id" | "role" | "machine" | "config" | "env" | "perform" | "reopen">,
  ): void {
    if (this.nodes.has(parts.id)) throw new DriverUsageError(`node ${parts.id} already exists`);
    this.nodes.set(parts.id, {
      ...parts,
      alive: false,
      state: undefined,
      incarnation: 0,
      inFlight: new Map(),
      usedEffectIds: new Set(),
      events: new Set(),
      timers: new Map(),
    });
  }

  private nodeOf(id: NodeId): NodeRuntime {
    const node = this.nodes.get(id);
    if (node === undefined) throw new DriverUsageError(`unknown node ${id}`);
    return node;
  }

  private networkHost(): NetworkHost {
    return {
      isUp: (node) => this.nodeOf(node).alive,
      requestArrived: (connection, token, body) => {
        this.observer.requestArrived?.(connection, token, body);
        this.deliverInput(this.nodeOf(SERVER_NODE), { kind: "request", connection, token, body });
      },
      responseArrived: (device: NodeId, response: Response) => {
        this.observer.responseArrived?.(device, response);
        this.deliverInput(this.nodeOf(device), { kind: "response", response });
      },
      transferResponseArrived: (_device, connection, response) => {
        this.finishTransfer(connection, response);
      },
      capabilitiesArrived: (device: NodeId, capabilities: CapabilitiesResponse) => {
        this.observer.capabilitiesArrived?.(device, capabilities);
        this.deliverInput(this.nodeOf(device), { kind: "capabilities", capabilities });
      },
      hintArrived: (device: NodeId, hint: Hint) => {
        this.deliverInput(this.nodeOf(device), { kind: "hint", hint });
      },
      connectionFailed: (device, connection, kind) => {
        if (kind === "transfer") this.finishTransfer(connection, null);
        else this.deliverInput(this.nodeOf(device), { kind: "connection-lost" });
      },
    };
  }

  // The event loop.

  private loop(done: () => boolean, maxSteps: number): DriverRunOutcome {
    let steps = 0;
    for (;;) {
      if (done()) return { steps, stopped: "condition" };
      if (steps >= maxSteps) return { steps, stopped: "max-steps" };
      const event = this.scheduler.next();
      if (event === undefined) return { steps, stopped: "idle" };
      this.dispatch(event.id, event.payload);
      steps++;
    }
  }

  private dispatch(id: number, event: DriverEvent): void {
    switch (event.type) {
      case "net-arrive":
      case "net-release":
      case "net-failed":
        this.network.handle(event);
        return;
      case "input": {
        const node = this.nodeOf(event.node);
        node.events.delete(id);
        this.deliverInput(node, event.input);
        return;
      }
      case "timer": {
        const node = this.nodeOf(event.node);
        node.events.delete(id);
        node.timers.delete(event.purpose);
        this.timerDue.delete(id);
        this.deliverInput(node, {
          kind: "timer",
          purpose: event.purpose,
          ...(event.effect === undefined ? {} : { effect: event.effect }),
        });
        return;
      }
      case "tick":
        return;
      case "perform":
        event.ticket.node.events.delete(id);
        this.perform(event.ticket);
        return;
      case "deliver":
        event.ticket.node.events.delete(id);
        this.deliver(event.ticket);
        return;
      case "restart": {
        const node = this.nodeOf(event.node);
        if (!node.alive && node.incarnation === event.incarnation) this.boot(node);
        return;
      }
      default:
        event satisfies never;
    }
  }

  private scheduleFor(node: NodeRuntime, delay: number, event: DriverEvent): number {
    const id = this.scheduler.schedule(delay, event);
    node.events.add(id);
    return id;
  }

  private record(kind: string, fields: readonly TraceField[]): void {
    this.trace.record(this.scheduler.now, kind, fields);
  }

  private inject(id: NodeId, input: unknown, delayMs: number): void {
    const node = this.nodeOf(id);
    this.scheduleFor(node, delayMs, { type: "input", node: id, input });
  }

  private boot(node: NodeRuntime): void {
    // The ambient guard covers `start` as well as `step` (K5).
    const start = (): unknown => node.machine.start(node.config);
    node.state = isAmbientGuardActive() ? start() : withAmbientGuard(start);
    node.alive = true;
    node.incarnation++;
    this.record("node-start", [
      ["node", node.id],
      ["incarnation", node.incarnation],
    ]);
    this.scheduleFor(node, 0, { type: "input", node: node.id, input: { kind: "start" } });
    this.observer.nodeStarted?.(node.id, node.incarnation);
  }

  // Inputs and steps.

  private deliverInput(node: NodeRuntime, input: unknown): void {
    if (!node.alive) {
      this.record("input-lost", [
        ["node", node.id],
        ["input", kindOfInput(input)],
      ]);
      return;
    }
    if (node.role === "server") this.observer.serverInput?.({ kind: kindOfInput(input) });
    if (node.role === "device") this.noteAppState(node, input);
    if (this.reachBoundary(node, "input-received", kindOfInput(input), input)) return;
    this.step(node, input);
  }

  private step(node: NodeRuntime, input: unknown): void {
    const step = this.callMachine(node, input);
    const digests = this.checkStep(node, step);
    node.state = step.state;
    this.record("step", [
      ["node", node.id],
      ["input", kindOfInput(input)],
      ["effects", step.effects.map((effect) => effect.kind)],
      ["digests", digests],
    ]);
    for (const effect of step.effects) {
      if (!this.emit(node, effect)) return;
    }
    if (node.role === "server" && !node.inFlight.has("write")) this.observer.writeLaneIdle?.();
  }

  private callMachine(node: NodeRuntime, input: unknown): StepLike {
    let step: StepLike;
    try {
      step = node.machine.step(node.state, input as never, node.env as never);
    } catch (cause) {
      // The guard's own failure says exactly what the machine reached for, so it stays as it is.
      if (cause instanceof AmbientAccessError) throw cause;
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new DriverRuleError(
        "m7-step-threw",
        node.id,
        `the step for ${kindOfInput(input)} threw: ${detail}`,
        cause,
      );
    }
    if (isThenable(step)) {
      Promise.resolve(step).catch(() => {});
      throw new DriverRuleError("k2-async-machine", node.id, "the step returned a promise");
    }
    return step;
  }

  /**
   * Every check runs before the step's state or effects are accepted. Returns each effect's digest
   * (M2).
   */
  private checkStep(node: NodeRuntime, step: StepLike): readonly TraceValue[] {
    if (!Array.isArray(step?.effects)) {
      throw new DriverRuleError("m2-malformed-effect", node.id, "the step has no effect list");
    }
    const digests = step.effects.map((effect) => this.checkEffectShape(node, effect));
    if (breaksDurableEffectRule(step.effects)) {
      const kinds = step.effects.map((effect) => effect.kind).join(", ");
      throw new DriverRuleError(
        "m3-durable-not-alone",
        node.id,
        `a durable effect must leave alone, but the step emitted ${kinds}`,
      );
    }
    const busy = new Set(node.inFlight.keys());
    for (const effect of step.effects) {
      const lane = this.laneOf(node, effect);
      if (busy.has(lane)) {
        throw new DriverRuleError(
          "m3-lane-busy",
          node.id,
          `lane ${lane} emitted ${effect.kind} before the result of its last effect returned`,
        );
      }
      busy.add(lane);
      this.checkLaneRule(node, lane, effect);
      if (effect.kind === "commit") this.checkCommit(node, effect);
    }
    return digests;
  }

  private checkEffectShape(node: NodeRuntime, effect: EffectLike): Uint8Array {
    const malformed = (problem: string): DriverRuleError =>
      new DriverRuleError("m2-malformed-effect", node.id, problem);
    let canonical: Uint8Array;
    try {
      canonical = canonicalBytes(effect, "the effect");
    } catch (cause) {
      if (cause instanceof NotPlainData) throw malformed(cause.message);
      throw cause;
    }
    if (typeof effect !== "object" || effect === null)
      throw malformed("an effect is not an object");
    if (!Number.isSafeInteger(effect.id)) throw malformed("an effect has no usable id");
    if (typeof effect.kind !== "string") throw malformed("an effect has no kind");
    const table = node.role === "server" ? SERVER_EFFECTS : DEVICE_EFFECTS;
    if (!Object.hasOwn(table, effect.kind)) throw malformed(`unknown effect kind ${effect.kind}`);
    if (node.usedEffectIds.has(effect.id)) {
      throw malformed(`effect id ${effect.id} was already used by this incarnation`);
    }
    node.usedEffectIds.add(effect.id);
    if (node.role === "server") {
      const { lane } = effect;
      if (typeof lane !== "string" || !/^(?:write|transfer:\d+)$/.test(lane)) {
        throw malformed(`effect ${effect.id} (${effect.kind}) names no valid lane`);
      }
    }
    return sha256(canonical);
  }

  /** The device is one lane, and each transfer is its own lane (M3). */
  private laneOf(node: NodeRuntime, effect: EffectLike): string {
    if (node.role === "server") return String(effect.lane);
    return effect.kind === "transfer" ? `transfer:${effect.id}` : "device";
  }

  /** Everything that decides runs in the one write lane. Only chunk transfers run beside it. */
  private checkLaneRule(node: NodeRuntime, lane: string, effect: EffectLike): void {
    if (node.role !== "server" || lane === "write") return;
    if (!isDurableEffectKind(effect.kind) || TRANSFER_LANE_DURABLE.has(effect.kind)) return;
    throw new DriverRuleError(
      "fr124-outside-write-lane",
      node.id,
      `lane ${lane} emitted ${effect.kind}, which only the write lane may do`,
    );
  }

  private checkCommit(node: NodeRuntime, effect: EffectLike): void {
    const transaction = (effect as { transaction?: CommitTransaction }).transaction;
    const problem =
      typeof transaction === "object" && transaction !== null
        ? missingExpect(transaction)
        : "the commit carries no transaction";
    if (problem !== null) throw new DriverRuleError("k12-missing-expect", node.id, problem);
  }

  /** Returns false when a crash at this boundary ended the step. */
  private emit(node: NodeRuntime, effect: EffectLike): boolean {
    const delayMs = this.latencyStream.nextInRange(
      this.effectLatency.minMs,
      this.effectLatency.maxMs,
    );
    const instantMs = this.latencyStream.nextInRange(0, delayMs);
    const lane = this.laneOf(node, effect);
    const ticket: Ticket = { node, effect, lane, delayMs, instantMs, value: undefined };
    node.inFlight.set(lane, ticket);
    if (node.role === "server" && lane === "write") this.observer.writeLaneEffect?.(effect.kind);
    if (this.reachBoundary(node, "effect-emitted", effect.kind, effect)) return false;
    const holdMs = this.flushHold(node, effect);
    // Performing is scheduled first, so at equal times it still runs before the delivery.
    this.scheduleFor(node, instantMs + holdMs, { type: "perform", ticket });
    if (effect.kind !== "transfer") {
      this.scheduleFor(node, delayMs + holdMs, { type: "deliver", ticket });
    }
    return true;
  }

  /**
   * How long a durable effect's flush is held, which every flush-delay source is asked about. Zero,
   * with nothing asked, for an effect that writes nothing durable.
   */
  private flushHold(node: NodeRuntime, effect: EffectLike): number {
    if (this.flushDelays.length === 0 || !isDurableEffectKind(effect.kind)) return 0;
    const context: FlushContext = { node: node.id, kind: effect.kind, subject: effect };
    let chosen: { readonly id: string; readonly holdMs: number } | null = null;
    for (const source of this.flushDelays) {
      const holdMs = source.decide(context, this.scheduler.now);
      if (holdMs !== null && chosen === null) chosen = { id: source.id, holdMs };
    }
    if (chosen === null) return 0;
    const { id, holdMs } = chosen;
    if (!Number.isSafeInteger(holdMs) || holdMs < 1) {
      throw new DriverUsageError(`flush delays ${id} chose a hold that is not whole ms`);
    }
    this.record("fault-flush-delay", [
      ["fault", id],
      ["node", node.id],
      ["effect", effect.id],
      ["kind", effect.kind],
      ["held-ms", holdMs],
    ]);
    return holdMs;
  }

  // Performing an effect.

  private perform(ticket: Ticket): void {
    const { node, effect } = ticket;
    let value: unknown;
    try {
      value = node.perform(ticket);
    } catch (cause) {
      if (!isSimulatedCrash(cause)) throw cause;
      if (!this.reachBoundary(node, "effect-inside", effect.kind, effect)) {
        this.crashNode(node, null, "drop");
      }
      return;
    }
    if (value === AWAITING_RESPONSE) {
      this.record("effect-performed", [
        ["node", node.id],
        ["effect", effect.id],
        ["kind", effect.kind],
      ]);
      return;
    }
    ticket.value = this.acceptResult(node, effect, value);
    this.record("effect-performed", [
      ["node", node.id],
      ["effect", effect.id],
      ["kind", effect.kind],
      ["result", sha256(canonicalBytes(ticket.value, "the result"))],
    ]);
    this.reachBoundary(node, "effect-performed", effect.kind, effect);
  }

  /** Snapshots the result now, so what the machine receives is what was true at this instant. */
  private acceptResult(node: NodeRuntime, effect: EffectLike, value: unknown): unknown {
    const result = value === undefined ? null : value;
    try {
      canonicalBytes(result, `the result of ${effect.kind}`);
    } catch (cause) {
      if (!(cause instanceof NotPlainData)) throw cause;
      const violation = cause.thenable ? "k2-async-double" : "m2-malformed-result";
      throw new DriverRuleError(violation, node.id, cause.message, cause);
    }
    return cloneData(result);
  }

  /** Calls a double. The event loop never awaits, so a promise here is a failed run (K2). */
  private fromPort<T>(node: NodeRuntime, port: string, value: T | Promise<T>): T {
    if (isThenable(value)) {
      // The run has failed either way, so a rejection must not surface later as an unhandled one.
      Promise.resolve(value).catch(() => {});
      throw new DriverRuleError("k2-async-double", node.id, `${port} returned a promise`);
    }
    return value;
  }

  private performServer(ticket: Ticket, effect: ServerEffect, ports: ServerPorts): unknown {
    const node = ticket.node;
    const port = <T>(name: string, value: T | Promise<T>): T => this.fromPort(node, name, value);
    const { store, retention, evidence, auth, guard, merge, alerts } = ports;
    switch (effect.kind) {
      case "load-boot":
        return port("store.loadBoot", store.loadBoot());
      case "startup-check":
        return port("evidence.startupCheck", evidence.startupCheck());
      case "read-pending":
        return port("store.readPending", store.readPending(effect.vault));
      case "disk-check":
        return port("store.scanDisk", store.scanDisk(effect.vault));
      case "consult-disk-guard":
        return port("guard.consultDiskChanges", guard.consultDiskChanges(effect.batch));
      case "authenticate":
        return port("auth.authenticate", auth.authenticate(effect.token, effect.vault));
      case "read-request-facts":
        return {
          facts: port("store.readRequestFacts", store.readRequestFacts(effect.query)),
          floor: port("retention.floor", retention.floor(effect.query.vault)),
        };
      case "read-op-facts":
        return {
          facts: port("store.readOpFacts", store.readOpFacts(effect.query)),
          floor: port("retention.floor", retention.floor(effect.query.vault)),
        };
      case "read-page":
        return port("store.readPage", store.readPage(effect.query));
      case "read-manifest":
        return port("store.readManifest", store.readManifest(effect.query));
      case "read-state-at":
        return port("store.readStateAt", store.readStateAt(effect.query));
      case "read-device-states":
        return {
          states: port("store.readDeviceStates", store.readDeviceStates(effect.vault)),
          floor: port("retention.floor", retention.floor(effect.vault)),
        };
      case "read-content":
        return port("store.readContent", store.readContent(effect.range));
      case "consult-guard":
        return port("guard.consult", guard.consult(effect.request));
      case "validate-merge":
        if (effect.check === "mergeability") {
          return port("merge.mergeability", merge.mergeability(effect.path));
        }
        return port(
          "merge.validate",
          merge.validate({ path: effect.path, content: effect.content }),
        );
      case "open-upload":
        return port("store.openUpload", store.openUpload(effect.command));
      case "put-chunk":
        return port("store.putChunk", store.putChunk(effect.command));
      case "store-content":
        return port("store.storeContent", store.storeContent(effect.command));
      case "commit":
        return port("store.commit", store.commit(effect.transaction));
      case "apply-plain-file":
        return port("store.applyPlainFile", store.applyPlainFile(effect.step));
      case "bind-lineage":
        return port("auth.bindLineage", auth.bindLineage(effect.device, effect.lineage));
      case "record-evidence":
        return port("evidence.recordServed", evidence.recordServed(effect.served));
      case "accept-journal":
        return port("evidence.acceptJournal", evidence.acceptJournal(effect.served));
      case "adopt-volume":
        return port("evidence.adoptVolume", evidence.adoptVolume());
      case "run-retention":
        return port("retention.runMaintenance", retention.runMaintenance(effect.vault));
      case "send":
        this.sendFromServer(effect);
        return null;
      case "alert":
        port("alerts.alert", alerts.alert(effect.alert));
        return null;
      case "schedule-timer":
        this.scheduleTimer(node, effect.purpose, effect.delayMs);
        return null;
      default:
        return effect satisfies never;
    }
  }

  private sendFromServer(effect: ServerSend): void {
    const { message } = effect;
    switch (message.to) {
      case "connection":
        this.observer.responseSent?.(message.connection, message.response);
        this.network.sendResponse(message.connection, message.response);
        return;
      case "live-update":
        this.observer.hintSent?.(message.connection, message.hint);
        this.network.sendHint(message.connection, message.hint);
        return;
      case "initiator":
        this.initiatorResults.push({ correlation: message.correlation, result: message.result });
        this.record("initiator-answer", [["correlation", message.correlation]]);
        return;
      case "capabilities":
        this.observer.capabilitiesSent?.(message.connection, message.capabilities);
        this.network.sendCapabilities(message.connection, message.capabilities);
        return;
      default:
        message satisfies never;
    }
  }

  private performDevice(
    ticket: Ticket,
    device: NodeId,
    effect: DeviceEffect,
    ports: DevicePorts,
  ): unknown {
    const node = ticket.node;
    const port = <T>(name: string, value: T | Promise<T>): T => this.fromPort(node, name, value);
    const { store, vault, hasher, capabilities, merge, choices, status, identity } = ports;
    switch (effect.kind) {
      case "load-durable":
        return port("store.load", store.load());
      case "read-capabilities":
        return port("capabilities.selectiveSyncRules", capabilities.selectiveSyncRules());
      case "device-commit":
        return port("store.commit", store.commit(effect.transaction));
      case "stage-content":
        return port("store.stage", store.stage(effect.hash, effect.bytes));
      case "hash-content":
        return port("hasher.hash", hasher.hash(effect.bytes));
      case "vault-read":
        return port("vault.read", vault.read(effect.path));
      case "vault-hash":
        return port("vault.hash", vault.hash(effect.path));
      case "vault-list":
        return port("vault.list", vault.list());
      case "read-staged":
        return port(
          "store.readStaged",
          effect.range === null
            ? store.readStaged(effect.hash)
            : store.readStaged(effect.hash, effect.range),
        );
      case "vault-apply":
        return port("vault.applyIntent", vault.applyIntent(effect.intent));
      case "send":
        this.observer.requestSent?.(device, effect.request);
        this.network.sendRequest(device, port("identity.token", identity.token()), effect.request);
        this.startReplyTimer(node, effect);
        return null;
      case "send-capabilities":
        // No token: a capabilities request names no vault or device (wire-protocol section 7).
        this.observer.capabilitiesRequested?.(device, effect.request);
        this.network.sendCapabilitiesRequest(device, effect.request);
        this.startReplyTimer(node, effect);
        return null;
      case "transfer": {
        const token = port("identity.token", identity.token());
        this.transfers.set(this.network.sendTransfer(device, token, effect.request), ticket);
        this.startReplyTimer(node, effect);
        return AWAITING_RESPONSE;
      }
      case "merge":
        return port("merge.merge", merge.merge(effect.input));
      case "validate":
        return port(
          "merge.validate",
          merge.validate({ path: effect.path, content: effect.content }),
        );
      case "request-held-choice":
        port(
          "choices.request",
          effect.request.scope === "one"
            ? choices.requestChoice(effect.request.item)
            : choices.requestBulkChoice(effect.request.items),
        );
        return null;
      case "report-status":
        port("status.status", status.status(effect.state, effect.detail));
        return null;
      case "notify-user":
        port("status.notify", status.notify(effect.code, effect.detail));
        return null;
      case "schedule-timer":
        this.scheduleTimer(node, effect.purpose, effect.delayMs);
        return null;
      default:
        return effect satisfies never;
    }
  }

  /**
   * FR-145: a `send`, `transfer` or `send-capabilities` carrying a reply timeout starts the `reply`
   * timer as it leaves, replacing the one still running, and the timer's input names the effect.
   */
  private startReplyTimer(node: NodeRuntime, effect: DeviceEffect): void {
    const kind = effect.kind;
    if (kind !== "send" && kind !== "transfer" && kind !== "send-capabilities") return;
    const delayMs: unknown = effect.replyTimeoutMs;
    if (typeof delayMs !== "number") return;
    this.scheduleTimer(node, "reply", delayMs, effect.id);
  }

  /**
   * A device's app state reaches it: a suspension pauses its active-time timers with the time each
   * had left, and the end of the suspension starts them again with that time (SP-328).
   */
  private noteAppState(node: NodeRuntime, input: unknown): void {
    if (kindOfInput(input) !== "app-state") return;
    const state = (input as { state?: unknown }).state;
    const paused = this.suspensions.get(node.id);
    if (state === "suspended" && paused === undefined) {
      const left = new Map<string, number>();
      for (const purpose of ACTIVE_TIME_TIMERS) {
        const running = node.timers.get(purpose);
        if (running === undefined) continue;
        const due = this.timerDue.get(running) ?? this.scheduler.now;
        this.cancelTimer(node, purpose);
        left.set(purpose, Math.max(0, due - this.scheduler.now));
      }
      this.suspensions.set(node.id, left);
    } else if (ENDS_SUSPENSION.includes(state) && paused !== undefined) {
      this.suspensions.delete(node.id);
      for (const [purpose, left] of paused) this.scheduleTimer(node, purpose, left);
    }
  }

  private cancelTimer(node: NodeRuntime, purpose: string): void {
    const running = node.timers.get(purpose);
    if (running === undefined) return;
    this.scheduler.cancel(running);
    node.events.delete(running);
    node.timers.delete(purpose);
    this.timerDue.delete(running);
  }

  /**
   * A timer asked for again replaces the one still running for that purpose. An active-time timer
   * asked for while the device is suspended waits, with its whole delay, for the suspension to end.
   */
  private scheduleTimer(
    node: NodeRuntime,
    purpose: string,
    delayMs: number,
    effect?: number,
  ): void {
    this.cancelTimer(node, purpose);
    const paused = this.suspensions.get(node.id);
    if (paused !== undefined && ACTIVE_TIME_TIMERS.includes(purpose)) {
      paused.set(purpose, delayMs);
      return;
    }
    const id = this.scheduleFor(node, delayMs, {
      type: "timer",
      node: node.id,
      purpose,
      ...(effect === undefined ? {} : { effect }),
    });
    node.timers.set(purpose, id);
    if (ACTIVE_TIME_TIMERS.includes(purpose)) this.timerDue.set(id, this.scheduler.now + delayMs);
  }

  /** A transfer's result is its response, delivered after the drawn delay like any other result. */
  private finishTransfer(connection: ConnectionId, response: Response | null): void {
    const ticket = this.transfers.get(connection);
    this.network.closeTransfer(connection);
    if (ticket === undefined) return;
    this.transfers.delete(connection);
    ticket.value = this.acceptResult(ticket.node, ticket.effect, response);
    if (this.reachBoundary(ticket.node, "effect-performed", ticket.effect.kind, ticket.effect)) {
      return;
    }
    this.scheduleFor(ticket.node, ticket.delayMs, { type: "deliver", ticket });
  }

  private deliver(ticket: Ticket): void {
    const { node, effect, lane } = ticket;
    node.inFlight.delete(lane);
    this.record("effect-delivered", [
      ["node", node.id],
      ["effect", effect.id],
      ["kind", effect.kind],
    ]);
    if (effect.kind === "transfer" && ticket.value !== null) {
      const { request } = effect as Extract<DeviceEffect, { kind: "transfer" }>;
      this.observer.transferDelivered?.(node.id, request, ticket.value as Response);
    }
    this.step(node, {
      kind: "effect-result",
      id: effect.id,
      result: { effect: effect.kind, value: ticket.value },
    });
    this.reachBoundary(node, "result-delivered", effect.kind, effect);
  }

  // Crashes.

  /** Returns true when an armed crash fired here. */
  private reachBoundary(
    node: NodeRuntime,
    phase: CrashPhase,
    kind: string,
    subject: unknown,
  ): boolean {
    if (!node.alive) return false;
    const context: CrashContext = { node: node.id, phase, kind, subject };
    for (const arm of this.arms) {
      const { at, plan } = arm;
      if (arm.fired || plan.node !== node.id || at.phase !== phase || at.kind !== kind) continue;
      if (at.where !== undefined && !at.where(context)) continue;
      arm.seen++;
      if (arm.seen < (at.occurrence ?? 1)) continue;
      arm.fired = true;
      this.reached.push(plan.point);
      this.crashNode(node, plan.point, plan.outbound ?? "drop");
      return true;
    }
    return phase !== "effect-inside" && this.randomCrash(node, context);
  }

  /**
   * Asks every random crash source about this boundary, then, at a device's, every device fault
   * source. Returns true when one of them ended the node.
   */
  private randomCrash(node: NodeRuntime, context: CrashContext): boolean {
    let chosen: { readonly id: string; readonly crash: RandomCrash } | null = null;
    for (const source of this.randomCrashes) {
      const crash = source.decide(context, this.scheduler.now);
      if (crash !== null && chosen === null) chosen = { id: source.id, crash };
    }
    const deviceFault = this.decideDeviceFault(node, context);
    if (chosen === null) {
      return deviceFault === null ? false : this.applyDeviceFault(node, deviceFault);
    }
    const { id, crash } = chosen;
    if (!Number.isSafeInteger(crash.downMs) || crash.downMs < 1) {
      throw new DriverUsageError(`random crashes ${id} chose a downtime that is not whole ms`);
    }
    const { incarnation } = node;
    this.record("fault-crash", [
      ["fault", id],
      ["node", node.id],
      ["phase", context.phase],
      ["kind", context.kind],
      ["restart-at", this.scheduler.now + crash.downMs],
    ]);
    this.crashNode(node, null, crash.outbound);
    this.scheduler.schedule(crash.downMs, { type: "restart", node: node.id, incarnation });
    return true;
  }

  /** The devices that have never started, in the order they were added. */
  private spareDevices(): readonly NodeId[] {
    return [...this.nodes.values()]
      .filter((node) => node.role === "device" && node.incarnation === 0)
      .map((node) => node.id);
  }

  /** Asks every device fault source about a device's boundary. A server boundary asks none. */
  private decideDeviceFault(
    node: NodeRuntime,
    context: CrashContext,
  ): { readonly id: string; readonly fault: RandomDeviceFault } | null {
    if (node.role !== "device" || this.deviceFaults.length === 0) return null;
    const spares = this.spareDevices();
    let chosen: { readonly id: string; readonly fault: RandomDeviceFault } | null = null;
    for (const source of this.deviceFaults) {
      const fault = source.decide(context, this.scheduler.now, spares);
      if (fault !== null && chosen === null) chosen = { id: source.id, fault };
    }
    return chosen;
  }

  /** Applies a device fault. Returns true when it ended the node. */
  private applyDeviceFault(
    node: NodeRuntime,
    chosen: { readonly id: string; readonly fault: RandomDeviceFault },
  ): boolean {
    const { id, fault } = chosen;
    const hooks = this.deviceState;
    if (hooks === undefined) {
      throw new DriverUsageError(
        `device fault ${id} fired, but the run gave no device state hooks`,
      );
    }
    if (fault.kind === "lose-state") {
      if (!Number.isSafeInteger(fault.downMs) || fault.downMs < 1) {
        throw new DriverUsageError(`device fault ${id} chose a downtime that is not whole ms`);
      }
      const { incarnation } = node;
      this.record("fault-device-state-loss", [
        ["fault", id],
        ["node", node.id],
        ["restart-at", this.scheduler.now + fault.downMs],
      ]);
      this.crashNode(node, null, "drop");
      hooks.loseState(node.id);
      this.scheduler.schedule(fault.downMs, { type: "restart", node: node.id, incarnation });
      return true;
    }
    if (!this.spareDevices().includes(fault.target)) {
      throw new DriverUsageError(`device fault ${id} chose ${fault.target}, which is not a spare`);
    }
    this.record("fault-device-clone", [
      ["fault", id],
      ["node", node.id],
      ["target", fault.target],
    ]);
    hooks.clone(node.id, fault.target);
    this.boot(this.nodeOf(fault.target));
    return false;
  }

  /** Rule M6: the machine's state and everything in flight are gone. Durable state remains. */
  private crashNode(node: NodeRuntime, point: CrashPointId | null, outbound: OutboundFate): void {
    node.alive = false;
    node.state = undefined;
    for (const id of node.events) this.scheduler.cancel(id);
    node.events.clear();
    node.timers.clear();
    this.suspensions.delete(node.id);
    node.inFlight.clear();
    node.usedEffectIds.clear();
    for (const [connection, ticket] of this.transfers) {
      if (ticket.node === node) this.transfers.delete(connection);
    }
    this.network.nodeDown(node.id, outbound);
    node.reopen();
    this.record("crash", [
      ["node", node.id],
      ["point", point],
      ["outbound", outbound],
    ]);
    this.observer.nodeCrashed?.(node.id, point);
  }
}

function isSimulatedCrash(cause: unknown): boolean {
  return (
    cause instanceof SimulatedServerCrash ||
    cause instanceof SimulatedStoreCrash ||
    cause instanceof SimulatedVaultCrash
  );
}
