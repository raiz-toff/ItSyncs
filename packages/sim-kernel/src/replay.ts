/**
 * Replay and regression (contract `simulation-kernel.md` section 7, FR-112, SP-209, SP-210).
 *
 * A failing run is summed up by its `FailureFingerprint`: the seed and profile, the first invariant
 * it violated, the step it was seen at and the trace digest. `replay` runs it again and says
 * whether it failed the same invariant at the same step with the same trace.
 *
 * A failing run also leaves its decision log, a `ScriptedSchedule`. Its steps already name what they
 * mean to the protocol (a save of a path, the second push from A, a crash at S4), never an effect's
 * position, so they survive a change in the number of effects. `labelDecision` writes each one as a
 * sentence, and a regression schedule file keeps those sentences beside the steps so a reviewer
 * reads what the schedule does, and a schedule whose meaning changed fails until it is re-recorded.
 *
 * The regression suite is `regressions/seeds.json` and `regressions/schedules/*.json`. Both run in
 * addition to the seed budget (section 8). The kernel imports no Node module outside its command
 * line (B9), so the caller reads the files and `parseRegressions` takes their text.
 */

import { utf8Encode } from "@obsidockd/protocol";
import { CRASH_POINTS } from "./crash-points.js";
import type { FaultCatalogue } from "./profiles.js";
import { profileForSeed } from "./profiles.js";
import {
  type PlantedFaultId,
  type ProfileId,
  type RunConfig,
  type RunResult,
  runScripted,
  type ScriptedCondition,
  type ScriptedSchedule,
  type ScriptedStep,
  type SeedTarget,
  type ViolationKind,
} from "./run.js";

/**
 * Increases only when a change to the kernel alters schedules, so an old fingerprint or regression
 * schedule no longer means what it meant (section 7).
 */
export const KERNEL_VERSION = 1;

/** Thrown when a replay or a regression file cannot be honoured, which is a caller's mistake. */
export class ReplayError extends Error {
  override readonly name = "ReplayError";
}

// Fingerprints.

export interface FailureFingerprint {
  readonly seed: number;
  readonly profile: ProfileId;
  readonly planted?: PlantedFaultId;
  readonly invariant: ViolationKind;
  readonly step: number;
  readonly traceDigest: string;
  readonly kernelVersion: number;
}

/**
 * The fingerprint of a failed run: its first violation, by step and then by the order the run found
 * them. A run that failed only because a scripted step never happened names no invariant, and has
 * none.
 */
export function fingerprintOf(
  result: RunResult,
  options: { readonly planted?: PlantedFaultId } = {},
): FailureFingerprint | null {
  let first: RunResult["violations"][number] | undefined;
  for (const violation of result.violations) {
    if (first === undefined || violation.step < first.step) first = violation;
  }
  if (first === undefined) return null;
  return {
    seed: result.seed,
    profile: result.profile,
    ...(options.planted === undefined ? {} : { planted: options.planted }),
    invariant: first.invariant,
    step: first.step,
    traceDigest: result.traceDigest,
    kernelVersion: KERNEL_VERSION,
  };
}

/** Runs one seed of a random profile. T186's `runSeed` has this shape. */
export type SeedRunner = (config: RunConfig) => RunResult;

export interface ReplayOptions {
  /**
   * The failed run's decision log. A scripted fingerprint replays only from it, and a seed's
   * fingerprint replays from it when no `runSeed` is given.
   */
  readonly decisionLog?: ScriptedSchedule;
  /** Reruns a random seed from its configuration. */
  readonly runSeed?: SeedRunner;
  /** Builds the decision log's fault types. Defaults to every fault type the kernel has. */
  readonly faultCatalogue?: FaultCatalogue;
}

export interface ReplayResult {
  /** The fingerprint the replay was asked to reach. */
  readonly fingerprint: FailureFingerprint;
  readonly result: RunResult;
  /** The replay's own fingerprint, or null when it violated nothing. */
  readonly observed: FailureFingerprint | null;
  /** True when the replay failed the same invariant at the same step with the same trace. */
  readonly reproduced: boolean;
  /** How the replay differed, one sentence each. Empty exactly when reproduced. */
  readonly mismatches: readonly string[];
}

