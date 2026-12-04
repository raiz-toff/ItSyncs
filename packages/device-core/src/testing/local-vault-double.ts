import {
  type ContentHash,
  type ExpectedContent,
  type GroupMoveStep,
  type IntentResult,
  type LocalFileInfo,
  type LocalVault,
  type SafeCount,
  sha256ContentHash,
  toByteSize,
  type VaultEvent,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import { FolderCountingMap } from "./versioned-map.js";

/** Thrown by `applyIntent` when a scripted crash lands inside it. */
export class SimulatedVaultCrash extends Error {
  constructor() {
    super("the device crashed inside a local file change");
    this.name = "SimulatedVaultCrash";
  }
}

/**
 * Something the simulated user did to the vault, reported the moment it happens. The harness gives
 * every file and every save its identity from these, so no action can reach the vault unrecorded.
 */
export type VaultUserAction =
  | {
      readonly kind: "save";
      readonly path: VaultPath;
      readonly contentHash: ContentHash;
      /** What the file held just before the save. Null when the path was empty. */
      readonly priorHash: ContentHash | null;
    }
  | {
      readonly kind: "delete";
      readonly path: VaultPath;
      /** What the file held when the user deleted it. */
      readonly localHash: ContentHash;
    }
  | { readonly kind: "rename"; readonly fromPath: VaultPath; readonly toPath: VaultPath }
  /** A starting file put in place to set up a scenario. */
  | { readonly kind: "seed"; readonly path: VaultPath; readonly contentHash: ContentHash };

export interface LocalVaultDoubleOptions {
  /** Where a `write` intent reads its bytes: the device store's staged content. */
  readonly staged: (hash: ContentHash) => Uint8Array | null;
  /** Told of each user action as the script performs it. */
  readonly onUserAction?: (action: VaultUserAction) => void;
  /** The delay of each echo in virtual milliseconds, drawn from the `effect-latency` stream. */
  readonly echoDelayMs?: () => number;
  readonly startMs?: number;
  /**
   * A further skew the simulation kernel adds to the device clock, given the double's virtual time,
   * as its `clock-skew` fault does. It lives in the options, not on the disk, so it outlives a crash.
   * Defaults to none.
   */
  readonly clockSkewMs?: (clockMs: number) => number;
}

/** Bytes a torn write left at a path, for the kernel's independent oracle (INV-4). */
export interface TornWrite {
  readonly path: VaultPath;
  readonly hash: ContentHash;
}

interface StoredFile {
  readonly bytes: Uint8Array;
  readonly modifiedMs: number;
}

/** What outlives a crash: the files, the temporary copies, the torn-write record and the clock. */
interface VaultDisk {
  readonly files: Map<VaultPath, StoredFile>;
  readonly temporary: Map<string, Uint8Array>;
  readonly torn: TornWrite[];
  clockMs: number;
  skewMs: number;
}

/**
 * An event on its way from the platform. `echo` only lets a script hold or lose the double's own
 * events. The suppression decision never reads it, because a real adapter cannot know it.
 */
interface RawEvent {
  readonly order: number;
  readonly dueMs: number;
  readonly kind: VaultEvent["kind"];
  readonly path: VaultPath;
  readonly toPath: VaultPath | null;
  readonly modifiedMs: number;
  readonly echo: boolean;
}

interface PendingEcho {
  readonly hash: ContentHash;
  readonly echoes: number;
}

const APPLIED: IntentResult = { kind: "applied" };
const ALREADY_APPLIED: IntentResult = { kind: "already-applied" };
const IO_FAILURE: IntentResult = { kind: "failed", cause: "io" };

function matches(current: ContentHash | null, expected: ExpectedContent): boolean {
  return expected === "absent" ? current === null : current === expected;
}

function refused(found: ContentHash | null): IntentResult {
  return { kind: "expectation-failed", found: found ?? "absent" };
}

function renameKey(from: VaultPath, to: VaultPath): string {
  return `${from}\n${to}`;
}

function ancestorsOf(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

/**
 * The `LocalVault` double (table-h-interfaces section 10).
 *
 * It models the vault, the platform's event stream and the adapter's echo filter. Every change
 * raises an event that carries only paths and a modification time. Whether an echo is suppressed is
 * decided when the event arrives, from the file's state at that moment (FR-130). Only create, modify
 * and rename events can be suppressed. A delete event always reaches the core, because the core
 * alone knows the bindings and open intents that decide it (FR-130, FR-144).
 */
export class LocalVaultDouble implements LocalVault {
  readonly #options: LocalVaultDoubleOptions;
  readonly #disk: VaultDisk;
  readonly #pendingWrites = new Map<VaultPath, PendingEcho>();
  readonly #pendingRenames = new Map<string, PendingEcho>();
  readonly #failures = new Set<string>();
  #queue: RawEvent[] = [];
  #held: RawEvent[] = [];
  #delivered: VaultEvent[] = [];
  #holding = false;
  #order = 0;
  #crashAfterWrites: number | null = null;
  #tornPrefixLength: number | null = null;
  #dead = false;

  constructor(options: LocalVaultDoubleOptions, disk?: VaultDisk) {
    this.#options = options;
    this.#disk = disk ?? {
      files: new Map(),
      temporary: new Map(),
      torn: [],
      clockMs: options.startMs ?? 0,
      skewMs: 0,
    };
  }

  // The LocalVault interface.

  read(path: VaultPath): Uint8Array | null {
    this.#assertRunning();
    const file = this.#disk.files.get(path);
    return file === undefined ? null : Uint8Array.from(file.bytes);
  }

  hash(path: VaultPath): ContentHash | null {
    this.#assertRunning();
    return this.#hashOf(path);
  }

  list(): readonly LocalFileInfo[] {
    this.#assertRunning();
    return [...this.#disk.files.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([path, file]) => ({
        path,
        size: toByteSize(file.bytes.length),
        modifiedMs: file.modifiedMs,
      }));
  }

  applyIntent(intent: VaultIntent): IntentResult {
    this.#assertRunning();
    if (!intent.started) {
      throw new RangeError(`intent ${intent.intentId} was applied before started was committed`);
    }
    const failureKey = this.#failureKey(intent.intentId, intent.nextStep);
    if (this.#failures.delete(failureKey)) return IO_FAILURE;
    const result = this.#apply(intent);
    this.#crashAfterWrites = null;
    this.#tornPrefixLength = null;
    return result;
  }

  // The user and the platform.

  /** Puts a file in place with no event, to set up a scenario. */
  seedFile(path: VaultPath, bytes: Uint8Array): void {
    this.#assertRunning();
    this.#disk.files.set(path, { bytes: Uint8Array.from(bytes), modifiedMs: this.nowMs() });
    this.#options.onUserAction?.({
      kind: "seed",
      path,
      contentHash: sha256ContentHash(bytes),
    });
  }

  userSave(path: VaultPath, bytes: Uint8Array): void {
    this.#assertRunning();
    if (this.#blocked(path)) throw new RangeError(`${path} is blocked by another file`);
    const priorHash = this.#hashOf(path);
    const kind = priorHash === null ? "create" : "modify";
    this.#disk.files.set(path, { bytes: Uint8Array.from(bytes), modifiedMs: this.nowMs() });
    this.#options.onUserAction?.({
      kind: "save",
      path,
      contentHash: sha256ContentHash(bytes),
      priorHash,
    });
    this.#raise(kind, path, null, false);
  }

  userDelete(path: VaultPath): void {
    this.#assertRunning();
    const localHash = this.#hashOf(path);
    if (localHash === null) throw new RangeError(`${path} does not exist`);
    this.#disk.files.delete(path);
    this.#options.onUserAction?.({ kind: "delete", path, localHash });
    this.#raise("delete", path, null, false);
  }

  userRename(from: VaultPath, to: VaultPath): void {
    this.#assertRunning();
    const file = this.#disk.files.get(from);
    if (file === undefined) throw new RangeError(`${from} does not exist`);
    if (this.#disk.files.has(to) || this.#blocked(to)) throw new RangeError(`${to} is occupied`);
    this.#disk.files.delete(from);
    this.#disk.files.set(to, file);
    this.#options.onUserAction?.({ kind: "rename", fromPath: from, toPath: to });
    this.#raise("rename", from, to, false);
  }

  /**
   * The user renames a folder: every file under `from` moves under `to`, and the vault raises one
   * rename event for the folder, as a real file system does.
   */
  userRenameFolder(from: VaultPath, to: VaultPath): void {
    this.#assertRunning();
    const prefix = `${from}/`;
    const moves = [...this.#disk.files.keys()]
      .filter((path) => path.startsWith(prefix))
      .sort()
      .map((path) => ({ path, toPath: `${to}/${path.slice(prefix.length)}` as VaultPath }));
    if (moves.length === 0) throw new RangeError(`${from} is not a folder`);
    for (const { toPath } of moves) {
      if (this.#disk.files.has(toPath) || this.#blocked(toPath)) {
        throw new RangeError(`${toPath} is occupied`);
      }
    }
    for (const { path, toPath } of moves) {
      const file = this.#disk.files.get(path);
      if (file === undefined) continue;
      this.#disk.files.delete(path);
      this.#disk.files.set(toPath, file);
      this.#options.onUserAction?.({ kind: "rename", fromPath: path, toPath });
    }
    this.#raise("rename", from, to, false);
  }

  /** The file disappears with no vault event, as with cloud eviction or unmounted storage. */
  evict(path: VaultPath): void {
    this.#assertRunning();
    this.#disk.files.delete(path);
  }

  // The skewable clock.

  /** The device clock, which modification times come from. */
  nowMs(): number {
    const { clockMs, skewMs } = this.#disk;
    return clockMs + skewMs + (this.#options.clockSkewMs?.(clockMs) ?? 0);
  }

  /** Skews the device clock. A negative skew makes modification times run backwards. */
  setClockSkew(skewMs: number): void {
    this.#disk.skewMs = skewMs;
  }

  /** Moves virtual time forward and delivers the events now due. */
  advance(ms: number): void {
    this.#assertRunning();
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError("time only moves forward");
    this.#disk.clockMs += ms;
    this.#deliverDue();
  }

  // Scripting the echoes.

  /** Holds every echo raised from now on, while user events keep flowing. */
  holdEchoes(): void {
    this.#assertRunning();
    this.#holding = true;
  }

  /** Stops holding, so the held echoes arrive late. */
  releaseEchoes(): void {
    this.#assertRunning();
    this.#holding = false;
    for (const raw of this.#held) this.#queue.push({ ...raw, dueMs: this.#disk.clockMs });
    this.#held = [];
  }

  /** The platform never delivers the undelivered echoes that touch this path. */
  loseEchoes(path: VaultPath): void {
    this.#assertRunning();
    const kept = (raw: RawEvent): boolean =>
      !raw.echo || (raw.path !== path && raw.toPath !== path);
    this.#held = this.#held.filter(kept);
    this.#queue = this.#queue.filter(kept);
  }

  /** Delivers every event that is not held, however long its delay. */
  settle(): void {
    this.#assertRunning();
    const latest = this.#queue.reduce((max, raw) => Math.max(max, raw.dueMs), this.#disk.clockMs);
    this.#disk.clockMs = latest;
    this.#deliverDue();
  }

  /** The events that reached the core since the last call, in order. */
  takeEvents(): readonly VaultEvent[] {
    const events = this.#delivered;
    this.#delivered = [];
    return events;
  }

  // Scripting faults.

  /** The next intent crashes after this many internal writes. */
  crashInsideNextIntent(writes: number): void {
    this.#crashAfterWrites = writes;
  }

  /** The next write crashes, leaving this many leading bytes of the new content at the path. */
  tearNextWrite(prefixLength: number): void {
    this.#tornPrefixLength = prefixLength;
  }

  /** One application of this intent, or of one step of a group, fails with nothing changed. */
  failNextApply(intentId: SafeCount, step: SafeCount = 0 as SafeCount): void {
    this.#failures.add(this.#failureKey(intentId, step));
  }

  tornWrites(): readonly TornWrite[] {
    return [...this.#disk.torn];
  }

  temporaryContents(): readonly Uint8Array[] {
    return [...this.#disk.temporary.values()].map((bytes) => Uint8Array.from(bytes));
  }

  /**
   * Ends this instance and returns the vault after a restart. Files and temporary copies remain.
   * Events still on their way and the record of pending echoes are lost, as they are in a real app.
   */
  crash(): LocalVaultDouble {
    this.#dead = true;
    return new LocalVaultDouble(this.#options, this.#disk);
  }

  // Applying intents.

  #apply(intent: VaultIntent): IntentResult {
    switch (intent.action) {
      case "write":
        return intent.toPath === null || intent.toPath === intent.path
          ? this.#applyWrite(intent)
          : this.#applyWriteToNewPath(intent, intent.toPath);
      case "move":
        return this.#applyMove(intent);
      case "remove":
      case "remove-held":
        return this.#applyRemove(intent);
      case "group-move":
        return this.#applyGroupStep(intent);
    }
  }

  #applyWrite(intent: VaultIntent): IntentResult {
    const { path, contentHash } = intent;
    if (contentHash === null) return IO_FAILURE;
    const current = this.#hashOf(path);
    const temporaryKey = `intent-${intent.intentId}`;
    if (current === contentHash) {
      this.#disk.temporary.delete(temporaryKey);
      return ALREADY_APPLIED;
    }
    const copy = this.#disk.temporary.get(temporaryKey);
    // A copy left by an older intent with this ID holds other bytes, and is never resumed from.
    const recoverable = copy !== undefined && sha256ContentHash(copy) === contentHash ? copy : null;
    const resuming = current === null && recoverable !== null;
    if (!resuming && !matches(current, intent.expectedSource)) {
      this.#disk.temporary.delete(temporaryKey);
      return refused(current);
    }
    if (this.#blocked(path)) return IO_FAILURE;
    const bytes = resuming ? recoverable : this.#stagedBytes(contentHash);
    if (bytes === null) return IO_FAILURE;
    this.#replaceFile(path, temporaryKey, bytes, contentHash);
    return APPLIED;
  }

  /** Changes both path and content: the new file lands first, and only then the source goes. */
  #applyWriteToNewPath(intent: VaultIntent, toPath: VaultPath): IntentResult {
    const { path, contentHash } = intent;
    if (contentHash === null) return IO_FAILURE;
    const source = this.#hashOf(path);
    const target = this.#hashOf(toPath);
    if (source === null && target === contentHash) return ALREADY_APPLIED;
    if (!matches(source, intent.expectedSource)) return refused(source);
    if (target !== contentHash) {
      if (!matches(target, intent.expectedTarget)) return refused(target);
      if (this.#blocked(toPath)) return IO_FAILURE;
      const bytes = this.#stagedBytes(contentHash);
      if (bytes === null) return IO_FAILURE;
      this.#replaceFile(toPath, `intent-${intent.intentId}`, bytes, contentHash);
    }
    this.#removeFile(path);
    return APPLIED;
  }

  #applyMove(intent: VaultIntent): IntentResult {
    const { path, toPath, expectedSource, expectedTarget } = intent;
    if (toPath === null) return IO_FAILURE;
    if (toPath === path) return ALREADY_APPLIED;
    return this.#moveWithinVault(path, toPath, expectedSource, expectedTarget);
  }

  #applyRemove(intent: VaultIntent): IntentResult {
    const current = this.#hashOf(intent.path);
    if (current === null) return ALREADY_APPLIED;
    if (!matches(current, intent.expectedSource)) return refused(current);
    this.#removeFile(intent.path);
    return APPLIED;
  }

  /** Applies the one step `nextStep` names. The core advances `nextStep` durably between calls. */
  #applyGroupStep(intent: VaultIntent): IntentResult {
    if (intent.steps === null) return IO_FAILURE;
    const step = intent.steps[intent.nextStep];
    if (step === undefined || step.state === "done" || step.state === "deferred") {
      return ALREADY_APPLIED;
    }
    if (step.state === "at-temporary") return this.#moveFromTemporary(step);
    if (step.state === "discard") return this.#discardTemporary(step);
    if (step.temporaryPath !== null) return this.#moveToTemporary(step, step.temporaryPath);
    return this.#moveWithinVault(
      step.fromPath,
      step.toPath,
      step.expectedSource,
      step.expectedTarget,
    );
  }

  #moveWithinVault(
    from: VaultPath,
    to: VaultPath,
    expectedSource: ExpectedContent,
    expectedTarget: ExpectedContent,
  ): IntentResult {
    const source = this.#hashOf(from);
    const target = this.#hashOf(to);
    if (source === null) {
      return expectedSource !== "absent" && target === expectedSource
        ? ALREADY_APPLIED
        : refused(null);
    }
    if (!matches(source, expectedSource)) return refused(source);
    // Identical bytes at the target complete the move only when the target was expected to hold
    // them. A move that expects an absent target never removes a source over another file's copy.
    if (target === source && matches(target, expectedTarget)) {
      this.#removeFile(from);
      return APPLIED;
    }
    if (!matches(target, expectedTarget)) return refused(target);
    if (this.#blocked(to)) return IO_FAILURE;
    this.#checkpoint();
    this.#disk.files.set(to, this.#disk.files.get(from) as StoredFile);
    this.#disk.files.delete(from);
    this.#pendingWrites.delete(from);
    const key = renameKey(from, to);
    const pending = this.#pendingRenames.get(key);
    this.#pendingRenames.set(key, { hash: source, echoes: (pending?.echoes ?? 0) + 1 });
    this.#raise("rename", from, to, true);
    this.#checkpoint();
    return APPLIED;
  }

  /** The platform sees the file leave the vault, so this is a delete event at the source. */
  #moveToTemporary(step: GroupMoveStep, temporaryPath: VaultPath): IntentResult {
    const source = this.#hashOf(step.fromPath);
    const copy = this.#disk.temporary.get(temporaryPath);
    if (source === null) {
      const landed = copy !== undefined && sha256ContentHash(copy) === step.expectedSource;
      return landed ? ALREADY_APPLIED : refused(null);
    }
    if (!matches(source, step.expectedSource)) return refused(source);
    const file = this.#disk.files.get(step.fromPath) as StoredFile;
    this.#checkpoint();
    this.#disk.temporary.set(temporaryPath, Uint8Array.from(file.bytes));
    this.#removeFile(step.fromPath);
    return APPLIED;
  }

  /** Removes the member's copy outside the vault. Nothing in the vault changes, so no event. */
  #discardTemporary(step: GroupMoveStep): IntentResult {
    if (step.temporaryPath === null) return IO_FAILURE;
    if (!this.#disk.temporary.has(step.temporaryPath)) return ALREADY_APPLIED;
    this.#checkpoint();
    this.#disk.temporary.delete(step.temporaryPath);
    this.#checkpoint();
    return APPLIED;
  }

  /** The platform sees a new file arrive, so this is a create event at the target. */
  #moveFromTemporary(step: GroupMoveStep): IntentResult {
    if (step.temporaryPath === null || step.expectedSource === "absent") return IO_FAILURE;
    const expected = step.expectedSource;
    const copy = this.#disk.temporary.get(step.temporaryPath);
    const target = this.#hashOf(step.toPath);
    if (copy === undefined) return target === expected ? ALREADY_APPLIED : refused(null);
    const held = sha256ContentHash(copy);
    if (held !== expected) return refused(held);
    if (target === expected) {
      this.#disk.temporary.delete(step.temporaryPath);
      return ALREADY_APPLIED;
    }
    if (!matches(target, step.expectedTarget)) return refused(target);
    if (this.#blocked(step.toPath)) return IO_FAILURE;
    this.#checkpoint();
    const kind = target === null ? "create" : "modify";
    this.#disk.files.set(step.toPath, { bytes: copy, modifiedMs: this.nowMs() });
    this.#expectWrite(step.toPath, expected);
    this.#raise(kind, step.toPath, null, true);
    this.#checkpoint();
    this.#disk.temporary.delete(step.temporaryPath);
    this.#checkpoint();
    return APPLIED;
  }

  /**
   * Replaces a file through a temporary copy outside the vault. On a platform with no atomic
   * replace the old file goes first, so a crash can leave the path empty with the bytes recoverable.
   */
  #replaceFile(path: VaultPath, temporaryKey: string, bytes: Uint8Array, hash: ContentHash): void {
    const existed = this.#disk.files.has(path);
    if (this.#tornPrefixLength !== null) this.#tear(path, bytes);
    this.#checkpoint();
    this.#disk.temporary.set(temporaryKey, Uint8Array.from(bytes));
    this.#checkpoint();
    if (existed) {
      this.#disk.files.delete(path);
      this.#checkpoint();
    }
    this.#disk.files.set(path, { bytes: Uint8Array.from(bytes), modifiedMs: this.nowMs() });
    this.#disk.temporary.delete(temporaryKey);
    this.#expectWrite(path, hash);
    this.#raise(existed ? "modify" : "create", path, null, true);
    this.#checkpoint();
  }

  #removeFile(path: VaultPath): void {
    this.#checkpoint();
    this.#disk.files.delete(path);
    this.#pendingWrites.delete(path);
    this.#raise("delete", path, null, true);
    this.#checkpoint();
  }

  #tear(path: VaultPath, bytes: Uint8Array): never {
    const length = Math.max(0, Math.min(this.#tornPrefixLength ?? 0, bytes.length - 1));
    const prefix = bytes.slice(0, length);
    this.#disk.files.set(path, { bytes: prefix, modifiedMs: this.nowMs() });
    this.#disk.torn.push({ path, hash: sha256ContentHash(prefix) });
    this.#dead = true;
    throw new SimulatedVaultCrash();
  }

  #checkpoint(): void {
    if (this.#crashAfterWrites === null) return;
    if (this.#crashAfterWrites === 0) {
      this.#crashAfterWrites = null;
      this.#dead = true;
      throw new SimulatedVaultCrash();
    }
    this.#crashAfterWrites--;
  }

  #stagedBytes(hash: ContentHash): Uint8Array | null {
    const bytes = this.#options.staged(hash);
    return bytes !== null && sha256ContentHash(bytes) === hash ? bytes : null;
  }

  /** A real file system refuses a file under a file, or a file over a folder. */
  #blocked(path: VaultPath): boolean {
    const files = this.#disk.files;
    if (ancestorsOf(path).some((ancestor) => files.has(ancestor as VaultPath))) return true;
    // A map that counts the files below each folder answers without reading every path.
    if (files instanceof FolderCountingMap) return files.hasBelow(path);
    return [...files.keys()].some((other) => other.startsWith(`${path}/`));
  }

  #hashOf(path: VaultPath): ContentHash | null {
    const file = this.#disk.files.get(path);
    return file === undefined ? null : sha256ContentHash(file.bytes);
  }

  #failureKey(intentId: SafeCount, step: SafeCount): string {
    return `${intentId}:${step}`;
  }

  #assertRunning(): void {
    if (this.#dead) throw new Error("this vault instance ended in a crash");
  }

  // Events and echo suppression.

  #expectWrite(path: VaultPath, hash: ContentHash): void {
    const echoes = (this.#pendingWrites.get(path)?.echoes ?? 0) + 1;
    this.#pendingWrites.set(path, { hash, echoes });
  }

  #raise(kind: VaultEvent["kind"], path: VaultPath, toPath: VaultPath | null, echo: boolean): void {
    const delay = echo ? (this.#options.echoDelayMs?.() ?? 0) : 0;
    if (!Number.isFinite(delay) || delay < 0) throw new RangeError("an echo delay is not negative");
    const raw: RawEvent = {
      order: this.#order++,
      dueMs: this.#disk.clockMs + delay,
      kind,
      path,
      toPath,
      modifiedMs: this.nowMs(),
      echo,
    };
    if (echo && this.#holding) this.#held.push(raw);
    else this.#queue.push(raw);
  }

  #deliverDue(): void {
    const due = this.#queue
      .filter((raw) => raw.dueMs <= this.#disk.clockMs)
      .sort((a, b) => a.dueMs - b.dueMs || a.order - b.order);
    this.#queue = this.#queue.filter((raw) => raw.dueMs > this.#disk.clockMs);
    for (const raw of due) {
      if (!this.#isSuppressed(raw)) this.#reachCore(raw);
    }
  }

  /** Rule 7, decided from the file's state when the event arrives. */
  #isSuppressed(raw: RawEvent): boolean {
    if (raw.kind === "create" || raw.kind === "modify") {
      const pending = this.#pendingWrites.get(raw.path);
      if (pending === undefined || this.#hashOf(raw.path) !== pending.hash) return false;
      this.#consume(this.#pendingWrites, raw.path, pending);
      return true;
    }
    if (raw.kind === "rename" && raw.toPath !== null) {
      const key = renameKey(raw.path, raw.toPath);
      const pending = this.#pendingRenames.get(key);
      if (pending === undefined) return false;
      if (this.#disk.files.has(raw.path) || this.#hashOf(raw.toPath) !== pending.hash) return false;
      this.#consume(this.#pendingRenames, key, pending);
      return true;
    }
    return false;
  }

  #consume<Key>(table: Map<Key, PendingEcho>, key: Key, pending: PendingEcho): void {
    if (pending.echoes > 1) table.set(key, { ...pending, echoes: pending.echoes - 1 });
    else table.delete(key);
  }

  /** Any event that reaches the core ends the pending echo of every path it names. */
  #reachCore(raw: RawEvent): void {
    this.#endPendingEchoes(raw.path);
    if (raw.toPath !== null) this.#endPendingEchoes(raw.toPath);
    const { kind, path, toPath, modifiedMs } = raw;
    this.#delivered.push(
      kind === "rename" && toPath !== null
        ? { kind, path, toPath, modifiedMs }
        : { kind: kind as "create" | "modify" | "delete", path, modifiedMs },
    );
  }

  #endPendingEchoes(path: VaultPath): void {
    this.#pendingWrites.delete(path);
    for (const key of [...this.#pendingRenames.keys()]) {
      if (key.split("\n").includes(path)) this.#pendingRenames.delete(key);
    }
  }
}
