/**
 * The simulated network (rule K8). Everything that crosses it is real encoded bytes: a request or
 * response goes through the real codec, into JSON text, into UTF-8, and is only turned back into a
 * value on arrival. No object is ever shared between a device and the server.
 *
 * A frame is the JSON text `{"token":..., "body":...}`. The token travels outside the encoded body,
 * as the wire contract requires, and `body` is exactly what the codec produced.
 *
 * Latency comes from the `network` stream, and each message draws exactly one value whatever
 * happens to it, so scripting a fault on one message cannot change the timing of any other. Each
 * connection is first-in, first-out in each direction unless a script says otherwise, because a
 * random latency alone must never reorder traffic: reordering is a fault a script asks for.
 */
import {
  type CapabilitiesRequest,
  type CapabilitiesResponse,
  type Decoded,
  decodeCapabilitiesResponse,
  decodeHint,
  decodeResponse,
  encodeCapabilitiesResponse,
  encodeHint,
  encodeRequest,
  encodeResponse,
  type Hint,
  parseMessageText,
  type Request,
  type Response,
  sha256,
  toMessageText,
  utf8Encode,
  type VersionRegistry,
} from "@obsidockd/protocol";
import { faultStreamLabel, type RandomStream } from "./rng.js";
import type { TraceField } from "./trace.js";

/** A node on the network: `SERVER_NODE`, or a device's own identifier. */
export type NodeId = string;

export const SERVER_NODE: NodeId = "server";

export type ConnectionId = string;

export type Channel =
  | "request"
  | "response"
  | "hint"
  | "transfer-request"
  | "transfer-response"
  | "capabilities-request"
  | "capabilities-response";

export type ConnectionKind = "sync" | "transfer" | "live" | "capabilities";

/** What a script can see of one message. */
export interface WireMessage {
  readonly id: number;
  readonly channel: Channel;
  readonly from: NodeId;
  readonly to: NodeId;
  readonly connection: ConnectionId;
  /** The `kind` the encoded body states, such as `pull` or `rejection`. */
  readonly kind: string;
  readonly bytes: Uint8Array;
  readonly sentAt: number;
}

export type MessageFault =
  | { readonly kind: "drop" }
  /** Arrives this much later. Later messages may overtake it. */
  | { readonly kind: "delay"; readonly byMs: number }
  /** Extra copies arrive after the original, `gapMs` apart. */
  | { readonly kind: "duplicate"; readonly copies?: number; readonly gapMs?: number }
  /**
   * Held back until the next message on the same channel between the same nodes has arrived, then
   * delivered straight after it. With no later message it is released after `maxHoldMs`.
   */
  | { readonly kind: "reorder"; readonly maxHoldMs?: number }
  /**
   * Arrives with fields of its encoded body replaced, as a faulty or forged peer would send it.
   * Scripted only: no random profile draws it. The bytes themselves are rewritten, so the receiver
   * decodes exactly what a peer could have put on the wire (rule K8).
   */
  | { readonly kind: "rewrite"; readonly set: readonly FieldRewrite[] };

/**
 * One field of an encoded body to replace. `path` walks the body's JSON from its root, such as
 * `["epoch"]` or `["results", 0, "contentHash"]`, and the field must already exist, unless `add`
 * is set: then the last step of the path may name a field its object does not have yet, as a
 * forged peer could add one (SP-141).
 */
export interface FieldRewrite {
  readonly path: readonly (string | number)[];
  readonly value: string | number | boolean | null;
  readonly add?: boolean;
}

/** Chooses one message: the `nth` of those that match every stated field. */
export interface MessageSelector {
  readonly channel?: Channel;
  readonly from?: NodeId;
  readonly to?: NodeId;
  readonly kind?: string;
  /** Counts matching messages from 1. Defaults to the first. */
  readonly nth?: number;
  readonly where?: (message: WireMessage) => boolean;
}

/** One scripted fault. It applies to exactly one message. */
export interface ScriptedFault {
  readonly selector: MessageSelector;
  readonly fault: MessageFault;
  /** The message it applied to, or null while it has not fired. */
  readonly firedOn: number | null;
}