/**
 * Runs a failure again and compares it with its fingerprint (SP-210). A random seed is rerun from
 * its seed and profile through `runSeed`. A scripted run, or a seed with no runner given, replays
 * from its decision log. A fingerprint from another kernel version is refused, because its
 * schedules no longer mean the same.
 */
export function replay(fingerprint: FailureFingerprint, options: ReplayOptions = {}): ReplayResult {
  if (fingerprint.kernelVersion !== KERNEL_VERSION) {
    throw new ReplayError(
      `the fingerprint was recorded by kernel version ${fingerprint.kernelVersion}, and this kernel is version ${KERNEL_VERSION}`,
    );
  }
  const result = rerun(fingerprint, options);
  const observed = fingerprintOf(
    result,
    fingerprint.planted === undefined ? {} : { planted: fingerprint.planted },
  );
  const mismatches: string[] = [];
  if (result.seed !== fingerprint.seed) {
    mismatches.push(`ran seed ${result.seed}, not seed ${fingerprint.seed}`);
  }
  if (result.profile !== fingerprint.profile) {
    mismatches.push(`ran profile ${result.profile}, not ${fingerprint.profile}`);
  }
  if (observed === null) {
    mismatches.push(`violated nothing, where ${fingerprint.invariant} was expected`);
  } else {
    if (observed.invariant !== fingerprint.invariant) {
      mismatches.push(`first violated ${observed.invariant}, not ${fingerprint.invariant}`);
    }
    if (observed.step !== fingerprint.step) {
      mismatches.push(`first violation at step ${observed.step}, not step ${fingerprint.step}`);
    }
  }
  if (result.traceDigest !== fingerprint.traceDigest) {
    mismatches.push(`trace digest ${result.traceDigest}, not ${fingerprint.traceDigest}`);
  }
  return { fingerprint, result, observed, reproduced: mismatches.length === 0, mismatches };
}

function rerun(fingerprint: FailureFingerprint, options: ReplayOptions): RunResult {
  if (fingerprint.profile !== "scripted" && options.runSeed !== undefined) {
    return options.runSeed({
      seed: fingerprint.seed,
      profile: fingerprint.profile,
      ...(fingerprint.planted === undefined ? {} : { planted: fingerprint.planted }),
    });
  }
  if (options.decisionLog !== undefined) {
    return runScripted(
      options.decisionLog,
      options.faultCatalogue === undefined ? {} : { faultCatalogue: options.faultCatalogue },
    );
  }
  throw new ReplayError(
    fingerprint.profile === "scripted"
      ? "a scripted run replays only from its decision log"
      : `seed ${fingerprint.seed} needs a seed runner or its decision log to replay`,
  );
}

// Decisions labelled by protocol meaning.

function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** A batch's steps, counted by what each one does, in the order each first appears. */
function seedBatchLabel(steps: readonly ScriptedStep[]): string {
  const counts = new Map<string, number>();
  for (const step of steps) {
    const label = labelDecision(step);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts]
    .map(([label, count]) => (count === 1 ? label : `${count} x ${label}`))
    .join("; ");
}

function targetLabel(target: SeedTarget): string {
  switch (target.double) {
    case "server-store":
      return "the server store";
    case "retention":
      return "the retention double";
    case "auth":
      return "the auth double";
    case "guard":
      return "the delete guard";
    case "device-store":
      return `the store of ${target.device}`;
    case "device-vault":
      return `the vault of ${target.device}`;
    case "restore-evidence":
      return "the restore evidence";
  }
}

