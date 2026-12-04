/**
 * Random runs (simulation-kernel section 3): one seed's run of the real cores under the random
 * workload and its profile's faults, from start to finish.
 *
 * ```text
 * setup --> chaos (workload and faults) --> heal --> settle --> assert all invariants --> twin
 * ```
 *
 * - Setup opens the vault on the server, at sequence 0 or, for `high-sequence`, with one seeded
 *   entry at the profile's starting head, then starts the devices and settles, so every device has
 *   paired before anything goes wrong. Faults are registered from the start but act only from the
 *   chaos phase on: a restore fault armed before the vault exists could stop the server ever
 *   serving it, and the run would then settle with nothing to judge.
 * - Chaos drives the workload: virtual time advances to each action, the action is resolved
 *   against the run's true state at that instant, and each step it becomes is applied.
 * - Heal, settle and every invariant at quiescence are `ScriptedRun.finish`, with the contract's
 *   50,000-step cap on heal and settle.
 * - A run that reaches a genuine `sequence-exhausted` hold stops the workload there, waits until
 *   every device is waiting, and skips heal and settle (`finish` checks the hold is terminal). A
 *   genuine hold that begins during heal and settle stops them, and the run waits the same way.
 * - The twin repeats the whole run with changed device clocks, and INV-9 compares the two.
 *
 * Everything is a pure function of the configuration (K1): the workload draws from the run's own
 * `workload` stream, and resolution reads only the run's state.
 */
