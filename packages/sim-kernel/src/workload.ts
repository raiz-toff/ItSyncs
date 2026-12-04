/**
 * The random workload (contract section 3, "Random workload"). A run's workload is a pure function
 * of its seed: every random choice is drawn up front from the `workload` stream (K4), and nothing
 * reads `Date`, `Math.random` or any other ambient source.
 *
 * What a choice means can depend on the run's state, which the seed alone cannot know: a device
 * deletes a file only if its vault still holds one, a web edit names the revision the owner last
 * read, an owner decision names a hold the server actually opened. So the workload is a list of
 * actions whose random parts are already drawn, each at a virtual time, and `resolveAction` turns
 * one action into the kernel's own schedule steps against a read-only view of the run at that
 * instant. Resolution draws nothing, so a run stays a pure function of its seed and its view.
 *
 * Every run has 3 devices and about 60 user actions per device, over a small shared set of paths,
 * so the devices contend for the same files. The profile adds chaos actions by its weights.
 *
 * How a run uses this (T186): for each action in order, advance virtual time to `atMs`, call
 * `resolveAction` with a view of the run and apply each step it returns, then heal and settle.
 *
 * Recovery actions (T208) are off unless a caller asks for them (`WorkloadOptions.recovery`):
 * creates at paths outside the vault's synced set, held-item and missing-item choices, and batches
 * of disk changes the delete guard may hold. They are drawn from a stream of their own and only
 * added between the other actions, so asking for them changes none of the others.
 *
 * Under the `user-choices` profile the users also answer choices at random points of the device's work
 * (`CHOICE_ACTION_KINDS`). They too are drawn from a stream of their own and only added.
 */