function conditionLabel(condition: ScriptedCondition): string {
  switch (condition.kind) {
    case "node-down":
      return `${condition.node} is down`;
    case "node-up":
      return `${condition.node} is up`;
    case "crash-point":
      return `crash point ${condition.point} is reached`;
    case "journal-head":
      return `the journal head reaches ${condition.seq}`;
    case "wire": {
      const nth = ordinal(condition.nth ?? 1);
      switch (condition.event) {
        case "request-sent":
          return `${condition.device} has sent its ${nth} ${condition.message}`;
        case "response-sent":
          return `the server has sent ${condition.device} its ${nth} ${condition.message}`;
        case "response-arrived":
          return `the ${nth} ${condition.message} has reached ${condition.device}`;
      }
    }
  }
}

function crashPointLabel(point: string): string {
  const known = CRASH_POINTS.find((entry) => entry.id === point);
  return known === undefined ? point : `${point} (${known.boundary})`;
}

function networkFaultLabel(step: Extract<ScriptedStep, { kind: "network-fault" }>): string {
  const selector = step.selector;
  const message = `the ${ordinal(selector.nth ?? 1)} ${selector.kind ?? "message"}${selector.from === undefined ? "" : ` from ${selector.from}`}${selector.to === undefined ? "" : ` to ${selector.to}`}${selector.channel === undefined ? "" : ` on the ${selector.channel} channel`}`;
  const fault = step.fault;
  switch (fault.kind) {
    case "drop":
      return `drop ${message}`;
    case "delay":
      return `delay ${message} by ${fault.byMs} ms`;
    case "duplicate":
      return `duplicate ${message}${fault.copies === undefined ? "" : ` ${fault.copies} times`}`;
    case "reorder":
      return `let the next message overtake ${message}`;
    case "rewrite":
      return `rewrite ${fault.set.map((field) => field.path.join(".")).join(", ")} in ${message}`;
  }
}