import {
  type ContentHash,
  type DeviceId,
  fileIdFromBytes,
  operationIdFromBytes,
  revisionIdFromBytes,
  sha256ContentHash,
  toByteSize,
  toSafeCount,
  toSeq,
  toServerTimeMs,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { OwnerActionKind } from "@obsidockd/server-core";
import {
  buildEntry,
  buildRevision,
  genesis,
  genesisPosition,
  nextCheck,
  positionRecord,
  presentable,
} from "@obsidockd/server-core/journal";
import { addCoverage, ledgerCoverage } from "./coverage.js";
import {
  type DeviceCloneOptions,
  type DeviceStateLossOptions,
  deviceCloneFault,
  deviceStateLossFault,
  type FlushDelayOptions,
  flushDelayFault,
  type LiveConnectionDownOptions,
  liveConnectionDownFault,
} from "./faults/device-faults.js";
import type { FaultContext, FaultRegistration, FaultSetup } from "./faults/registry.js";
import {
  type RestoreOlderJournalOptions,
  rebuildJournalFault,
  restartGapCollideFault,
  restoreOlderJournalFault,
  type ServerStateFaultOptions,
  secretLossFault,
} from "./faults/restore-faults.js";
import { LineMergePolicy } from "./models/line-merge.js";
import { SERVER_NODE } from "./network.js";
import { plantedFault } from "./planted/index.js";
import { type PlantedWrappers, plantedWrappers } from "./planted/registry.js";
import {
  type FaultCatalogue,
  type FaultFactory,
  kernelFaultCatalogue,
  type ProfilePlan,
  planProfile,
  profileFaultSetup,
  profileProtocol,
  type RandomProfileId,
} from "./profiles.js";
import {
  type RunConfig,
  type RunResult,
  SCRIPTED_EPOCH,
  SCRIPTED_VAULT,
  ScriptedRun,
  type Violation,
} from "./run.js";
import { twinClockFault, twinDivergence } from "./twin.js";
import {
  generateWorkload,
  type RecoveryWorkloadOptions,
  resolveAction,
  type ServerFileView,
  WORKLOAD_OUTSIDE_FOLDERS,
  type WorkloadView,
} from "./workload.js";

/** A random run that has not reached quiescence after this many steps of heal and settle fails. */
export const RANDOM_RUN_STEP_CAP = 50_000;

/**
 * The spare device of a profile that clones devices. `device-clone` copies a running device onto a
 * device that has never started, so a run that enables it names one more device than its plan. A
 * spare the fault never used starts at heal as a newly paired device, like any device that is down.
 */
export const CLONE_SPARE_DEVICE: DeviceId = "D";

/**
 * The catalogue random runs build their faults from: the kernel's own types, then the restore and
 * device fault families, then `extra`. Every type a profile names is in it.
 */
export function randomRunCatalogue(
  extra: Iterable<readonly [string, FaultFactory]> = [],
): FaultCatalogue {
  return kernelFaultCatalogue([
    [
      "restore-older-journal",
      (o) => restoreOlderJournalFault(o as RestoreOlderJournalOptions | undefined),
    ],
    ["rebuild-journal", (o) => rebuildJournalFault(o as ServerStateFaultOptions | undefined)],
    ["device-state-loss", (o) => deviceStateLossFault(o as DeviceStateLossOptions | undefined)],
    ["device-clone", (o) => deviceCloneFault(o as DeviceCloneOptions | undefined)],
    ["flush-delay", (o) => flushDelayFault(o as FlushDelayOptions | undefined)],
    ["secret-loss", (o) => secretLossFault(o as ServerStateFaultOptions | undefined)],
    [
      "live-connection-down",
      (o) => liveConnectionDownFault(o as LiveConnectionDownOptions | undefined),
    ],
    ["restart-gap-collide", () => restartGapCollideFault()],
    ...extra,
  ]);
}

/**
 * Holds back the installation of fault types until the chaos phase. A type is still registered and
 * enabled from the start, so its stream exists and the trace records it, but it acts only once the
 * gate opens. The heal phase ends it as usual.
 */
class ChaosGate {
  #open = false;
  readonly #waiting: (() => void)[] = [];

  wrap(registration: FaultRegistration): FaultRegistration {
    return {
      id: registration.id,
      install: (context: FaultContext) => {
        if (this.#open) registration.install(context);
        else this.#waiting.push(() => registration.install(context));
      },
    };
  }

  open(): void {
    this.#open = true;
    for (const install of this.#waiting.splice(0)) install();
  }
}

/** What a random run reports beyond `RunResult`, for the command line and tests. */
export interface RandomRunReport {
  readonly result: RunResult;
  readonly plan: ProfilePlan;
  /** Fault types the profile names that the catalogue cannot build. Empty in this feature. */
  readonly unavailableFaults: readonly string[];
  /** How many workload actions the chaos phase applied before it ended. */
  readonly actionsApplied: number;
  /** Whether the run ended in a genuine `sequence-exhausted` hold. */
  readonly sequenceExhausted: boolean;
}

/** Options for a test of the kernel. Production runs use the defaults. */
export interface RandomRunOptions {
  /** Replaces the catalogue the profile's faults are built from. */
  readonly catalogue?: FaultCatalogue;
  /** Replaces the contract's 50,000-step cap on heal and settle. */
  readonly stepCap?: number;
  /** Ends the chaos phase after this many workload actions, for a short test. Defaults to all. */
  readonly maxActions?: number;
  /** Also draws the workload's recovery actions (T208). Off when absent. */
  readonly recovery?: RecoveryWorkloadOptions;
}

/** A 16-byte ID: a tag byte, then the index, so seeded IDs never meet the machines' own. */
function seededId(tag: number, index = 0): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes[0] = tag;
  bytes[15] = index;
  return bytes;
}

/** The file the high-sequence setup commits at its starting head. */
const SEED_PATH = "todo.md" as VaultPath;

/**
 * Opens the vault: at `check(0)` under E1, as a new vault starts, and for a run that starts at a
 * head, one create committed there by the server's own journal code, so the ledger takes that head
 * as the harness's own starting point (G8). Every seed is a step of the schedule.
 */
function openVault(run: ScriptedRun, plan: ProfilePlan): void {
  const vault = SCRIPTED_VAULT;
  const epoch = SCRIPTED_EPOCH;
  const head0 = toSeq(0n);
  run.seedServerCommit({
    vault,
    expect: { head: head0, files: [] },
    vaultUpdate: {
      nextSeq: toSeq(1n),
      head: head0,
      headCheck: genesis(vault),
      entryCount: toSafeCount(0),
    },
    position: genesisPosition(vault),
    epochs: [
      {
        epoch,
        status: "current",
        origin: "issued",
        cause: "first-start",
        createdAt: toServerTimeMs(0),
      },
    ],
  });
  if (plan.startSequence.kind !== "head") return;

  const head = toSeq(plan.startSequence.head);
  const bytes = utf8Encode(`# ${SEED_PATH}\nseeded at the starting head\n`);
  const contentHash: ContentHash = sha256ContentHash(bytes);
  const size = toByteSize(bytes.length);
  const fileId = fileIdFromBytes(seededId(0xd1));
  const revisionId = revisionIdFromBytes(seededId(0xd2));
  const operationId = operationIdFromBytes(seededId(0xd3));
  const { revision, file } = buildRevision({
    vault,
    before: null,
    latest: null,
    revisionId,
    fileId,
    path: SEED_PATH,
    canonicalKey: run.paths.canonicalKey(SEED_PATH),
    contentHash,
    size,
    state: "live",
    changes: ["content", "path"],
    origin: "device",
    operationId,
    seq: head,
    base: null,
  });
  const entry = buildEntry({
    vault,
    seq: head,
    kind: "create",
    operationId,
    revisions: [revision],
  });
  const headCheck = nextCheck(genesis(vault), presentable(entry, [revision], epoch));
  const plain = {
    vaultId: vault,
    seq: head,
    fileId,
    ordinal: toSafeCount(0),
    action: "write" as const,
    fromPath: null,
    toPath: SEED_PATH,
    contentHash,
    state: "pending" as const,
    preservedDiskHashes: [],
  };
  // Write order (O2): the blob, then the journal commit, then the plain file.
  run.serverStore.storeContent({
    vault,
    hash: contentHash,
    size,
    source: { kind: "bytes", bytes },
  });
  run.seedServerCommit({
    vault,
    expect: { head: head0, files: [{ file: fileId, latestRevision: "absent" }] },
    vaultUpdate: {
      nextSeq: toSeq(head + 1n),
      head,
      headCheck,
      entryCount: toSafeCount(1),
    },
    entry,
    revisions: [revision],
    files: [file],
    position: positionRecord(vault, head, headCheck),
    operation: {
      vaultId: vault,
      operationId,
      kind: "create",
      target: { kind: "path", path: SEED_PATH },
      base: null,
      contentHash,
      outcome: "committed",
      result: {
        file: fileId,
        currentPath: SEED_PATH,
        contentHash,
        revision: revisionId,
        position: { seq: head, check: headCheck },
      },
      decidedAtHead: head,
    },
    pendingPlain: [plain],
  });
  const written = run.serverStore.applyPlainFile(plain);
  if (written.kind !== "applied") throw new Error(`the seeded plain file was ${written.kind}`);
}

/** The owner decisions sync is waiting for, read from the server's durable state. */
function ownerPrompts(run: ScriptedRun): OwnerActionKind[] {
  const { syncHold, devicesSuspendedSince } = run.serverTables().meta;
  const prompts: OwnerActionKind[] = [];
  if (syncHold?.reason === "restore-suspected") prompts.push("confirm-restore");
  if (syncHold?.reason === "wrong-volume") prompts.push("adopt-volume");
  if (devicesSuspendedSince !== null) prompts.push("confirm-device-list");
  return prompts;
}

/**
 * The workload's view of the run: true state only, read from the doubles' durable layers and the
 * driver, never from what a machine recorded about itself.
 */
export function workloadView(run: ScriptedRun): WorkloadView {
  const vault = SCRIPTED_VAULT;
  return {
    isUp: (node) => run.driver.isUp(node),
    localFiles: (device) => run.localPaths(device),
    localBytes: (device, path) => run.localBytes(device, path),
    serverFiles: () => {
      const tables = run.serverTables();
      const byId = new Map([...tables.revisions.values()].map((r) => [r.revisionId, r]));
      const files: ServerFileView[] = [];
      for (const file of tables.files.values()) {
        if (file.vaultId !== vault || file.state !== "live") continue;
        const latest = byId.get(file.latestRevision);
        let previous = null;
        if (latest !== undefined) {
          for (const revision of tables.revisions.values()) {
            if (
              revision.fileId === file.fileId &&
              revision.fileOrdinal === latest.fileOrdinal - 1
            ) {
              previous = revision.revisionId;
            }
          }
        }
        files.push({
          path: file.path,
          revision: file.latestRevision,
          previous,
          contentHash: latest?.contentHash ?? null,
        });
      }
      return files;
    },
    head: () => run.head(),
    journalSequences: () =>
      [...run.serverTables().entries.values()]
        .filter((entry) => entry.vaultId === vault)
        .map((entry) => entry.seq),
    openHolds: () =>
      [...run.serverTables().holds.values()]
        .filter((hold) => hold.vaultId === vault && hold.state === "pending")
        .map((hold) => hold.holdId),
    undoPoints: () =>
      [...run.serverTables().undoPoints.values()]
        .filter((point) => point.vaultId === vault)
        .map((point) => point.undoPointId),
    diskFindings: () =>
      [...run.serverTables().findings.values()]
        .filter((finding) => finding.vaultId === vault && finding.state === "held")
        .map((finding) => finding.path),
    ownerPrompts: () => ownerPrompts(run),
    heldItems: (device) => reportedItems(run, device, "held").map((item) => item.path),
    missingItems: (device) =>
      reportedItems(run, device, "missing").flatMap((item) =>
        item.file === null ? [] : [item.file],
      ),
  };
}

/** The items of one kind a device reports, read from true state (T208). */
function reportedItems(run: ScriptedRun, device: DeviceId, kind: "held" | "missing") {
  const found = run.truth().devices.find((entry) => entry.device === device);
  return (found?.items ?? []).filter((item) => item.kind === kind);
}

function exhaustedHold(run: ScriptedRun): boolean {
  return run.serverTables().meta.syncHold?.reason === "sequence-exhausted";
}

/** Whether every device of the plan is running and waiting on a rejection, such as the hold's. */
function everyDeviceWaiting(run: ScriptedRun, devices: readonly DeviceId[]): boolean {
  return devices.every((device) => {
    if (!run.driver.isUp(device)) return false;
    const state = run.driver.stateOf(device) as { phase?: { kind?: string } } | null;
    return state?.phase?.kind === "waiting";
  });
}

/**
 * A planted fault's wrappers, fresh for one run, when the configuration names one (section 6: each
 * fault also runs under the normal random workload, without its script).
 */
function seedPlantedWrappers(config: RunConfig): PlantedWrappers {
  return config.planted === undefined ? {} : plantedWrappers(plantedFault(config.planted));
}

/** One run of a seed, with the run itself kept so its state can be read. */
export interface SingleRandomRun {
  readonly run: ScriptedRun;
  readonly report: RandomRunReport;
}

function profileOf(config: RunConfig): RandomProfileId {
  if (config.profile === "scripted") {
    throw new RangeError("runSeed runs a random profile; use runScripted for a schedule");
  }
  return config.profile;
}

/**
 * One run of a seed without its twin, with the twin's clocks or without them. The INV-9 comparison
 * is `runSeedReport`'s. A replay or a test that must read the run's state uses this.
 */
export function runSeedOnce(
  config: RunConfig,
  options: RandomRunOptions = {},
  twinClocks = false,
  captureTrace = config.captureTrace === true,
): SingleRandomRun {
  const plan = planProfile(config.seed, profileOf(config));
  const { setup, unavailable } = profileFaultSetup(plan, options.catalogue ?? randomRunCatalogue());
  const gate = new ChaosGate();
  const extra = config.extraFaults ?? [];
  const enabled = new Set([...(setup.enabled ?? []), ...(config.enabledFaults ?? [])]);
  const registrations = [...setup.registrations, ...extra].map((registration) =>
    enabled.has(registration.id) ? gate.wrap(registration) : registration,
  );
  const twin = twinClockFault();
  const faults: FaultSetup = {
    registrations: twinClocks ? [...registrations, twin] : registrations,
    enabled: twinClocks ? [...enabled, twin.id] : [...enabled],
  };
  const clones = enabled.has("device-clone");
  const protocol = profileProtocol(plan);
  const run = new ScriptedRun({
    ...(protocol === undefined ? {} : { protocol }),
    ...seedPlantedWrappers(config),
    seed: config.seed,
    devices: clones ? [...plan.devices, CLONE_SPARE_DEVICE] : plan.devices,
    deferDeviceStart: true,
    captureTrace,
    faults,
    models: "random",
    quiescenceStepCap: options.stepCap ?? RANDOM_RUN_STEP_CAP,
    twin: false,
    // Only the server reports these folders outside the synced set (T208, as SP-247).
    serverPaths: { outsideSyncedSet: WORKLOAD_OUTSIDE_FOLDERS },
  });

  // Setup: the server serves, the vault opens, and the plan's devices pair and settle.
  run.apply({ kind: "settle" });
  openVault(run, plan);
  for (const device of plan.devices) run.apply({ kind: "start-device", device });
  run.apply({ kind: "settle" });

  // Chaos.
  gate.open();
  const workload = generateWorkload(config.seed, {
    profile: plan.profile,
    random: run.driver.streams.stream("workload"),
    ...(options.recovery === undefined ? {} : { recovery: options.recovery }),
  });
  const view = workloadView(run);
  const start = run.driver.now;
  const limit = options.maxActions ?? workload.actions.length;
  let applied = 0;
  for (const action of workload.actions.slice(0, limit)) {
    const due = start + action.atMs;
    if (due > run.driver.now) run.apply({ kind: "advance", ms: due - run.driver.now });
    if (exhaustedHold(run)) break;
    for (const step of resolveAction(action, view)) run.apply(step);
    applied++;
  }

  // A genuine `sequence-exhausted` hold ends the run once every device waits (section 3).
  const exhausted = exhaustedHold(run);
  const waitedBefore = exhausted ? waitUnderHold(run, plan) : true;
  // The hold can also begin during heal and settle, which then stop at it.
  const settle = { waited: null as boolean | null };
  const finished = run.finish(() => {
    settle.waited = waitUnderHold(run, plan);
  });
  const allWaiting = settle.waited ?? waitedBefore;
  const sequenceExhausted = (exhausted || settle.waited !== null) && exhaustedHold(run);
  const extraViolations: Violation[] = [];
  if (!allWaiting) {
    extraViolations.push({
      invariant: "no-quiescence",
      step: finished.steps,
      message: `sequence-exhausted: not every device was waiting after ${HOLD_WAIT_MINUTES} minutes under the hold`,
    });
  }
  // A run that `maxActions` cut short may end before its workload could reach the hold.
  const wholeWorkload = limit >= workload.actions.length;
  if (plan.expectsSequenceExhausted && wholeWorkload && !sequenceExhausted) {
    const head = plan.startSequence.kind === "head" ? plan.startSequence.head : 0n;
    extraViolations.push({
      invariant: "no-quiescence",
      step: finished.steps,
      message: `sequence-exhausted-expected: the run started at head ${head} and never reached the sequence-exhausted hold`,
    });
  }
  const violations = [...finished.violations, ...extraViolations];
  return {
    run,
    report: {
      result: {
        ...finished,
        coverage: runCoverage(run, finished.coverage),
        profile: plan.profile,
        violations,
        status: violations.length > 0 ? "failed" : "passed",
      },
      plan,
      unavailableFaults: unavailable,
      actionsApplied: applied,
      sequenceExhausted,
    },
  };
}

/**
 * The run's own counts, such as crash points, with the coverage floor's items counted from its
 * ghost ledger (section 9). Random runs use the line-merge model, so its view of a file type is the
 * server merge policy's.
 */
function runCoverage(run: ScriptedRun, own: RunResult["coverage"]): RunResult["coverage"] {
  const merge = new LineMergePolicy();
  const counts: Record<string, number> = { ...own };
  addCoverage(
    counts,
    ledgerCoverage(run.ledger.log, {
      inSyncedSet: (path) => run.paths.inSyncedSet(path),
      mergeability: (path) => merge.mergeability(path),
    }),
  );
  return counts;
}

/** How many minutes of virtual time the devices have to reach the hold once it begins. */
const HOLD_WAIT_MINUTES = 30;

/** How long after returning to the app a device is looked at: well inside its 30 s retry delay. */
const HOLD_ANSWER_MS = 5_000;

/**
 * Under a `sequence-exhausted` hold the faults end, every node comes back, and the run goes on until
 * every device is waiting. Returns whether they all were within the allowed time.
 */
function waitUnderHold(run: ScriptedRun, plan: ProfilePlan): boolean {
  run.driver.network.restore();
  run.driver.endRandomCrashes();
  for (const node of [SERVER_NODE, ...plan.devices]) {
    if (!run.driver.isUp(node)) run.apply({ kind: "restart", node });
  }
  for (let minute = 0; minute < HOLD_WAIT_MINUTES; minute++) {
    if (everyDeviceWaiting(run, plan.devices)) return true;
    // Returning to the app starts a check at once, so each device hears of the hold (SP-327).
    for (const device of plan.devices) {
      run.apply({ kind: "app-state", device, state: "returned-to-app" });
    }
    // A device with nothing to send leaves `waiting` when its retry timer fires and stays idle
    // until the next check, so it is looked at once the check has had its answer.
    run.apply({ kind: "advance", ms: HOLD_ANSWER_MS });
    if (everyDeviceWaiting(run, plan.devices)) return true;
    run.apply({ kind: "advance", ms: 60_000 - HOLD_ANSWER_MS });
  }
  return everyDeviceWaiting(run, plan.devices);
}

/**
 * One seed's random run, with the full report: setup, chaos, heal, settle, every invariant, and
 * the INV-9 twin. Throws `ProfileNotImplementedError` for a profile this feature does not have yet.
 */
export function runSeedReport(config: RunConfig, options: RandomRunOptions = {}): RandomRunReport {
  const skewed = config.clockProfile === "skewed";
  const primary = runSeedOnce(config, options, skewed);
  const twin = runSeedOnce(config, options, !skewed, false);
  const result = primary.report.result;
  let divergence: string | null = null;
  if (twin.report.result.finalStateDigest !== result.finalStateDigest) {
    divergence =
      twinDivergence(primary.run.truth(), twin.run.truth(), canonical) ??
      "a twin run that changed only device clocks did not end at quiescence alike";
  }
  if (divergence === null) {
    return { ...primary.report, result: withDecisionLog(primary.run, result) };
  }
  const violations: Violation[] = [
    ...result.violations,
    { invariant: "INV-9", step: result.steps, message: `twin: ${divergence}` },
  ];
  return {
    ...primary.report,
    result: withDecisionLog(primary.run, { ...result, violations, status: "failed" }),
  };
}

/** A failed run carries its decision log, and a passed one none. */
function withDecisionLog(run: ScriptedRun, result: RunResult): RunResult {
  const { decisionLog: _log, ...rest } = result;
  return result.status === "failed" ? { ...rest, decisionLog: run.schedule() } : rest;
}

/** Canonical text for comparing a run's state with its twin's. */
function canonical(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Uint8Array) return `b${[...value].join(",")}`;
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`);
  return `{${fields.join(",")}}`;
}

/**
 * One seed's random run (section 1): setup, chaos, heal, settle, every invariant at quiescence,
 * then the INV-9 twin. A run that has not reached quiescence after 50,000 steps of heal and settle
 * fails with `no-quiescence`. A scripted network fault the workload armed that never found its
 * message, such as a forged request when the device sent no further pull, is listed in
 * `unfiredScript` and does not fail a random run: the workload asked for it, and the run's state
 * gave it no chance.
 */
export function runSeed(config: RunConfig): RunResult {
  return runSeedReport(config).result;
}