import {
  type ContentHash,
  type DeviceId,
  type FileId,
  type RevisionId,
  type Seq,
  sha256ContentHash,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { OwnerActionKind } from "@obsidockd/server-core";
import { SERVER_NODE } from "./network.js";
import {
  CHAOS_ACTION_KINDS,
  type ChaosActionKind,
  type ProfilePlan,
  planProfile,
  type RandomProfileId,
} from "./profiles.js";
import { type RandomStream, RandomStreams } from "./rng.js";
import { DEVICE_WORK, type DeviceWork, type ScriptedStep } from "./run.js";
import { SCRIPTED_VAULT } from "./truth.js";

// The paths the devices contend for.

/** The folders of the shared path set. A folder move takes one of them to another. */
export const WORKLOAD_FOLDERS: readonly VaultPath[] = ["notes", "daily", "archive"] as VaultPath[];

/** The shared path set. The first `HOT_PATHS` are drawn half the time, so devices collide often. */
export const WORKLOAD_PATHS: readonly VaultPath[] = [
  "notes/a.md",
  "inbox.md",
  "notes/b.md",
  "notes/c.md",
  "daily/a.md",
  "daily/b.md",
  "daily/c.md",
  "archive/a.md",
  "archive/b.md",
  "archive/c.md",
  "todo.md",
] as VaultPath[];

const HOT_PATHS = 3;

// Actions.

/** The actions of a device's user. Each counts towards the device's user actions. */
export const USER_ACTION_KINDS = [
  "create",
  "edit",
  "rename",
  "folder-move",
  "delete",
  "offline",
  "suspend",
  "evict",
  "selective-sync",
] as const;
export type UserActionKind = (typeof USER_ACTION_KINDS)[number];

/** The second half of an action that lasts a while, at the virtual time it ends. */
export const FOLLOW_UP_KINDS = [
  "offline-end",
  "resume",
  "selective-sync-end",
  "connection-return",
  "restart-node",
] as const;
export type FollowUpKind = (typeof FOLLOW_UP_KINDS)[number];

/**
 * The recovery actions (T208), each off unless a caller asks for them:
 *
 * - `create-outside`: a device's user creates a file under a folder the server reports outside the
 *   vault's synced set (`WORKLOAD_OUTSIDE_FOLDERS`), sent as a create, or offered if the device
 *   later cold-starts;
 * - `held-choice`: the user answers a held item, `remove-local-copy` for one item or for all of
 *   them, or `keep` (FR-134);
 * - `missing-choice`: the user answers a missing item, `download-again` or `keep` (FR-119);
 * - `disk-change-batch`: while the server is down, its plain files are written outside it, so its
 *   startup offers them to the delete guard as one batch, which a large batch makes it hold
 *   (FR-132).
 */
export const RECOVERY_ACTION_KINDS = [
  "create-outside",
  "held-choice",
  "missing-choice",
  "disk-change-batch",
] as const;
export type RecoveryActionKind = (typeof RECOVERY_ACTION_KINDS)[number];

/**
 * The actions of the `user-choices` profile (section 3, "User choices"), always in pairs:
 *
 * - `choice-moment`: time passes until the device is in the middle of some work, or for a while;
 * - `user-choice`: at that moment the device's user downloads a missing file again, decides a held
 *   item, keeps either, decides all held items, asks for a sync now or changes the selective-sync
 *   rules. With no item to decide the user asks for a sync.
 */
export const CHOICE_ACTION_KINDS = ["choice-moment", "user-choice"] as const;
export type ChoiceActionKind = (typeof CHOICE_ACTION_KINDS)[number];

/** How many choices a `user-choices` run draws while its workload lasts, and after it. */
export const CHOICES_DURING = 60;
export const CHOICES_AFTER = 8;

/** How long after the last other action the last choices fall, in all. */
export const CHOICES_AFTER_MS = 120_000;

/** The longest a `choice-moment` waits, and the latest event of the work it waits for. */
export const CHOICE_WINDOW_MS = 4_000;
export const CHOICE_LATEST_EVENT = 12;

/** The stream choices are drawn from, apart from the `workload` stream (K4). */
export const CHOICE_STREAM_LABEL = "workload:choices";

export type WorkloadActionKind =
  | UserActionKind
  | ChaosActionKind
  | FollowUpKind
  | RecoveryActionKind
  | ChoiceActionKind;

/** The relative weights of the recovery actions when a caller names none. */
export const RECOVERY_ACTION_WEIGHTS: Readonly<Record<RecoveryActionKind, number>> = {
  "create-outside": 3,
  "held-choice": 3,
  "missing-choice": 3,
  "disk-change-batch": 1,
};

/** How many recovery actions a run draws when a caller names no number. */
export const RECOVERY_ACTIONS_DEFAULT = 12;

/** The stream recovery actions are drawn from, apart from the `workload` stream (K4). */
export const RECOVERY_STREAM_LABEL = "workload:recovery";

/**
 * The folders a run's server reports outside the vault's synced set, while the devices sync them
 * (as SP-247's `.trash/`). No other action uses a path under them.
 */
export const WORKLOAD_OUTSIDE_FOLDERS: readonly VaultPath[] = [".trash"] as VaultPath[];

/** Paths a disk-change batch writes beyond the shared set, so a batch also creates files. */
export const DISK_BATCH_PATHS: readonly VaultPath[] = [
  ...WORKLOAD_PATHS,
  "disk/1.md",
  "disk/2.md",
  "disk/3.md",
  "disk/4.md",
] as VaultPath[];

/** A batch writes from `DISK_BATCH_MIN` to `DISK_BATCH_MAX` plain files. */
export const DISK_BATCH_MIN = 3;
export const DISK_BATCH_MAX = 12;

/** Relative weights of the user actions. Edits dominate, as they do for a real user. */
export const USER_ACTION_WEIGHTS: Readonly<Record<UserActionKind, number>> = {
  create: 10,
  edit: 26,
  rename: 4,
  "folder-move": 1,
  delete: 4,
  offline: 2,
  suspend: 2,
  evict: 1,
  "selective-sync": 1,
};

/** About 60 user actions per device. */
export const USER_ACTIONS_PER_DEVICE = { min: 54, max: 66 } as const;

/** The longest virtual gap between two consecutive actions. */
export const MAX_GAP_MS = 3_000;

/**
 * One action of the workload, with every random part already drawn. Each kind reads only the
 * fields it needs, and `pick` chooses among options only the run's state can list.
 */
export interface WorkloadAction {
  /** Position in the workload, which is ordered by `atMs` and then by this. */
  readonly index: number;
  /** Virtual time, from the start of the chaos phase, at which the action happens. */
  readonly atMs: number;
  readonly kind: WorkloadActionKind;
  /** The device whose user acts, or that the action is aimed at. Null for the server or owner. */
  readonly device: DeviceId | null;
  /** The path the action prefers, from `WORKLOAD_PATHS`. */
  readonly path: VaultPath;
  /** Where a rename or web move prefers to take it. */
  readonly toPath: VaultPath;
  /** The folder a folder move or selective-sync rule prefers. */
  readonly folder: VaultPath;
  readonly toFolder: VaultPath;
  /** An unsigned 32-bit value that chooses among the options the run's state offers. */
  readonly pick: number;
  /** A value from 0 to 999 that chooses the action's variant. */
  readonly variant: number;
  /** How long an action that lasts a while lasts. Its follow-up is at `atMs + durationMs`. */
  readonly durationMs: number;
  /** The line of text a create or edit writes, unique within the workload. */
  readonly line: string;
}

/** One seed's workload. */
export interface Workload {
  readonly seed: number;
  readonly plan: ProfilePlan;
  readonly actions: readonly WorkloadAction[];
  /** How many user actions each device has, follow-ups not counted. */
  readonly userActions: Readonly<Record<DeviceId, number>>;
}

export interface WorkloadOptions {
  /** Defaults to the profile the seed picks. */
  readonly profile?: RandomProfileId;
  /**
   * The run's `workload` stream, when the run has already registered it. It must not have been
   * drawn from. Defaults to a fresh stream with the same label and seed, which draws the same.
   */
  readonly random?: RandomStream;
  /** Also draws recovery actions (T208). Off when absent. */
  readonly recovery?: RecoveryWorkloadOptions;
}

export interface RecoveryWorkloadOptions {
  /** How many recovery actions to draw. Defaults to `RECOVERY_ACTIONS_DEFAULT`. */
  readonly actions?: number;
  /** Relative weights, each defaulting to `RECOVERY_ACTION_WEIGHTS`. A kind with 0 is never drawn. */
  readonly weights?: Partial<Record<RecoveryActionKind, number>>;
  /**
   * The run's `workload:recovery` stream, when the run has registered it. It must not have been
   * drawn from. Defaults to a fresh stream with the same label and seed, which draws the same.
   */
  readonly random?: RandomStream;
}

const WORDS = ["alpha", "bravo", "cedar", "delta", "ember", "fjord", "grove", "harbor"] as const;

const DURATION_MS: Readonly<Partial<Record<WorkloadActionKind, readonly [number, number]>>> = {
  offline: [5_000, 120_000],
  suspend: [1_000, 60_000],
  "selective-sync": [10_000, 90_000],
  "live-connection-drop": [1_000, 30_000],
  "crash-node": [1, 60_000],
  "wipe-device": [1, 30_000],
  "past-retention-device": [10_000, 60_000],
};

function drawWeighted<K extends string>(
  random: RandomStream,
  kinds: readonly K[],
  weights: Readonly<Record<K, number>>,
): K {
  const total = kinds.reduce((sum, kind) => sum + weights[kind], 0);
  if (total < 1) throw new RangeError("at least one action kind must have a weight");
  let point = random.nextBelow(total);
  for (const kind of kinds) {
    if (point < weights[kind]) return kind;
    point -= weights[kind];
  }
  throw new RangeError("unreachable: the weights changed while drawing");
}

/** Whether a chaos action is aimed at one device rather than the server or the owner's vault. */
function aimsAtDevice(kind: ChaosActionKind, variant: number): boolean {
  switch (kind) {
    case "crash-node":
      return variant >= 400;
    case "live-connection-drop":
    case "wipe-device":
    case "past-retention-device":
    case "forged-request":
      return true;
    default:
      return false;
  }
}

function drawPath(random: RandomStream): VaultPath {
  const hot = random.chance(1, 2);
  const index = hot ? random.nextBelow(HOT_PATHS) : random.nextBelow(WORKLOAD_PATHS.length);
  return WORKLOAD_PATHS[index] as VaultPath;
}

interface Drafted extends Omit<WorkloadAction, "index"> {
  readonly order: number;
}

/**
 * The workload of one seed. It draws, in order: each device's user action count and the chaos
 * action count, then for each action its actor, its kind and the same fields every time, so a
 * kind's choices never shift another's. Actions that last a while also get a follow-up at their
 * end. The result is ordered by virtual time, then by the order the actions were drawn.
 */
export function generateWorkload(seed: number, options: WorkloadOptions = {}): Workload {
  const plan = planProfile(seed, options.profile);
  const random = options.random ?? new RandomStreams(seed).register("workload");
  const devices = plan.devices;

  const remaining = new Map<DeviceId | null, number>();
  const userActions: Record<DeviceId, number> = {};
  for (const device of devices) {
    const count = random.nextInRange(USER_ACTIONS_PER_DEVICE.min, USER_ACTIONS_PER_DEVICE.max);
    remaining.set(device, count);
    userActions[device] = count;
  }
  const chaosKinds = CHAOS_ACTION_KINDS.filter((kind) => plan.chaosWeights[kind] > 0);
  const chaosCount =
    chaosKinds.length === 0
      ? 0
      : random.nextInRange(Math.floor(plan.chaosActions * 0.8), Math.ceil(plan.chaosActions * 1.2));
  remaining.set(null, chaosCount);

  const drafted: Drafted[] = [];
  let order = 0;
  let now = 0;
  const push = (action: Omit<Drafted, "order">): void => {
    drafted.push({ ...action, order: order++ });
  };

  let left = [...remaining.values()].reduce((sum, count) => sum + count, 0);
  while (left > 0) {
    // The next actor, in proportion to the actions each has left, so all finish together.
    let point = random.nextBelow(left);
    let actor: DeviceId | null = null;
    for (const [candidate, count] of remaining) {
      if (point < count) {
        actor = candidate;
        break;
      }
      point -= count;
    }
    remaining.set(actor, (remaining.get(actor) ?? 0) - 1);
    left--;

    const kind: UserActionKind | ChaosActionKind =
      actor === null
        ? drawWeighted(random, chaosKinds, plan.chaosWeights)
        : drawWeighted(random, USER_ACTION_KINDS, USER_ACTION_WEIGHTS);
    // Every action draws the same fields, whatever its kind.
    const target = random.pick(devices);
    const path = drawPath(random);
    const toPath = drawPath(random);
    const folder = random.pick(WORKLOAD_FOLDERS);
    const toFolder = random.pick(WORKLOAD_FOLDERS);
    const pick = random.nextUint32();
    const variant = random.nextBelow(1000);
    const span = random.nextBelow(1001);
    const word = random.pick(WORDS);
    now += random.nextInRange(0, MAX_GAP_MS);

    const range = DURATION_MS[kind];
    const durationMs =
      range === undefined ? 0 : range[0] + Math.floor(((range[1] - range[0]) * span) / 1000);
    const device = actor ?? (aimsAtDevice(kind as ChaosActionKind, variant) ? target : null);
    const line = `${device ?? "owner"} ${order} ${word}`;
    const base = { device, path, toPath, folder, toFolder, pick, variant, durationMs, line };
    push({ ...base, atMs: now, kind });

    const followUp = (followKind: FollowUpKind, atMs: number): void => {
      push({ ...base, atMs, kind: followKind });
    };
    switch (kind) {
      case "offline":
        followUp("offline-end", now + durationMs);
        break;
      case "suspend":
        followUp("resume", now + durationMs);
        break;
      case "selective-sync":
        followUp("selective-sync-end", now + durationMs);
        break;
      case "live-connection-drop":
        followUp("connection-return", now + durationMs);
        break;
      case "crash-node":
      case "wipe-device":
        followUp("restart-node", now + durationMs);
        break;
      case "past-retention-device":
        // The device is down while retention passes its cursor, then it comes back.
        push({
          ...base,
          atMs: now + Math.floor(durationMs / 2),
          kind: "retention-advance",
          variant: 0,
        });
        followUp("restart-node", now + durationMs);
        break;
      default:
        break;
    }
  }

  if (options.recovery !== undefined) {
    const end = drafted.reduce((latest, action) => Math.max(latest, action.atMs), 0);
    for (const action of draftRecovery(seed, devices, options.recovery, end)) push(action);
  }

  if (plan.userChoices) {
    const end = drafted.reduce((latest, action) => Math.max(latest, action.atMs), 0);
    for (const action of draftChoices(seed, devices, end)) push(action);
  }

  drafted.sort((a, b) => a.atMs - b.atMs || a.order - b.order);
  const actions = drafted.map(({ order: _order, ...action }, index) => ({ index, ...action }));
  return { seed, plan, actions, userActions };
}

/**
 * The recovery actions of one seed, from their own stream: for each, its kind, its device, the same
 * fields every time, and a virtual time within the other actions' span.
 */
function draftRecovery(
  seed: number,
  devices: readonly DeviceId[],
  options: RecoveryWorkloadOptions,
  endMs: number,
): Omit<Drafted, "order">[] {
  const random = options.random ?? new RandomStreams(seed).register(RECOVERY_STREAM_LABEL);
  const weights = { ...RECOVERY_ACTION_WEIGHTS, ...options.weights };
  const kinds = RECOVERY_ACTION_KINDS.filter((kind) => weights[kind] > 0);
  const count = options.actions ?? RECOVERY_ACTIONS_DEFAULT;
  if (kinds.length === 0 || count < 1) return [];
  const out: Omit<Drafted, "order">[] = [];
  for (let n = 0; n < count; n++) {
    const kind = drawWeighted(random, kinds, weights);
    const target = random.pick(devices);
    const path = drawPath(random);
    const pick = random.nextUint32();
    const variant = random.nextBelow(1000);
    const word = random.pick(WORDS);
    const atMs = random.nextInRange(0, endMs);
    const device = kind === "disk-change-batch" ? null : target;
    out.push({
      atMs,
      kind,
      device,
      path,
      toPath: path,
      folder: WORKLOAD_FOLDERS[0] as VaultPath,
      toFolder: WORKLOAD_FOLDERS[0] as VaultPath,
      pick,
      variant,
      durationMs: 0,
      line: `${device ?? "disk"} recovery ${n} ${word}`,
    });
  }
  return out;
}

/**
 * The choices of one seed, from their own stream: for each, its device, the same fields every time,
 * and a virtual time within the other actions' span, the last ones after it. Each is a moment and the
 * choice made at it.
 */
function draftChoices(
  seed: number,
  devices: readonly DeviceId[],
  endMs: number,
): Omit<Drafted, "order">[] {
  const random = new RandomStreams(seed).register(CHOICE_STREAM_LABEL);
  const out: Omit<Drafted, "order">[] = [];
  for (let n = 0; n < CHOICES_DURING + CHOICES_AFTER; n++) {
    const device = random.pick(devices);
    const path = drawPath(random);
    const folder = random.pick(WORKLOAD_FOLDERS);
    const toFolder = random.pick(WORKLOAD_FOLDERS);
    const moment = random.nextUint32();
    const nth = random.nextBelow(CHOICE_LATEST_EVENT);
    const pick = random.nextUint32();
    const variant = random.nextBelow(1000);
    const durationMs = random.nextInRange(0, CHOICE_WINDOW_MS);
    const within = random.nextInRange(0, endMs);
    const after = random.nextInRange(0, CHOICES_AFTER_MS);
    const atMs = n < CHOICES_DURING ? within : endMs + after;
    const base = { atMs, device, path, toPath: path, folder, toFolder, durationMs };
    const line = `${device} choice ${n}`;
    out.push({ ...base, kind: "choice-moment", pick: moment, variant: nth, line });
    out.push({ ...base, kind: "user-choice", pick, variant, line });
  }
  return out;
}

// Resolution.

/** A live file on the server, as the simulated owner sees it. */
export interface ServerFileView {
  readonly path: VaultPath;
  /** The file's current revision. */
  readonly revision: RevisionId;
  /** The revision before it, or null for a file with one revision. */
  readonly previous: RevisionId | null;
  /** The content of the file's current revision, or null when the server cannot read it. */
  readonly contentHash: ContentHash | null;
}

/**
 * What an action may look at in the run at the instant it happens. A run implements it over its
 * true state, never over what a machine recorded about itself. Lists may come in any order: the
 * resolver sorts what it chooses from.
 */
export interface WorkloadView {
  /** Whether a node (a device or `SERVER_NODE`) is running. */
  isUp(node: string): boolean;
  /** The paths of the files in the device's vault. */
  localFiles(device: DeviceId): readonly VaultPath[];
  /** The bytes at a path of the device's vault, or null. */
  localBytes(device: DeviceId, path: VaultPath): Uint8Array | null;
  /** The live files the server holds. */
  serverFiles(): readonly ServerFileView[];
  /** The server's journal head. */
  head(): Seq;
  /** The delete holds the owner has not decided. */
  openHolds(): readonly string[];
  /** The undo points the owner can still undo to. */
  undoPoints(): readonly string[];
  /** The paths of the disk findings the owner is asked about. */
  diskFindings(): readonly VaultPath[];
  /** The owner decisions the server is waiting for, such as `confirm-restore`. */
  ownerPrompts(): readonly OwnerActionKind[];
  /** The paths of the held items the device reports (FR-134). Absent: the run has none. */
  heldItems?(device: DeviceId): readonly VaultPath[];
  /** The files of the missing items the device reports (FR-119). Absent: the run has none. */
  missingItems?(device: DeviceId): readonly FileId[];
  /**
   * The sequences of the journal entries the server holds, in any order. A rollback goes back to a
   * head the server really had. Absent: every sequence below the head counts as one.
   */
  journalSequences?(): readonly Seq[];
}

function sorted<T extends string>(items: readonly T[]): T[] {
  // Code-unit order, never the locale's (K6).
  return [...items].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function choose<T>(items: readonly T[], pick: number): T | null {
  return items.length === 0 ? null : (items[pick % items.length] as T);
}

/** The preferred path when the list holds it, otherwise one chosen by `pick`. */
function preferred(items: readonly VaultPath[], wanted: VaultPath, pick: number): VaultPath | null {
  return items.includes(wanted) ? wanted : choose(sorted(items), pick);
}

/** The first path of the shared set, from `wanted` onwards, that `taken` does not hold. */
function freePath(
  taken: readonly VaultPath[],
  wanted: VaultPath,
  avoid: VaultPath,
): VaultPath | null {
  const start = WORKLOAD_PATHS.indexOf(wanted);
  for (let offset = 0; offset < WORKLOAD_PATHS.length; offset++) {
    const path = WORKLOAD_PATHS[(start + offset) % WORKLOAD_PATHS.length] as VaultPath;
    if (path !== avoid && !taken.includes(path)) return path;
  }
  return null;
}

function inFolder(folder: VaultPath, path: VaultPath): boolean {
  return path.startsWith(`${folder}/`);
}

const NEWLINE = 10;

function createdContent(action: WorkloadAction, path: VaultPath): Uint8Array {
  return utf8Encode(`# ${path}\n${action.line}\n`);
}

/**
 * An edit's new content, from the device's current bytes. Most edits add a line, which a line merge
 * can join with another device's. Some replace one line, which contends with edits of that line,
 * and a few replace the whole text, which continues nothing the device had.
 */
function editedContent(
  action: WorkloadAction,
  current: Uint8Array,
): { content: Uint8Array; derived: "local" | "none" } {
  if (action.variant < 100) return { content: utf8Encode(`${action.line}\n`), derived: "none" };
  const line = utf8Encode(action.line);
  if (action.variant < 300) {
    const lines: Uint8Array[] = [];
    let start = 0;
    for (let i = 0; i <= current.length; i++) {
      if (i === current.length || current[i] === NEWLINE) {
        lines.push(current.subarray(start, i));
        start = i + 1;
      }
    }
    if (lines.length > 1 && (lines.at(-1) as Uint8Array).length === 0) lines.pop();
    lines[action.pick % lines.length] = line;
    const parts: number[] = [];
    for (const part of lines) parts.push(...part, NEWLINE);
    return { content: Uint8Array.from(parts), derived: "local" };
  }
  const content = new Uint8Array(current.length + line.length + 1);
  content.set(current);
  content.set(line, current.length);
  content[content.length - 1] = NEWLINE;
  return { content, derived: "local" };
}

/** The sequence `lag` below the head, never below 0. */
function below(head: Seq, lag: number): Seq {
  const value = head - BigInt(lag);
  return toSeq(value < 0n ? 0n : value);
}

/**
 * A head the server really had, at or below the wanted one: the wanted sequence when an entry was
 * committed there, else the nearest entry below it, else none. A restart gap skips sequences no
 * entry ever took, and the server had no head there, so no copy of its store exists to go back to.
 * Sequence 0, the empty journal, is a head every vault had.
 */
function pastHead(wanted: Seq, view: WorkloadView): Seq | null {
  const sequences = view.journalSequences?.();
  if (sequences === undefined || wanted === 0n) return wanted;
  let best: Seq | null = null;
  for (const seq of sequences) {
    if (seq === wanted) return wanted;
    if (seq < wanted && (best === null || seq > best)) best = seq;
  }
  return best;
}

/**
 * The local files cloud eviction may take: those whose bytes the server already holds as the
 * current content of its live file at the same path. Eviction offloads a file that is kept
 * elsewhere and leaves a missing item, a file live on the server and absent from the device
 * (FR-119). The vault double destroys the bytes, so evicting content the server does not hold
 * would take the only copy of a user's version, possibly before the device could ever read it.
 * No device can prevent that, and INV-7 rightly never exempts it.
 */
function evictable(device: DeviceId, local: readonly VaultPath[], view: WorkloadView): VaultPath[] {
  const server = new Map(view.serverFiles().map((file) => [file.path, file.contentHash]));
  return local.filter((path) => {
    const held = server.get(path);
    if (held === undefined || held === null) return false;
    const bytes = view.localBytes(device, path);
    return bytes !== null && sha256ContentHash(bytes) === held;
  });
}

function userSteps(action: WorkloadAction, device: DeviceId, view: WorkloadView): ScriptedStep[] {
  const local = view.localFiles(device);
  switch (action.kind) {
    case "create":
    case "edit": {
      const path =
        action.kind === "create" ? action.path : preferred(local, action.path, action.pick);
      const current = path === null ? null : view.localBytes(device, path);
      if (path === null || current === null) {
        const at = path ?? action.path;
        return [
          { kind: "save", device, path: at, content: createdContent(action, at), derived: "none" },
        ];
      }
      const { content, derived } = editedContent(action, current);
      return [{ kind: "save", device, path, content, derived }];
    }
    case "rename": {
      const from = preferred(local, action.path, action.pick);
      if (from === null) return [];
      const to = freePath(local, action.toPath, from);
      return to === null ? [] : [{ kind: "move", device, fromPath: from, toPath: to }];
    }
    case "folder-move": {
      const holding = WORKLOAD_FOLDERS.filter((folder) =>
        local.some((path) => inFolder(folder, path)),
      );
      const from = holding.includes(action.folder) ? action.folder : choose(holding, action.pick);
      if (from === null) return [];
      const empty = WORKLOAD_FOLDERS.filter(
        (folder) => folder !== from && !local.some((path) => inFolder(folder, path)),
      );
      const to = empty.includes(action.toFolder) ? action.toFolder : choose(empty, action.pick);
      return to === null
        ? []
        : [{ kind: "move", device, fromPath: from, toPath: to, folder: true }];
    }
    case "delete": {
      const path = preferred(local, action.path, action.pick);
      return path === null ? [] : [{ kind: "delete", device, path }];
    }
    case "evict": {
      // Eviction sends no vault event, so a device sees it only in its startup scan (SP-038). On a
      // running device nothing would ever reveal it, and the binding would wait unnoticed.
      if (view.isUp(device)) return [];
      const path = preferred(evictable(device, local, view), action.path, action.pick);
      return path === null ? [] : [{ kind: "evict", device, path }];
    }
    case "offline":
      if (!view.isUp(device)) return [];
      return [
        { kind: "app-state", device, state: "background" },
        { kind: "hint-channel", device, state: "down" },
      ];
    case "offline-end":
      if (!view.isUp(device)) return [];
      return [
        { kind: "hint-channel", device, state: "up" },
        { kind: "app-state", device, state: "network-regained" },
        { kind: "app-state", device, state: "returned-to-app" },
      ];
    case "suspend":
      return view.isUp(device) ? [{ kind: "app-state", device, state: "suspended" }] : [];
    case "resume":
      if (!view.isUp(device)) return [];
      return action.variant < 500
        ? [{ kind: "app-state", device, state: "resumed" }]
        : [
            { kind: "app-state", device, state: "resumed" },
            { kind: "app-state", device, state: "returned-to-app" },
          ];
    case "selective-sync":
      return [{ kind: "selective-sync", device, excludedFolders: [action.folder] }];
    case "selective-sync-end":
      return [{ kind: "selective-sync", device, excludedFolders: [] }];
    default:
      return [];
  }
}

function webChange(action: WorkloadAction, view: WorkloadView): ScriptedStep[] {
  const files = [...view.serverFiles()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const live = files.map((file) => file.path);
  const origin = action.variant % 2 === 0 ? "web" : "api";
  const choice = Math.floor(action.variant / 2) % 10;
  const vault = SCRIPTED_VAULT;
  const target = files.find((file) => file.path === action.path) ?? choose(files, action.pick);
  if (target === null || (choice < 2 && !live.includes(action.path))) {
    // A create, at the preferred path or the first free one.
    const path = live.includes(action.path)
      ? freePath(live, action.path, action.path)
      : action.path;
    if (path === null) return [];
    const content = createdContent(action, path);
    return [
      {
        kind: "server-origin-change",
        change: { origin, action: "create", vault, path, base: null },
        content,
      },
    ];
  }
  // A few changes name the revision before the current one, as an owner who read a stale page.
  const stale = action.variant >= 900 && target.previous !== null;
  const base = stale ? target.previous : target.revision;
  if (choice < 6) {
    const content = utf8Encode(`${action.line}\n`);
    return [
      {
        kind: "server-origin-change",
        change: { origin, action: "edit", vault, path: target.path, base },
        content,
      },
    ];
  }
  if (choice < 8) {
    const toPath = freePath(live, action.toPath, target.path);
    if (toPath === null) return [];
    return [
      {
        kind: "server-origin-change",
        change: { origin, action: "move", vault, path: target.path, base, toPath },
        toPath,
      },
    ];
  }
  return [
    {
      kind: "server-origin-change",
      change: { origin, action: "delete", vault, path: target.path, base },
    },
  ];
}

function chaosSteps(action: WorkloadAction, view: WorkloadView): ScriptedStep[] {
  const { device } = action;
  switch (action.kind) {
    case "web-change":
      return webChange(action, view);
    case "disk-watcher-edit": {
      // Something other than the server writes its plain file, and the watcher reports it.
      const path = action.path;
      return [
        {
          kind: "seed",
          target: { double: "server-store" },
          method: "userWrite",
          args: [SCRIPTED_VAULT, path, utf8Encode(`${action.line}\n`)],
        },
        {
          kind: "server-origin-change",
          change: { origin: "disk-watcher", vault: SCRIPTED_VAULT, path },
        },
      ];
    }
    case "owner-hold-decision": {
      const hold = choose(sorted(view.openHolds()), action.pick);
      if (hold === null) return [];
      const decision: OwnerActionKind =
        action.variant < 400
          ? "accept-hold"
          : action.variant < 800
            ? "restore-hold"
            : "decide-later";
      return [{ kind: "owner-action", action: decision, target: hold }];
    }
    case "owner-restore-file": {
      const files = view.serverFiles();
      const restorable = files.flatMap((file) => (file.previous === null ? [] : [file.previous]));
      const revision = choose(sorted(restorable), action.pick);
      // The owner chooses from the file's timeline, so the revision it shows as current is the
      // base the restore names (FR-038).
      const base = files.find((file) => file.previous === revision)?.revision ?? null;
      return revision === null
        ? []
        : [{ kind: "owner-action", action: "restore-file", target: revision, base }];
    }
    case "owner-restore-vault": {
      const head = view.head();
      if (head === 0n) return [];
      const target = below(head, 1 + (action.pick % 16));
      // The owner chooses from the history up to the head it shows, which the restore names
      // (FR-126, decision V).
      return [{ kind: "owner-action", action: "restore-vault", target: target.toString(), head }];
    }
    case "owner-undo-vault-restore":
    case "owner-delete-undo-point": {
      const point = choose(sorted(view.undoPoints()), action.pick);
      if (point === null) return [];
      const kind: OwnerActionKind =
        action.kind === "owner-undo-vault-restore" ? "undo-vault-restore" : "delete-undo-point";
      return [{ kind: "owner-action", action: kind, target: point }];
    }
    case "owner-confirm": {
      const prompt = choose(sorted(view.ownerPrompts()), action.pick);
      return prompt === null ? [] : [{ kind: "owner-action", action: prompt, target: null }];
    }
    case "owner-use-disk-version": {
      const findings = sorted(view.diskFindings());
      if (findings.length === 0) return [];
      if (action.variant < 300)
        return [{ kind: "owner-action", action: "use-disk-version-all", target: null }];
      return [
        { kind: "owner-action", action: "use-disk-version", target: choose(findings, action.pick) },
      ];
    }
    case "retention-advance": {
      // Variant 0 is a past-retention device's: the floor reaches the head, past its cursor.
      const floor = below(view.head(), action.variant === 0 ? 0 : action.pick % 64);
      return [
        {
          kind: "seed",
          target: { double: "retention" },
          method: "proposeFloor",
          args: [SCRIPTED_VAULT, floor],
        },
        {
          kind: "seed",
          target: { double: "retention" },
          method: "runMaintenance",
          args: [SCRIPTED_VAULT],
        },
      ];
    }
    case "live-connection-drop":
      return device === null ? [] : [{ kind: "hint-channel", device, state: "down" }];
    case "connection-return":
      return device === null ? [] : [{ kind: "hint-channel", device, state: "up" }];
    case "crash-node":
    case "past-retention-device": {
      const node = device ?? SERVER_NODE;
      if (!view.isUp(node)) return [];
      return [{ kind: "crash", node, outbound: action.variant % 2 === 0 ? "drop" : "deliver" }];
    }
    case "wipe-device":
      return device === null ? [] : [{ kind: "wipe-device", device }];
    case "restart-node": {
      const node = device ?? SERVER_NODE;
      return view.isUp(node) ? [] : [{ kind: "restart", node }];
    }
    case "forged-request": {
      if (device === null) return [];
      // A replayed nonce counter, or one that is not a number at all.
      const value = action.variant < 500 ? "0" : "forged";
      return [
        {
          kind: "network-fault",
          selector: { from: device, kind: "pull" },
          fault: { kind: "rewrite", set: [{ path: ["nonce", "counter"], value }] },
        },
      ];
    }
    case "rollback-server": {
      const head = view.head();
      if (head === 0n) return [];
      const toSeq = pastHead(below(head, 1 + (action.pick % 32)), view);
      return toSeq === null ? [] : [{ kind: "rollback-server", toSeq }];
    }
    default:
      return [];
  }
}

/** Where a create outside the synced set goes: the preferred path's name, under the folder. */
function outsidePath(action: WorkloadAction): VaultPath {
  const folder = WORKLOAD_OUTSIDE_FOLDERS[action.pick % WORKLOAD_OUTSIDE_FOLDERS.length];
  const name = action.path.slice(action.path.lastIndexOf("/") + 1);
  return `${folder}/${name}` as VaultPath;
}

function recoverySteps(action: WorkloadAction, view: WorkloadView): ScriptedStep[] {
  const { device } = action;
  switch (action.kind) {
    case "create-outside": {
      if (device === null) return [];
      const path = outsidePath(action);
      const current = view.localBytes(device, path);
      if (current === null) {
        return [
          { kind: "save", device, path, content: createdContent(action, path), derived: "none" },
        ];
      }
      const { content, derived } = editedContent(action, current);
      return [{ kind: "save", device, path, content, derived }];
    }
    case "held-choice": {
      if (device === null || !view.isUp(device)) return [];
      const path = choose(sorted(view.heldItems?.(device) ?? []), action.pick);
      if (path === null) return [];
      if (action.variant < 200) {
        return [
          {
            kind: "user-choice",
            device,
            choice: { item: "all-held", choice: "remove-local-copy" },
          },
        ];
      }
      const choice = action.variant < 800 ? "remove-local-copy" : "keep";
      return [{ kind: "user-choice", device, choice: { item: "held", path, choice } }];
    }
    case "missing-choice": {
      if (device === null || !view.isUp(device)) return [];
      const file = choose(sorted(view.missingItems?.(device) ?? []), action.pick);
      if (file === null) return [];
      const choice = action.variant < 800 ? "download-again" : "keep";
      return [{ kind: "user-choice", device, choice: { item: "missing", file, choice } }];
    }
    case "disk-change-batch": {
      if (!view.isUp(SERVER_NODE)) return [];
      const size = DISK_BATCH_MIN + (action.variant % (DISK_BATCH_MAX - DISK_BATCH_MIN + 1));
      const start = action.pick % DISK_BATCH_PATHS.length;
      const writes: ScriptedStep[] = [];
      for (let n = 0; n < size; n++) {
        const path = DISK_BATCH_PATHS[(start + n) % DISK_BATCH_PATHS.length] as VaultPath;
        writes.push({
          kind: "seed",
          target: { double: "server-store" },
          method: "userWrite",
          args: [SCRIPTED_VAULT, path, utf8Encode(`${action.line} ${n}\n`)],
        });
      }
      return [
        {
          kind: "crash",
          node: SERVER_NODE,
          outbound: action.variant % 2 === 0 ? "drop" : "deliver",
        },
        ...writes,
        { kind: "restart", node: SERVER_NODE },
      ];
    }
    default:
      return [];
  }
}

/** The work a moment waits for. */
function momentWork(pick: number): DeviceWork {
  return DEVICE_WORK[pick % DEVICE_WORK.length] as DeviceWork;
}

function choiceSteps(action: WorkloadAction, view: WorkloadView): ScriptedStep[] {
  const { device, pick, variant } = action;
  if (device === null || !view.isUp(device)) return [];
  if (action.kind === "choice-moment") {
    const work = momentWork(pick);
    return [{ kind: "advance-until-busy", device, work, nth: variant + 1, ms: action.durationMs }];
  }
  const syncNow: ScriptedStep = { kind: "app-state", device, state: "returned-to-app" };
  if (variant < 420) {
    const file = choose(sorted(view.missingItems?.(device) ?? []), pick);
    if (file === null) return [syncNow];
    const choice = variant < 350 ? "download-again" : "keep";
    return [{ kind: "user-choice", device, choice: { item: "missing", file, choice } }];
  }
  if (variant < 720) {
    const path = choose(sorted(view.heldItems?.(device) ?? []), pick);
    if (path === null) return [syncNow];
    const choice = variant % 5 === 0 ? "keep" : "remove-local-copy";
    return variant < 620
      ? [{ kind: "user-choice", device, choice: { item: "held", path, choice } }]
      : [{ kind: "user-choice", device, choice: { item: "all-held", choice } }];
  }
  if (variant < 850) return [syncNow];
  const rules = [[], [action.folder], [...new Set([action.folder, action.toFolder])]];
  const excludedFolders = rules[pick % rules.length] as VaultPath[];
  return [{ kind: "selective-sync", device, excludedFolders }];
}

/** Whether an action is one of the `user-choices` profile's. */
export function isChoiceAction(kind: WorkloadActionKind): kind is ChoiceActionKind {
  return (CHOICE_ACTION_KINDS as readonly string[]).includes(kind);
}

/** Whether an action is a recovery action (T208). */
export function isRecoveryAction(kind: WorkloadActionKind): kind is RecoveryActionKind {
  return (RECOVERY_ACTION_KINDS as readonly string[]).includes(kind);
}

const USER_SIDE = new Set<WorkloadActionKind>([
  ...USER_ACTION_KINDS,
  "offline-end",
  "resume",
  "selective-sync-end",
]);

/**
 * The schedule steps one action becomes at this instant of the run. An action the run's state makes
 * impossible, such as deleting from an empty vault or deciding a hold that does not exist, becomes
 * no steps. It draws nothing and reads only the view, so the same action and view give the same
 * steps.
 */
export function resolveAction(action: WorkloadAction, view: WorkloadView): readonly ScriptedStep[] {
  if (isRecoveryAction(action.kind)) return recoverySteps(action, view);
  if (isChoiceAction(action.kind)) return choiceSteps(action, view);
  if (USER_SIDE.has(action.kind)) {
    return action.device === null ? [] : userSteps(action, action.device, view);
  }
  return chaosSteps(action, view);
}

/** Whether an action is one of a device user's own, counted towards its user actions. */
export function isUserAction(kind: WorkloadActionKind): kind is UserActionKind {
  return (USER_ACTION_KINDS as readonly string[]).includes(kind);
}