/** One scripted step as a sentence saying what it means to the protocol. */
export function labelDecision(step: ScriptedStep): string {
  switch (step.kind) {
    case "seed":
      return `seed ${targetLabel(step.target)} through ${step.method}`;
    case "seed-server-commit":
      return `seed a server commit for vault ${step.transaction.vault}`;
    case "seed-device-commit":
      return `seed a commit to the store of ${step.device}`;
    case "seed-server-creates":
      return `seed ${step.creates.length} created files on the server at once`;
    case "seed-batch":
      return `seed ${step.steps.length} steps at once: ${seedBatchLabel(step.steps)}`;
    case "save":
      return `${step.device} saves ${step.path} (${step.content.length} bytes${step.derived === "local" ? ", continuing its local content" : ""})`;
    case "delete":
      return `${step.device} deletes ${step.path}`;
    case "move":
      return `${step.device} moves ${step.folder === true ? "the folder " : ""}${step.fromPath} to ${step.toPath}`;
    case "scripted-folder-move":
      return `${step.device} moves ${step.members.length} files as one folder move: ${step.members.map((member) => `${member.fromPath} to ${member.toPath}`).join(", ")}`;
    case "evict":
      return `${step.path} disappears from ${step.device} with no vault event`;
    case "owner-action":
      return `the owner chooses ${step.action}${step.target === undefined || step.target === null ? "" : ` for ${step.target}`}`;
    case "server-origin-change": {
      const change = step.change;
      if (change.origin === "disk-watcher") {
        return `the disk watcher reports a change at ${change.path}`;
      }
      const to = change.toPath ?? step.toPath;
      return `a ${change.origin} ${change.action} of ${change.path}${to === undefined ? "" : ` to ${to}`}`;
    }
    case "start-device":
      return `${step.device} starts for the first time`;
    case "wipe-device":
      return `${step.device} crashes and loses its store`;
    case "lose-device-store-part":
      return `${step.device} crashes and loses only its ${step.store} store`;
    case "clone-device":
      return `${step.source} is cloned onto ${step.target}`;
    case "save-device-store":
      return `a copy of the store of ${step.device} is kept as "${step.label}"`;
    case "restore-device-store":
      return `${step.device} comes back from the store copy "${step.label}"`;
    case "pair-again":
      return `${step.device} is paired again as a new device`;
    case "copy-paths-occupied":
      return step.occupied
        ? "every conflict-copy path the server's interface proposes is occupied"
        : "the server's conflict-copy path interface proposes free paths again";
    case "rollback-server":
      return `the server comes back from an older store at journal head ${step.toSeq}`;
    case "restore-server":
      return `the server is restored to journal head ${step.toSeq}, its restore evidence ${
        step.evidence ? "kept" : "restored with it"
      }`;
    case "server-state":
      return `while the server is down, its state changes: ${step.change.kind}${
        step.change.kind === "restore-older-journal"
          ? ` to journal head ${step.change.toSeq}, restore evidence ${step.change.evidence ? "kept" : "restored with it"}`
          : ""
      }`;
    case "app-state":
      return `the app on ${step.device} goes ${step.state}`;
    case "user-choice":
      return `the user on ${step.device} chooses ${step.choice.choice} for ${
        step.choice.item === "held"
          ? `the held item at ${step.choice.path}`
          : step.choice.item === "missing"
            ? `the missing item of file ${step.choice.file}`
            : step.choice.item === "excluded-folder"
              ? `the excluded folder ${step.choice.folder}`
              : "every held item"
      }`;
    case "arm-crash": {
      const at =
        step.at === undefined
          ? ""
          : ` on ${step.at.phase} of ${step.at.kind}${step.at.occurrence === undefined ? "" : ` (${ordinal(step.at.occurrence)})`}`;
      const outbound = step.outbound === undefined ? "" : `, sent messages ${step.outbound}`;
      return `crash ${step.node} at ${crashPointLabel(step.point)}${at}${outbound}`;
    }
    case "crash":
      return `${step.node} crashes now${step.outbound === undefined ? "" : `, sent messages ${step.outbound}`}`;
    case "restart":
      return `restart ${step.node}`;
    case "network-fault":
      return networkFaultLabel(step);
    case "hint-channel":
      return `the hint channel of ${step.device} goes ${step.state}`;
    case "selective-sync":
      return `${step.device} excludes ${step.excludedFolders.length === 0 ? "no folders" : step.excludedFolders.join(", ")}`;
    case "device-file-limit":
      return `${step.device} holds files up to ${step.maxFileSize === null ? "any size" : `${step.maxFileSize} bytes`}`;
    case "device-unrepresentable":
      return `${step.device} cannot represent ${step.paths.length === 0 ? "no paths" : step.paths.join(", ")}`;
    case "device-protocol-versions":
      return `${step.device} supports protocol versions ${step.versions.join(", ")}`;
    case "settle":
      return "run until nothing more can happen";
    case "settle-until":
      return `run until ${conditionLabel(step.condition)}`;
    case "advance":
      return `let ${step.ms} ms pass`;
    case "advance-until-busy":
      return `let ${step.ms} ms pass, or less once ${step.device} is at work (${step.work}) for event ${step.nth}`;
  }
}

/** Every step of a decision log as a sentence, in order. */
export function labelDecisions(schedule: ScriptedSchedule): readonly string[] {
  return schedule.steps.map(labelDecision);
}

// Writing schedules as JSON. Bytes, big integers and nothing else beyond JSON are tagged.

const TAGS = ["$utf8", "$bytes", "$bigint"] as const;
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

function hexOf(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0");
  return text;
}

function bytesOfHex(text: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})*$/.test(text)) throw new ReplayError(`"${text}" is not lower-case hex`);
  const bytes = new Uint8Array(text.length / 2);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function encodeValue(value: unknown, where: string): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new ReplayError(`${where} is ${value}, which JSON cannot hold`);
    return value;
  }
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (value instanceof Uint8Array) {
    try {
      const text = strictUtf8.decode(value);
      if (sameBytes(utf8Encode(text), value)) return { $utf8: text };
    } catch {
      // Not UTF-8: written as hex.
    }
    return { $bytes: hexOf(value) };
  }
  if (Array.isArray(value)) {
    return value.map((item, i) => {
      if (item === undefined) throw new ReplayError(`${where}[${i}] is undefined`);
      return encodeValue(item, `${where}[${i}]`);
    });
  }
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if ((TAGS as readonly string[]).includes(key)) {
        throw new ReplayError(`${where} has a field named ${key}, which the encoding reserves`);
      }
      if (item === undefined) continue;
      out[key] = encodeValue(item, `${where}.${key}`);
    }
    return out;
  }
  throw new ReplayError(`${where} is not plain data, so the schedule cannot be written`);
}