/**
 * A source of random message faults: one registered fault type, drawing only from its own
 * `fault:<id>` stream (contract section 2). Every active source is asked about every message, in
 * the order the sources were added, whatever a script or another source chose for it, so one
 * source's draws never depend on another's. A scripted fault takes precedence over all of them.
 * Of the sources, a loss wins, and otherwise the first to answer.
 */
export interface RandomMessageFaults {
  readonly id: string;
  /** The fault for one message as it is sent, or null to leave it alone. */
  decide(message: WireMessage, now: number): MessageFault | null;
  /**
   * True loses a message as it arrives, as when its link went down while it was on the wire. It
   * must draw nothing.
   */
  blocksArrival?(message: WireMessage, now: number): boolean;
}

export interface LatencyRange {
  readonly minMs: number;
  readonly maxMs: number;
}

/** What happens to messages a crashed node had already sent. */
export type OutboundFate = "drop" | "deliver";

/** The events the network asks the scheduler to run. */
export type NetworkEvent =
  | { readonly type: "net-arrive"; readonly flight: number }
  | { readonly type: "net-release"; readonly flight: number }
  | { readonly type: "net-failed"; readonly connection: ConnectionId };

/** The part of the scheduler the network uses. */
export interface NetworkTimer {
  readonly now: number;
  schedule(delay: number, event: NetworkEvent): number;
  cancel(id: number): boolean;
}

/** Where arriving traffic goes. */
export interface NetworkHost {
  isUp(node: NodeId): boolean;
  requestArrived(connection: ConnectionId, token: string | null, body: unknown): void;
  responseArrived(device: NodeId, response: Response): void;
  transferResponseArrived(device: NodeId, connection: ConnectionId, response: Response): void;
  hintArrived(device: NodeId, hint: Hint): void;
  /** The transport failed before a response arrived. */
  connectionFailed(
    device: NodeId,
    connection: ConnectionId,
    kind: "sync" | "transfer" | "capabilities",
  ): void;
  /** The server's answer to a capabilities request reached the device that asked (FR-094). */
  capabilitiesArrived(device: NodeId, capabilities: CapabilitiesResponse): void;
}

export interface SimNetworkOptions {
  readonly timer: NetworkTimer;
  /** The `network` stream. */
  readonly random: RandomStream;
  readonly host: NetworkHost;
  readonly record: (kind: string, fields: readonly TraceField[]) => void;
  readonly latency?: LatencyRange;
  /** How long after a loss the sender's transport reports the failure. */
  readonly failureDetectMs?: number;
  /** Protocol versions beyond the shipped codec. Absent, every message uses version 1's. */
  readonly versions?: NetworkVersions;
}

/**
 * How a device at one protocol version puts requests on the wire and reads responses back
 * (wire-protocol section 2). The network picks one by the version a message states.
 */
export interface DeviceWire {
  readonly version: number;
  encodeRequest(request: Request): unknown;
  decodeResponse(raw: unknown): Decoded<Response>;
}

/**
 * The versions a run's wire carries: the server's registry encodes each response with the codec of
 * the version it states, and a device wire encodes requests and decodes responses at its version.
 * A version with no entry uses the shipped version 1 codec.
 */
export interface NetworkVersions {
  readonly registry: VersionRegistry;
  readonly wires: readonly DeviceWire[];
}

/** Thrown when bytes on the network cannot be read back, which is always a kernel or codec bug. */
export class NetworkCodecError extends Error {
  override readonly name = "NetworkCodecError";
}

/** Thrown when the network is asked for something that cannot be carried. */
export class NetworkUsageError extends Error {
  override readonly name = "NetworkUsageError";
}

export const DEFAULT_NETWORK_LATENCY: LatencyRange = { minMs: 1, maxMs: 40 };
export const DEFAULT_FAILURE_DETECT_MS = 30_000;
const DEFAULT_MAX_HOLD_MS = 60_000;
const DEFAULT_DUPLICATE_GAP_MS = 1;

const UTF8 = new TextDecoder("utf-8", { fatal: true });

interface Frame {
  readonly token: string | null;
  readonly body: unknown;
}

function encodeFrame(token: string | null, body: unknown): Uint8Array {
  return utf8Encode(toMessageText({ token, body }));
}