function decodeValue(value: unknown, where: string): unknown {
  if (Array.isArray(value)) return value.map((item, i) => decodeValue(item, `${where}[${i}]`));
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value);
  const tagged = entries.length === 1 ? entries[0] : undefined;
  if (tagged !== undefined && (TAGS as readonly string[]).includes(tagged[0])) {
    const [tag, text] = tagged;
    if (typeof text !== "string") throw new ReplayError(`${where}.${tag} is not a string`);
    if (tag === "$utf8") return utf8Encode(text);
    if (tag === "$bytes") return bytesOfHex(text);
    if (!/^-?(?:0|[1-9][0-9]*)$/.test(text))
      throw new ReplayError(`${where} "${text}" is no integer`);
    return BigInt(text);
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of entries) out[key] = decodeValue(item, `${where}.${key}`);
  return out;
}

/** A schedule as plain JSON data. Throws when it holds anything that is not plain data. */
export function encodeSchedule(schedule: ScriptedSchedule): unknown {
  return encodeValue(schedule, "schedule");
}

/** The schedule `encodeSchedule` wrote. */
export function decodeSchedule(data: unknown): ScriptedSchedule {
  const schedule = decodeValue(data, "schedule");
  if (
    schedule === null ||
    typeof schedule !== "object" ||
    !Array.isArray((schedule as { steps?: unknown }).steps)
  ) {
    throw new ReplayError("a schedule needs a list of steps");
  }
  return schedule as ScriptedSchedule;
}

// The regression suite.

/** The folder holding `seeds.json` and `schedules/`, relative to the sim-kernel package. */
export const REGRESSIONS_FOLDER = "regressions";

/** A failing seed, kept so it runs in every later `sim run`. */
export interface RegressionSeed {
  readonly seed: number;
  readonly profile: ProfileId;
  readonly planted?: PlantedFaultId;
  /** The invariant it violated when it was recorded. */
  readonly invariant: ViolationKind;
  readonly kernelVersion: number;
  readonly note?: string;
}

/** A failing run's decision log, kept as a regression schedule with the invariant it broke. */
export interface RegressionSchedule {
  /** The file's name without `.json`. */
  readonly name: string;
  /** The invariant the run must not violate again. */
  readonly invariant: ViolationKind;
  readonly kernelVersion: number;
  /** What each step means, as recorded. A step whose meaning changed fails the schedule. */
  readonly labels: readonly string[];
  readonly schedule: ScriptedSchedule;
}

export interface RegressionSuite {
  readonly seeds: readonly RegressionSeed[];
  readonly schedules: readonly RegressionSchedule[];
}

/** The seeds.json entry for a fingerprint. */
export function regressionSeedOf(fingerprint: FailureFingerprint, note?: string): RegressionSeed {
  return {
    seed: fingerprint.seed,
    profile: fingerprint.profile,
    ...(fingerprint.planted === undefined ? {} : { planted: fingerprint.planted }),
    invariant: fingerprint.invariant,
    kernelVersion: fingerprint.kernelVersion,
    ...(note === undefined ? {} : { note }),
  };
}

/** The text of a regression schedule file for a decision log, as the fix adds it. */
export function regressionScheduleText(
  invariant: ViolationKind,
  schedule: ScriptedSchedule,
): string {
  const file = {
    invariant,
    kernelVersion: KERNEL_VERSION,
    labels: labelDecisions(schedule),
    schedule: encodeSchedule(schedule),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function needs<T>(ok: boolean, value: unknown, what: string): T {
  if (!ok) throw new ReplayError(what);
  return value as T;
}

/** Reads `seeds.json`: a list of `RegressionSeed`. */
export function parseRegressionSeeds(text: string): readonly RegressionSeed[] {
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data)) throw new ReplayError("seeds.json must hold a list");
  return data.map((entry, i) => {
    const where = `seeds.json entry ${i}`;
    if (!isRecord(entry)) throw new ReplayError(`${where} is not an object`);
    const seed = needs<number>(
      Number.isInteger(entry.seed) &&
        (entry.seed as number) >= 0 &&
        (entry.seed as number) <= 0xffffffff,
      entry.seed,
      `${where} needs an unsigned 32-bit seed`,
    );
    const profile = needs<ProfileId>(
      typeof entry.profile === "string",
      entry.profile,
      `${where} needs a profile`,
    );
    const invariant = needs<ViolationKind>(
      typeof entry.invariant === "string",
      entry.invariant,
      `${where} needs the invariant it violated`,
    );
    const kernelVersion = needs<number>(
      Number.isInteger(entry.kernelVersion),
      entry.kernelVersion,
      `${where} needs a kernel version`,
    );
    return {
      seed,
      profile,
      ...(typeof entry.planted === "string" ? { planted: entry.planted as PlantedFaultId } : {}),
      invariant,
      kernelVersion,
      ...(typeof entry.note === "string" ? { note: entry.note } : {}),
    };
  });
}

/** Reads one regression schedule file. */
export function parseRegressionSchedule(name: string, text: string): RegressionSchedule {
  const data: unknown = JSON.parse(text);
  const where = `regression schedule ${name}`;
  if (!isRecord(data)) throw new ReplayError(`${where} is not an object`);
  const invariant = needs<ViolationKind>(
    typeof data.invariant === "string",
    data.invariant,
    `${where} needs the invariant it must not violate`,
  );
  const kernelVersion = needs<number>(
    Number.isInteger(data.kernelVersion),
    data.kernelVersion,
    `${where} needs a kernel version`,
  );
  const labels = needs<readonly string[]>(
    Array.isArray(data.labels) && data.labels.every((label) => typeof label === "string"),
    data.labels,
    `${where} needs the labels of its steps`,
  );
  return { name, invariant, kernelVersion, labels, schedule: decodeSchedule(data.schedule) };
}

/** The text of the regression folder's files, as the caller read them. */
export interface RegressionFiles {
  /** The text of `seeds.json`. */
  readonly seeds: string;
  /** Every file in `schedules/`, by file name. Only names ending in `.json` are schedules. */
  readonly schedules: readonly { readonly file: string; readonly text: string }[];
}

/** The suite in the regression folder's files, with schedules in file-name order. */
export function parseRegressions(files: RegressionFiles): RegressionSuite {
  const seeds = parseRegressionSeeds(files.seeds);
  const schedules = files.schedules
    .filter((entry) => entry.file.endsWith(".json"))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .map((entry) => parseRegressionSchedule(entry.file.slice(0, -".json".length), entry.text));
  return { seeds, schedules };
}

/** One seed `sim run` runs, and why. */
export interface PlannedSeed {
  readonly seed: number;
  readonly profile: ProfileId;
  readonly planted?: PlantedFaultId;
  readonly source: "budget" | "regression";
}

/**
 * The seeds of a full run: seeds 0 to `budget` - 1, each with its profile, then every regression
 * seed. Regression seeds never count towards the budget (sections 7 and 8).
 */
export function plannedSeeds(budget: number, suite: RegressionSuite): readonly PlannedSeed[] {
  if (!Number.isInteger(budget) || budget < 0) throw new RangeError(`budget ${budget} is no count`);
  const planned: PlannedSeed[] = [];
  for (let seed = 0; seed < budget; seed++) {
    planned.push({ seed, profile: profileForSeed(seed), source: "budget" });
  }
  for (const entry of suite.seeds) {
    planned.push({
      seed: entry.seed,
      profile: entry.profile,
      ...(entry.planted === undefined ? {} : { planted: entry.planted }),
      source: "regression",
    });
  }
  return planned;
}