function decodeFrame(bytes: Uint8Array): Frame {
  let text: string;
  try {
    text = UTF8.decode(bytes);
  } catch (cause) {
    throw new NetworkCodecError("a frame is not valid UTF-8", { cause });
  }
  const parsed = parseMessageText(text);
  if (!parsed.ok) throw new NetworkCodecError(`a frame cannot be read: ${parsed.reason}`);
  const frame = parsed.value as { token?: unknown; body?: unknown } | null;
  if (typeof frame !== "object" || frame === null || !("body" in frame)) {
    throw new NetworkCodecError("a frame has no body");
  }
  return { token: typeof frame.token === "string" ? frame.token : null, body: frame.body };
}

function kindOfBody(body: unknown): string {
  const kind = (body as { kind?: unknown } | null)?.kind;
  return typeof kind === "string" ? kind : "unknown";
}

/** The id of a device's live-update connection. */
export function liveConnectionId(device: NodeId): ConnectionId {
  return `live:${device}`;
}

function assertLatency(range: LatencyRange, name: string): void {
  if (!Number.isSafeInteger(range.minMs) || range.minMs < 1 || range.maxMs < range.minMs) {
    throw new RangeError(`${name} must be whole milliseconds from at least 1, in order`);
  }
}

function assertPositive(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive whole number`);
  }
}

function assertFault(fault: MessageFault): void {
  if (fault.kind === "delay") assertPositive(fault.byMs, "a delay");
  if (fault.kind === "duplicate") {
    assertPositive(fault.copies ?? 1, "the number of copies");
    assertPositive(fault.gapMs ?? DEFAULT_DUPLICATE_GAP_MS, "the gap between copies");
  }
  if (fault.kind === "reorder") {
    assertPositive(fault.maxHoldMs ?? DEFAULT_MAX_HOLD_MS, "the longest hold");
  }
  if (fault.kind === "rewrite" && fault.set.length === 0) {
    throw new RangeError("a rewrite must replace at least one field");
  }
}

/** The frame with the stated fields of its body replaced. A field that is not there is a script bug. */
function rewriteFrame(bytes: Uint8Array, set: readonly FieldRewrite[]): Uint8Array {
  const frame = decodeFrame(bytes);
  const body = structuredClone(frame.body);
  for (const { path, value, add } of set) {
    if (path.length === 0) throw new NetworkUsageError("a rewrite must name a field of the body");
    let holder: unknown = body;
    for (const [index, key] of path.entries()) {
      const adding = add === true && index === path.length - 1 && !Array.isArray(holder);
      if (
        typeof holder !== "object" ||
        holder === null ||
        (!adding && !Object.hasOwn(holder, key))
      ) {
        throw new NetworkUsageError(`the body has no field ${path.slice(0, index + 1).join(".")}`);
      }
      const fields = holder as Record<string | number, unknown>;
      if (index === path.length - 1) fields[key] = value;
      else holder = fields[key];
    }
  }
  return encodeFrame(frame.token, body);
}

function selects(selector: MessageSelector, message: WireMessage): boolean {
  return (
    (selector.channel === undefined || selector.channel === message.channel) &&
    (selector.from === undefined || selector.from === message.from) &&
    (selector.to === undefined || selector.to === message.to) &&
    (selector.kind === undefined || selector.kind === message.kind) &&
    (selector.where === undefined || selector.where(message))
  );
}

interface Rule extends ScriptedFault {
  firedOn: number | null;
  seen: number;
}

interface Flight {
  readonly id: number;
  readonly message: WireMessage;
  event: number;
  held: boolean;
  /** Sent before its sender crashed, and allowed to arrive anyway. */
  survivor: boolean;
}

interface Connection {
  readonly id: ConnectionId;
  readonly kind: ConnectionKind;
  readonly device: NodeId;
  alive: boolean;
  /** Requests sent on it with no response yet. */
  outstanding: number;
  /**
   * The counters of the sequenced requests counted in `outstanding`, oldest first, so an answer to
   * a duplicated request that was already answered does not count as the answer to a later one.
   */
  counters: bigint[];
  failure: number | null;
}

/**
 * Whether a response answers a request still counted as outstanding on its connection, and if so
 * stops counting that request. A response names the counter of the request it answers (FR-014).
 * A duplicated request is answered again, as `request-duplicate` or with the stored response: that
 * answer is not the answer to a later request, so it never makes a lost request look answered and
 * the transport's failure still reaches the device (machine-interface `connection-lost`). A
 * response naming no counter answers the oldest request.
 */
function answersOutstanding(connection: Connection, response: Response): boolean {
  if (connection.outstanding === 0) return false;
  const counter = response.requestCounter;
  const index = counter === null ? 0 : connection.counters.indexOf(counter);
  if (index < 0) return connection.counters.length < connection.outstanding;
  connection.counters.splice(index, 1);
  return true;
}

export class SimNetwork {
  private readonly timer: NetworkTimer;
  private readonly random: RandomStream;
  private readonly host: NetworkHost;
  private readonly record: SimNetworkOptions["record"];
  private readonly latency: LatencyRange;
  private readonly failureDetectMs: number;
  private readonly versions: NetworkVersions | null;
  private readonly rules: Rule[] = [];
  private readonly randomSources: RandomMessageFaults[] = [];
  private readonly flights = new Map<number, Flight>();
  private readonly connections = new Map<ConnectionId, Connection>();
  private readonly syncConnections = new Map<NodeId, Connection>();
  private readonly floors = new Map<string, number>();
  private readonly hintsDown = new Set<NodeId>();
  private nextMessage = 1;
  private nextFlight = 1;
  private nextConnection = 1;

  constructor(options: SimNetworkOptions) {
    this.timer = options.timer;
    this.random = options.random;
    this.host = options.host;
    this.record = options.record;
    this.latency = options.latency ?? DEFAULT_NETWORK_LATENCY;
    this.failureDetectMs = options.failureDetectMs ?? DEFAULT_FAILURE_DETECT_MS;
    this.versions = options.versions ?? null;
    assertLatency(this.latency, "network latency");
    assertPositive(this.failureDetectMs, "the failure detection time");
  }

  /** Messages on the wire or held back by a script. */
  get inFlight(): number {
    return this.flights.size;
  }

  addDevice(device: NodeId): void {
    if (device === SERVER_NODE) throw new NetworkUsageError("a device cannot be named server");
    const id = liveConnectionId(device);
    if (this.connections.has(id)) throw new NetworkUsageError(`device ${device} already exists`);
    this.connections.set(id, {
      id,
      kind: "live",
      device,
      alive: true,
      outstanding: 0,
      counters: [],
      failure: null,
    });
  }

  // The script.

  /** Applies `fault` to the one message `selector` chooses. */
  script(selector: MessageSelector, fault: MessageFault): ScriptedFault {
    assertPositive(selector.nth ?? 1, "nth");
    assertFault(fault);
    const rule: Rule = { selector, fault, firedOn: null, seen: 0 };
    this.rules.push(rule);
    return rule;
  }

  /** Scripted faults that never found their message. */
  unfiredFaults(): readonly ScriptedFault[] {
    return this.rules.filter((rule) => rule.firedOn === null);
  }

  /**
   * Adds a source of random message faults (FR-110). Only an enabled fault type is ever added, so a
   * run without one behaves exactly as before.
   */
  addRandomFaults(source: RandomMessageFaults): void {
    if (this.randomSources.some((other) => other.id === source.id)) {
      throw new NetworkUsageError(`random faults ${source.id} were already added`);
    }
    this.randomSources.push(source);
  }

  /**
   * Forgets every scripted fault, ends every random fault and brings each hint channel back up (the
   * heal phase).
   */
  restore(): void {
    this.rules.length = 0;
    this.randomSources.length = 0;
    for (const device of [...this.hintsDown]) this.setHintChannel(device, "up");
  }

  /** The device a connection belongs to, or null for a connection that has gone. */
  deviceOf(connectionId: ConnectionId): NodeId | null {
    return this.connections.get(connectionId)?.device ?? null;
  }

  /** Drops or restores one device's live-update hints. Requests and responses are not affected. */
  setHintChannel(device: NodeId, state: "up" | "down"): void {
    if (!this.connections.has(liveConnectionId(device))) {
      throw new NetworkUsageError(`unknown device ${device}`);
    }
    if (state === "down") this.hintsDown.add(device);
    else this.hintsDown.delete(device);
    this.record("net-hint-channel", [
      ["device", device],
      ["state", state],
    ]);
  }

  // Sending.

  /** Sends one sequenced request, and returns the connection its response will come back on. */
  sendRequest(device: NodeId, token: string | null, request: Request): ConnectionId {
    const connection = this.currentSyncConnection(device);
    connection.outstanding++;
    if ("nonce" in request) connection.counters.push(request.nonce.counter);
    const body = this.encodeRequestAt(request);
    this.transmit("request", device, SERVER_NODE, connection.id, encodeFrame(token, body), body);
    return connection.id;
  }

  /** Sends one transfer request on a connection of its own. */
  sendTransfer(device: NodeId, token: string | null, request: Request): ConnectionId {
    const id = `transfer:${device}:${this.nextConnection++}`;
    this.connections.set(id, {
      id,
      kind: "transfer",
      device,
      alive: true,
      outstanding: 1,
      counters: [],
      failure: null,
    });
    const body = this.encodeRequestAt(request);
    this.transmit("transfer-request", device, SERVER_NODE, id, encodeFrame(token, body), body);
    return id;
  }

  /**
   * Sends a capabilities request on a connection of its own (FR-094). It carries no token: the
   * answer names nothing about any vault or device. It is encoded at the version it states. Asking
   * again abandons the device's earlier capabilities connection, whose reply timer has already
   * expired: its late failure must not be taken for the new request's.
   */
  sendCapabilitiesRequest(device: NodeId, request: CapabilitiesRequest): ConnectionId {
    for (const earlier of [...this.connections.values()]) {
      if (earlier.kind !== "capabilities" || earlier.device !== device) continue;
      this.cancelFailure(earlier);
      earlier.alive = false;
      this.connections.delete(earlier.id);
    }
    const id = `capabilities:${device}:${this.nextConnection++}`;
    this.connections.set(id, {
      id,
      kind: "capabilities",
      device,
      alive: true,
      outstanding: 1,
      counters: [],
      failure: null,
    });
    const body = this.encodeRequestAt(request);
    this.transmit("capabilities-request", device, SERVER_NODE, id, encodeFrame(null, body), body);
    return id;
  }

  /**
   * Answers a capabilities request on its connection. The answer has one form at every version, so
   * a device at any version can read it: that is how it learns which version to use.
   */
  sendCapabilities(connectionId: ConnectionId, capabilities: CapabilitiesResponse): void {
    const body = encodeCapabilitiesResponse(capabilities);
    const connection = this.connections.get(connectionId);
    if (connection !== undefined && connection.kind !== "capabilities") {
      throw new NetworkUsageError(`a capabilities answer cannot be sent on ${connectionId}`);
    }
    if (connection === undefined || !connection.alive) {
      this.record("net-lost", [
        ["connection", connectionId],
        ["reason", "connection-closed"],
      ]);
      return;
    }
    const bytes = encodeFrame(null, body);
    this.transmit(
      "capabilities-response",
      SERVER_NODE,
      connection.device,
      connectionId,
      bytes,
      body,
    );
  }

  /** Answers on the connection a request arrived on. An answer to a closed connection is lost. */
  sendResponse(connectionId: ConnectionId, response: Response): void {
    // Encoding comes first: an incomplete result must fail here even if nobody can receive it.
    const body = this.encodeResponseAt(response);
    const connection = this.connections.get(connectionId);
    if (connection?.kind === "live") {
      throw new NetworkUsageError(`a response cannot be sent on ${connectionId}`);
    }
    if (connection === undefined || !connection.alive) {
      this.record("net-lost", [
        ["connection", connectionId],
        ["reason", "connection-closed"],
      ]);
      return;
    }
    const channel = connection.kind === "transfer" ? "transfer-response" : "response";
    const bytes = encodeFrame(null, body);
    this.transmit(channel, SERVER_NODE, connection.device, connection.id, bytes, body);
  }

  sendHint(connectionId: ConnectionId, hint: Hint): void {
    const body = encodeHint(hint);
    const connection = this.connections.get(connectionId);
    if (connection === undefined || connection.kind !== "live") {
      throw new NetworkUsageError(`a hint cannot be sent on ${connectionId}`);
    }
    const bytes = encodeFrame(null, body);
    this.transmit("hint", SERVER_NODE, connection.device, connection.id, bytes, body);
  }

  /** Ends a transfer's connection once its result has been taken. */
  closeTransfer(connectionId: ConnectionId): void {
    const connection = this.connections.get(connectionId);
    if (connection?.kind !== "transfer") return;
    this.cancelFailure(connection);
    connection.alive = false;
    this.connections.delete(connectionId);
  }

  // Crashes.

  /**
   * A node crashed. Everything addressed to it is lost and every connection it held is closed.
   * What it had already sent is lost too unless `outbound` is `deliver`.
   */
  nodeDown(node: NodeId, outbound: OutboundFate): void {
    for (const connection of [...this.connections.values()]) {
      if (connection.kind === "live") continue;
      if (node === SERVER_NODE) {
        connection.alive = false;
        this.scheduleFailure(connection);
      } else if (connection.device === node) {
        this.cancelFailure(connection);
        connection.alive = false;
        connection.outstanding = 0;
        connection.counters = [];
        if (connection.kind === "transfer" || connection.kind === "capabilities") {
          this.connections.delete(connection.id);
        }
      }
    }
    if (node !== SERVER_NODE) this.syncConnections.delete(node);
    for (const flight of [...this.flights.values()]) {
      const { message } = flight;
      if (message.to === node || (message.from === node && outbound === "drop")) {
        this.timer.cancel(flight.event);
        this.flights.delete(flight.id);
        this.lose(message, "node-crashed");
      } else if (message.from === node) {
        flight.survivor = true;
      }
    }
  }

  // Events.

  handle(event: NetworkEvent): void {
    switch (event.type) {
      case "net-arrive":
        this.arrive(event.flight);
        return;
      case "net-release":
        this.releaseAtDeadline(event.flight);
        return;
      case "net-failed":
        this.failConnection(event.connection);
        return;
      default:
        event satisfies never;
    }
  }

  private currentSyncConnection(device: NodeId): Connection {
    const current = this.syncConnections.get(device);
    if (current?.alive) return current;
    const id = `sync:${device}:${this.nextConnection++}`;
    const opened: Connection = {
      id,
      kind: "sync",
      device,
      alive: true,
      outstanding: 0,
      counters: [],
      failure: null,
    };
    this.connections.set(id, opened);
    this.syncConnections.set(device, opened);
    return opened;
  }

  private transmit(
    channel: Channel,
    from: NodeId,
    to: NodeId,
    connection: ConnectionId,
    bytes: Uint8Array,
    body: unknown,
  ): void {
    const message: WireMessage = {
      id: this.nextMessage++,
      channel,
      from,
      to,
      connection,
      kind: kindOfBody(body),
      bytes,
      sentAt: this.timer.now,
    };
    this.record("net-send", [
      ["message", message.id],
      ["channel", channel],
      ["from", from],
      ["to", to],
      ["connection", connection],
      ["kind", message.kind],
      ["digest", sha256(bytes)],
    ]);
    const latency = this.random.nextInRange(this.latency.minMs, this.latency.maxMs);
    const scripted = this.faultFor(message);
    const random = this.randomFaultFor(message);
    const fault = scripted ?? random?.fault ?? null;
    /** The random fault type that chose this message's fault, when no script did. */
    const source = scripted === null && random !== null ? faultStreamLabel(random.source) : null;
    if (channel === "hint" && this.hintsDown.has(to)) {
      this.lose(message, "hint-channel-down");
      return;
    }
    if (source !== null && fault !== null) {
      this.record("net-fault", [
        ["message", message.id],
        ["fault", fault.kind],
        ["source", source],
      ]);
    }
    if (fault?.kind === "drop") {
      this.lose(message, source ?? "scripted-drop");
      return;
    }
    if (fault?.kind === "reorder") {
      this.hold(message, fault.maxHoldMs ?? DEFAULT_MAX_HOLD_MS);
      return;
    }
    if (fault?.kind === "rewrite") {
      const rewritten: WireMessage = { ...message, bytes: rewriteFrame(message.bytes, fault.set) };
      this.record("net-rewritten", [
        ["message", message.id],
        ["digest", sha256(rewritten.bytes)],
      ]);
      const at = this.inOrderArrival(message, latency);
      this.launch(rewritten, at);
      this.releaseHeldBehind(message, at);
      return;
    }
    const arrival = this.inOrderArrival(message, latency);
    const extra = fault?.kind === "delay" ? fault.byMs : 0;
    this.launch(message, arrival + extra);
    if (fault?.kind === "duplicate") {
      const gap = fault.gapMs ?? DEFAULT_DUPLICATE_GAP_MS;
      for (let copy = 1; copy <= (fault.copies ?? 1); copy++) {
        this.launch(message, arrival + gap * copy);
      }
    }
    this.releaseHeldBehind(message, arrival + extra);
  }

  /** The first rule that reaches its chosen message claims it. Each rule fires only once. */
  private faultFor(message: WireMessage): MessageFault | null {
    let chosen: MessageFault | null = null;
    for (const rule of this.rules) {
      if (rule.firedOn !== null || !selects(rule.selector, message)) continue;
      rule.seen++;
      if (chosen === null && rule.seen >= (rule.selector.nth ?? 1)) {
        rule.firedOn = message.id;
        chosen = rule.fault;
        this.record("net-fault", [
          ["message", message.id],
          ["fault", rule.fault.kind],
        ]);
      }
    }
    return chosen;
  }

  /**
   * Asks every random source about the message, in order. Each is asked even once an earlier one
   * has answered, so its stream advances the same way whatever the others chose. The first answer
   * wins, except that a loss beats any other answer: a lost message is lost whatever else happens.
   */
  private randomFaultFor(message: WireMessage): { source: string; fault: MessageFault } | null {
    let chosen: { source: string; fault: MessageFault } | null = null;
    for (const source of this.randomSources) {
      const fault = source.decide(message, this.timer.now);
      if (fault === null) continue;
      assertFault(fault);
      if (chosen === null || (fault.kind === "drop" && chosen.fault.kind !== "drop")) {
        chosen = { source: source.id, fault };
      }
    }
    return chosen;
  }

  /** The random source that loses a message as it arrives, if any. */
  private arrivalBlockedBy(message: WireMessage): string | null {
    for (const source of this.randomSources) {
      if (source.blocksArrival?.(message, this.timer.now) === true) return source.id;
    }
    return null;
  }

  /** Keeps each connection first-in, first-out in each direction. */
  private inOrderArrival(message: WireMessage, latency: number): number {
    const link = `${message.connection}|${message.from}|${message.to}`;
    const arrival = Math.max(this.timer.now + latency, this.floors.get(link) ?? 0);
    this.floors.set(link, arrival);
    return arrival;
  }

  private launch(message: WireMessage, arrival: number): void {
    const id = this.nextFlight++;
    const event = this.timer.schedule(arrival - this.timer.now, { type: "net-arrive", flight: id });
    this.flights.set(id, { id, message, event, held: false, survivor: false });
  }

  private hold(message: WireMessage, maxHoldMs: number): void {
    const id = this.nextFlight++;
    const event = this.timer.schedule(maxHoldMs, { type: "net-release", flight: id });
    this.flights.set(id, { id, message, event, held: true, survivor: false });
  }

  /** Delivers every message held on this path straight after `message`. */
  private releaseHeldBehind(message: WireMessage, arrival: number): void {
    let after = arrival;
    for (const flight of this.flights.values()) {
      const held = flight.message;
      if (!flight.held || held.id === message.id) continue;
      if (held.channel !== message.channel || held.from !== message.from) continue;
      if (held.to !== message.to) continue;
      this.timer.cancel(flight.event);
      after++;
      flight.held = false;
      flight.event = this.timer.schedule(after - this.timer.now, {
        type: "net-arrive",
        flight: flight.id,
      });
      this.record("net-reordered", [
        ["message", held.id],
        ["behind", message.id],
      ]);
    }
  }

  private releaseAtDeadline(flightId: number): void {
    const flight = this.flights.get(flightId);
    if (flight === undefined) return;
    flight.held = false;
    const latency = this.random.nextInRange(this.latency.minMs, this.latency.maxMs);
    flight.event = this.timer.schedule(latency, { type: "net-arrive", flight: flightId });
  }

  private arrive(flightId: number): void {
    const flight = this.flights.get(flightId);
    if (flight === undefined) return;
    this.flights.delete(flightId);
    const { message } = flight;
    if (!this.host.isUp(message.to)) {
      this.lose(message, "destination-down");
      return;
    }
    const blockedBy = this.arrivalBlockedBy(message);
    if (blockedBy !== null) {
      this.lose(message, faultStreamLabel(blockedBy));
      return;
    }
    if (message.channel === "hint" && this.hintsDown.has(message.to)) {
      this.lose(message, "hint-channel-down");
      return;
    }
    const connection = this.connections.get(message.connection);
    if (message.to !== SERVER_NODE && !connection?.alive && !flight.survivor) {
      this.lose(message, "connection-closed");
      return;
    }
    this.record("net-deliver", [
      ["message", message.id],
      ["channel", message.channel],
      ["to", message.to],
    ]);
    this.handOver(message, decodeFrame(message.bytes), connection);
  }

  private handOver(message: WireMessage, frame: Frame, connection: Connection | undefined): void {
    switch (message.channel) {
      case "request":
      case "transfer-request":
      case "capabilities-request":
        this.host.requestArrived(message.connection, frame.token, frame.body);
        return;
      case "capabilities-response": {
        const capabilities = decodeCapabilitiesResponse(frame.body);
        if (!capabilities.ok) {
          throw new NetworkCodecError(
            `a capabilities answer cannot be read: ${capabilities.reason}`,
          );
        }
        // The answer ends its connection, so a duplicate of it is lost as the connection is closed.
        if (connection !== undefined) {
          this.cancelFailure(connection);
          connection.outstanding = 0;
          connection.alive = false;
          this.connections.delete(connection.id);
        }
        this.host.capabilitiesArrived(message.to, capabilities.value);
        return;
      }
      case "response": {
        const response = this.readResponse(frame.body);
        if (connection !== undefined && answersOutstanding(connection, response)) {
          connection.outstanding--;
        }
        this.host.responseArrived(message.to, response);
        return;
      }
      case "transfer-response": {
        if (connection !== undefined) connection.outstanding = 0;
        const response = this.readResponse(frame.body);
        this.host.transferResponseArrived(message.to, message.connection, response);
        return;
      }
      case "hint": {
        const hint = decodeHint(frame.body);
        if (!hint.ok) throw new NetworkCodecError(`a hint cannot be read: ${hint.reason}`);
        this.host.hintArrived(message.to, hint.value);
        return;
      }
      default:
        message.channel satisfies never;
    }
  }

  /** The device wire for the version a message states, or null for the shipped codec. */
  private wireAt(version: unknown): DeviceWire | null {
    return this.versions?.wires.find((wire) => wire.version === version) ?? null;
  }

  private encodeRequestAt(request: Request): unknown {
    const wire = this.wireAt(request.version);
    return wire === null ? encodeRequest(request) : wire.encodeRequest(request);
  }

  private encodeResponseAt(response: Response): unknown {
    const codec = this.versions?.registry.codec(response.version) ?? null;
    return codec === null ? encodeResponse(response) : codec.encodeResponse(response);
  }

  private readResponse(body: unknown): Response {
    const wire = this.wireAt((body as { version?: unknown } | null)?.version);
    const response = wire === null ? decodeResponse(body) : wire.decodeResponse(body);
    if (!response.ok) throw new NetworkCodecError(`a response cannot be read: ${response.reason}`);
    return response.value;
  }

  private lose(message: WireMessage, reason: string): void {
    this.record("net-lost", [
      ["message", message.id],
      ["channel", message.channel],
      ["reason", reason],
    ]);
    if (message.channel === "hint") return;
    const connection = this.connections.get(message.connection);
    if (connection !== undefined) this.scheduleFailure(connection);
  }

  private scheduleFailure(connection: Connection): void {
    if (connection.outstanding === 0 || connection.failure !== null) return;
    connection.failure = this.timer.schedule(this.failureDetectMs, {
      type: "net-failed",
      connection: connection.id,
    });
  }

  private cancelFailure(connection: Connection): void {
    if (connection.failure !== null) this.timer.cancel(connection.failure);
    connection.failure = null;
  }

  private failConnection(connectionId: ConnectionId): void {
    const connection = this.connections.get(connectionId);
    if (connection === undefined || connection.kind === "live") return;
    connection.failure = null;
    // A response that arrived in the meantime means the transport did not fail after all.
    if (connection.outstanding === 0) return;
    connection.outstanding = 0;
    connection.counters = [];
    connection.alive = false;
    this.record("net-connection-failed", [["connection", connectionId]]);
    this.host.connectionFailed(connection.device, connectionId, connection.kind);
  }
}