export interface RegressionOutcome {
  readonly kind: "seed" | "schedule";
  /** `seed <n> (<profile>)`, or the schedule's file name. */
  readonly name: string;
  readonly status: "passed" | "failed";
  /** Why it failed, one sentence each. Empty when it passed. */
  readonly reasons: readonly string[];
  /** The run, when it ran. */
  readonly result?: RunResult;
}

export interface RegressionReport {
  readonly passed: boolean;
  readonly outcomes: readonly RegressionOutcome[];
}

export interface RegressionRunOptions {
  /** Runs a regression seed. Needed only when the suite has seeds. */
  readonly runSeed?: SeedRunner;
  readonly faultCatalogue?: FaultCatalogue;
}

function failureReasons(result: RunResult, recorded: ViolationKind): string[] {
  const reasons = result.violations.map(
    (violation) =>
      `${violation.invariant === recorded ? "violated its recorded invariant " : "violated "}${violation.invariant} at step ${violation.step}: ${violation.message}`,
  );
  for (const unfired of result.unfiredScript)
    reasons.push(`no longer reaches its script: ${unfired}`);
  return reasons;
}

function runRegressionSchedule(
  entry: RegressionSchedule,
  options: RegressionRunOptions,
): RegressionOutcome {
  const base = { kind: "schedule" as const, name: entry.name };
  if (entry.kernelVersion !== KERNEL_VERSION) {
    return {
      ...base,
      status: "failed",
      reasons: [
        `recorded by kernel version ${entry.kernelVersion}, and this kernel is version ${KERNEL_VERSION}; re-record it by review`,
      ],
    };
  }
  const labels = labelDecisions(entry.schedule);
  const changed = labels.findIndex((label, i) => label !== entry.labels[i]);
  if (changed !== -1 || labels.length !== entry.labels.length) {
    const at = changed === -1 ? Math.min(labels.length, entry.labels.length) : changed;
    return {
      ...base,
      status: "failed",
      reasons: [
        `step ${at} now means "${labels[at] ?? "nothing"}", and was recorded as "${entry.labels[at] ?? "nothing"}"; re-record it by review`,
      ],
    };
  }
  const result = runScripted(
    entry.schedule,
    options.faultCatalogue === undefined ? {} : { faultCatalogue: options.faultCatalogue },
  );
  const reasons = result.status === "passed" ? [] : failureReasons(result, entry.invariant);
  return { ...base, status: reasons.length === 0 ? "passed" : "failed", reasons, result };
}

function runRegressionSeed(entry: RegressionSeed, runSeed: SeedRunner): RegressionOutcome {
  const base = { kind: "seed" as const, name: `seed ${entry.seed} (${entry.profile})` };
  if (entry.kernelVersion !== KERNEL_VERSION) {
    return {
      ...base,
      status: "failed",
      reasons: [
        `recorded by kernel version ${entry.kernelVersion}, and this kernel is version ${KERNEL_VERSION}; re-record it by review`,
      ],
    };
  }
  const result = runSeed({
    seed: entry.seed,
    profile: entry.profile,
    ...(entry.planted === undefined ? {} : { planted: entry.planted }),
  });
  const reasons = result.status === "passed" ? [] : failureReasons(result, entry.invariant);
  return { ...base, status: reasons.length === 0 ? "passed" : "failed", reasons, result };
}

/**
 * Runs every regression seed through `runSeed` and every regression schedule through
 * `runScripted`. Each passes only if its run passes: no violation and every scripted step reached.
 */
export function runRegressions(
  suite: RegressionSuite,
  options: RegressionRunOptions = {},
): RegressionReport {
  const { runSeed } = options;
  if (suite.seeds.length > 0 && runSeed === undefined) {
    throw new ReplayError("the suite has regression seeds, and no seed runner was given");
  }
  const outcomes: RegressionOutcome[] = [];
  if (runSeed !== undefined) {
    for (const entry of suite.seeds) outcomes.push(runRegressionSeed(entry, runSeed));
  }
  for (const entry of suite.schedules) outcomes.push(runRegressionSchedule(entry, options));
  return { passed: outcomes.every((outcome) => outcome.status === "passed"), outcomes };
}
