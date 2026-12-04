/**
 * User Story 10: the protocol is proven by a deterministic simulation (T193: SP-208, SP-209,
 * SP-211, SP-213, SP-214, SP-221).
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the ghost ledger, the kernel's
 * trace and the crash matrix's own result, never what a machine says about itself.
 *
 * How each statement is checked.
 * - SP-208: for the whole body, every real source a run could reach throws and is recorded: the
 *   wall clock, the high-resolution timers, randomness, timers, `fetch`, and every function of the
 *   Node file system, network and crypto modules. The scenario's world syncs an edit through a
 *   server crash, and a second world is built, run, healed, settled and judged from start to end
 *   inside the same window.
 * - SP-209: the scenario's world and a second world with the same seed run the same schedule, and
 *   seeds of the recorded budget, one or more of each profile, each run twice as `sim run` runs
 *   them. Each seed is cut to a few workload actions, so the scenario stays fast.
 * - SP-211: one write step is crashed in the scenario's world, and the crash matrix runs every
 *   server crash point (group S) of the content change (`edit`), `delete`, `move` and
 *   `folder-move` fixtures. The matrix is filtered to group S, one of the groups built so far
 *   (S, B, D, P, C), and to those four operations, with no second crash, so the slice stays fast.
 * - SP-213: the server comes back from the copy taken at head 100 (`restoreOlderState`) and the
 *   operator runs `rebuild-journal` while A and B hold cursors and bases from the lost history and
 *   each holds an unacknowledged edit. The run then heals, settles and is judged in full.
 * - SP-214: the scenario's world runs the schedule with correct clocks; three more worlds run it
 *   with every device clock 10 years ahead, 10 years behind, and running backwards. The skews are
 *   fixed fault registrations through the kernel's clock hook, so they draw nothing.
 * - SP-221: the scenario's world registers two more fault types and enables neither; a world
 *   without them runs the same schedule. The same budget seeds as SP-209 also run with and without
 *   the extra registrations. "The recorded seeds" is read as the recorded seed budget
 *   (`seed-budget.json`), because `regressions/seeds.json` and `golden/trace-digests.json` record
 *   no seed yet.
 */
import { createRequire, syncBuiltinESMExports } from "node:module";
import { isDeepStrictEqual } from "node:util";
import type { Seq, VaultPath } from "@obsidockd/protocol";
import {
  deviceRandomLabel,
  type FaultRegistration,
  type MatrixCaseOutcome,
  profileForSeed,
  runCrashMatrix,
  runSeedOnce,
  SERVER_RANDOM_LABEL,
  TEN_YEARS_MS,
  type TrueRevision,
  type TrueState,
} from "@obsidockd/sim-kernel";
import { BASELINE_EPOCH, BASELINE_PATH } from "#src/baseline.js";
import { scenario } from "#src/scenario.js";
import { type Content, contentHash, serverCrashed, World } from "#src/world.js";

const C2 = "content two";
const C3 = "content three";
const C4 = "content four";
const C5 = "content five";
const C6 = "content six";
const F: VaultPath = BASELINE_PATH;
const G = "notes/g.md";

/** The head the baseline starts at, and the copy SP-213's restore puts back. */
const BASELINE_HEAD = 100n as Seq;

/** Long enough for a held device to retry, and be refused again, more than once. */
const HELD_MS = 30_000;

/**
 * Seeds of the recorded budget, at least one of each profile (`profileForSeed`): mixed, crash-heavy,
 * recovery, restore, high-sequence and mixed-version.
 */
const BUDGET_SEEDS: readonly number[] = [0, 1, 4, 6, 7, 8, 9];

/** Each budget seed's chaos phase ends after this many workload actions, as `--max-actions` does. */
const MAX_ACTIONS = 8;

// Helpers.

function historyOf(truth: TrueState, file: string): TrueRevision[] {
  return truth.server.revisions
    .filter((revision) => revision.file === file)
    .sort((a, b) => a.ordinal - b.ordinal);
}

/** The latest revision of every file whose latest revision is live. */
function liveFiles(truth: TrueState): TrueRevision[] {
  const files = new Set(truth.server.revisions.map((revision) => revision.file as string));
  return [...files]
    .map((file) => historyOf(truth, file).at(-1))
    .filter((revision): revision is TrueRevision => revision?.state === "live");
}

/** The content is some live file's current content on the server: the file itself or a copy. */
function liveSomewhere(truth: TrueState, content: Content): boolean {
  const hash = contentHash(content);
  return liveFiles(truth).some((revision) => revision.contentHash === hash);
}

function currentEpoch(world: World): string {
  return world.run.serverStore.snapshotDurable().tables.meta.currentEpoch;
}

function epochCause(world: World, epoch: string): string | undefined {
  const epochs = world.run.serverStore.snapshotDurable().tables.epochs;
  for (const [id, record] of epochs) if (id === epoch) return record.cause;
  return undefined;
}

// SP-208: every real source a run could reach, made to throw.

/** Node modules a run could use to reach a real file system, network or source of randomness. */
const REAL_MODULES: readonly string[] = [
  "node:fs",
  "node:fs/promises",
  "node:net",
  "node:http",
  "node:https",
  "node:http2",
  "node:tls",
  "node:dgram",
  "node:dns",
  "node:child_process",
  "node:crypto",
];

/** Globals that read real time or randomness, or reach the host's scheduler or network. */
const REAL_GLOBALS: readonly (readonly [owner: object, key: string, name: string])[] = [
  [globalThis, "Date", "Date"],
  [Math, "random", "Math.random"],
  [globalThis, "performance", "performance"],
  [globalThis, "setTimeout", "setTimeout"],
  [globalThis, "setInterval", "setInterval"],
  [globalThis, "setImmediate", "setImmediate"],
  [globalThis, "queueMicrotask", "queueMicrotask"],
  [globalThis, "fetch", "fetch"],
  [globalThis, "crypto", "crypto"],
  [process, "hrtime", "process.hrtime"],
];

class RealSourceError extends Error {
  override readonly name = "RealSourceError";
}

interface Blocked {
  /** Every real source something tried to use, in order. */
  readonly touched: readonly string[];
  /** How many module functions and globals were made to throw. */
  readonly count: number;
  restore(): void;
}

/**
 * Replaces every function of the real modules, and every real global, with one that records its
 * name and throws, until `restore`. The body that runs meanwhile must be synchronous.
 */
function blockRealSources(): Blocked {
  const require = createRequire(import.meta.url);
  const touched: string[] = [];
  const undo: (() => void)[] = [];
  const refuse = (name: string) => {
    const thrower = (): never => {
      touched.push(name);
      throw new RealSourceError(`${name} is a real source, used during a simulation run`);
    };
    return new Proxy(thrower, {
      construct: thrower,
      get: (target, key) => (typeof key === "symbol" ? Reflect.get(target, key) : thrower()),
    });
  };
  // Every module is loaded before any is changed, because loading one reads another (http, net).
  const modules = REAL_MODULES.map(
    (specifier) => [specifier, require(specifier) as Record<string, unknown>] as const,
  );
  for (const [specifier, module] of modules) {
    for (const key of Object.keys(module)) {
      const descriptor = Object.getOwnPropertyDescriptor(module, key);
      if (descriptor === undefined || typeof descriptor.value !== "function") continue;
      if (!descriptor.writable && !descriptor.configurable) continue;
      Object.defineProperty(module, key, {
        ...descriptor,
        value: refuse(`${specifier} ${key}`),
      });
      undo.push(() => Object.defineProperty(module, key, descriptor));
    }
  }
  for (const [owner, key, name] of REAL_GLOBALS) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    Object.defineProperty(owner, key, {
      configurable: true,
      enumerable: descriptor?.enumerable ?? false,
      writable: false,
      value: refuse(name),
    });
    undo.push(() => {
      if (descriptor === undefined) Reflect.deleteProperty(owner, key);
      else Object.defineProperty(owner, key, descriptor);
    });
  }
  // Named ESM imports of the built-in modules read the replaced functions from here on.
  syncBuiltinESMExports();
  return {
    touched,
    count: undo.length,
    restore: () => {
      for (const step of undo.reverse()) step();
      syncBuiltinESMExports();
    },
  };
}

/** How many draws the server's and the devices' injected randomness made. */
function injectedDraws(world: World): number {
  const streams = world.run.driver.streams;
  const labels = new Set(streams.labels());
  return [SERVER_RANDOM_LABEL, ...world.run.devices.map((device) => deviceRandomLabel(device))]
    .filter((label) => labels.has(label))
    .reduce((sum, label) => sum + streams.stream(label).draws, 0);
}

scenario(
  "SP-208",
  "with no real clock, randomness, network or filesystem, the run completes using only the injected versions",
  (world) => {
    const startMs = world.run.driver.now;
    const startDraws = injectedDraws(world);
    let whole: ReturnType<World["finish"]> | null = null;
    let wholeHolds = false;
    let blocked: Blocked | null = null;
    try {
      blocked = blockRealSources();
      // The scenario's world: an edit, a server crash before it is committed, a restart, a sync.
      world.deviceA.edit(F, C2);
      world.server.crash();
      world.server.restart();
      world.deviceA.resumeSync();
      world.settle();
      // A second world, from its construction to its judged end, all inside the window.
      const second = new World({ baseline: true });
      second.deviceB.create(G, C3);
      second.settle();
      whole = second.finish();
      wholeHolds =
        second
          .truth()
          .devices.every((device) =>
            device.files.some((file) => file.path === G && file.contentHash === contentHash(C3)),
          ) && liveSomewhere(second.truth(), C3);
    } finally {
      blocked?.restore();
    }
    const touched = blocked?.touched ?? ["the blocker was never installed"];

    world.expect.that("real sources were in place to refuse", () => (blocked?.count ?? 0) > 50);
    world.expect.that(
      `no real clock, randomness, network or filesystem was used (used: ${touched.join(", ") || "none"})`,
      () => touched.length === 0,
    );
    world.expect.deviceFile("A", F).toHold(C2);
    world.expect.deviceFile("B", F).toHold(C2);
    world.expect.serverFile(F).toHold(C2);
    world.expect.plainFile(F).toHold(C2);
    world.expect.that(
      "the run's time was the injected virtual clock",
      () => world.run.driver.now > startMs,
    );
    world.expect.that(
      "the run's IDs came from the injected randomness",
      () => injectedDraws(world) > startDraws,
    );
    world.expect.that(
      `the second world ran to its judged end and passed (${whole?.violations.map((v) => v.invariant).join(", ") ?? "did not finish"})`,
      () => whole !== null && whole.status === "passed" && whole.unfiredScript.length === 0,
    );
    world.expect.that("the second world's new file reached every device and the server", () => {
      return wholeHolds;
    });
  },
);

// SP-209: the same seed twice.

/** A schedule with conflicting edits, a move, a delete and a server crash. */
function mixedSchedule(world: World): void {
  world.deviceA.edit(F, C2);
  world.settle();
  world.deviceB.create(G, C3);
  world.settle();
  world.server.crash();
  world.deviceA.edit(F, C4);
  world.deviceB.edit(F, C5);
  world.server.restart();
  world.deviceA.resumeSync();
  world.deviceB.resumeSync();
  world.settle();
  world.deviceA.move(G, "archive/g.md");
  world.advance(60_000);
  world.settle();
}

interface SeedRun {
  readonly traceDigest: string;
  readonly finalStateDigest: string;
  readonly events: unknown;
  readonly truth: TrueState;
}

/** One budget seed as `sim run` runs it, cut to `MAX_ACTIONS` workload actions. */
function runBudgetSeed(seed: number, extraFaults: readonly FaultRegistration[] = []): SeedRun {
  const { run, report } = runSeedOnce(
    { seed, profile: profileForSeed(seed), captureTrace: true, extraFaults },
    { maxActions: MAX_ACTIONS },
  );
  return {
    traceDigest: report.result.traceDigest,
    finalStateDigest: report.result.finalStateDigest,
    events: run.driver.trace.events,
    truth: run.truth(),
  };
}

scenario(
  "SP-209",
  "the same seed run twice gives an identical event trace and an identical final state",
  (world) => {
    mixedSchedule(world);
    const again = new World({ baseline: true, seed: 209 });
    mixedSchedule(again);

    world.expect.that("the second run of the world's seed has the same trace", () => {
      return (
        world.run.driver.now === again.run.driver.now &&
        world.run.driver.trace.digest === again.run.driver.trace.digest
      );
    });
    world.expect.that("the second run of the world's seed has the same state", (truth) =>
      isDeepStrictEqual(truth, again.truth()),
    );
    world.expect.that("the run made something to compare: a conflict and a move", (truth) => {
      return (
        liveSomewhere(truth, C4) && liveSomewhere(truth, C5) && truth.server.journal.length > 3
      );
    });

    const differing: string[] = [];
    for (const seed of BUDGET_SEEDS) {
      const first = runBudgetSeed(seed);
      const second = runBudgetSeed(seed);
      if (
        first.traceDigest !== second.traceDigest ||
        !isDeepStrictEqual(first.events, second.events)
      ) {
        differing.push(`seed ${seed}: trace`);
      }
      if (
        first.finalStateDigest !== second.finalStateDigest ||
        !isDeepStrictEqual(first.truth, second.truth)
      ) {
        differing.push(`seed ${seed}: final state`);
      }
    }
    world.expect.that(
      `each budget seed run twice gives the same trace and final state (differing: ${differing.join(", ") || "none"})`,
      () => differing.length === 0,
    );
  },
  { world: { seed: 209 } },
);

// SP-211: a server crash at every write step of a content change, a delete, a move and a folder move.

/** The operations SP-211 names, as the matrix fixtures that perform them. */
const SP211_FIXTURES = ["edit", "delete", "move", "folder-move"] as const;

/** The write steps the matrix table names for each (simulation-kernel section 4, "Matrix"). */
const SP211_POINTS: Readonly<Record<(typeof SP211_FIXTURES)[number], readonly string[]>> = {
  edit: [
    "S1-received",
    "S2-content-stored",
    "S3-commit-unflushed",
    "S4-committed",
    "S5-plain-partial",
    "S6-plain-applied",
    "S7-sent",
  ],
  delete: [
    "S1-received",
    "S3-commit-unflushed",
    "S4-committed",
    "S5-plain-partial",
    "S6-plain-applied",
    "S7-sent",
  ],
  move: [
    "S1-received",
    "S3-commit-unflushed",
    "S4-committed",
    "S5-plain-partial",
    "S6-plain-applied",
    "S7-sent",
  ],
  "folder-move": [
    "S1-received",
    "S3-commit-unflushed",
    "S4-committed",
    "S5-plain-partial",
    "S6-plain-applied",
    "S7-sent",
  ],
};

scenario(
  "SP-211",
  "a server crash at every write step of a content change, delete, move and folder move leaves every invariant holding after recovery",
  (world) => {
    // One of the cases in the scenario's own world: the commit is flushed, the plain file is not.
    world.server.crashAt("S4-committed");
    world.deviceA.edit(F, C2);
    world.settleUntil(serverCrashed());
    world.server.restart();
    world.deviceA.resumeSync();
    world.settle();
    world.expect.crashReached("S4-committed");
    world.expect.outcome("O1", "committed");
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.plainFile(F).toHold(C2);

    // Every case, through the crash matrix.
    const outcomes: MatrixCaseOutcome[] = [];
    const result = runCrashMatrix({
      groups: ["S"],
      fixtures: [...SP211_FIXTURES],
      secondCrash: false,
      recheck: false,
      onCase: (outcome) => outcomes.push(outcome),
    });
    const failures = result.failures.map(
      (failure) =>
        `${failure.case.fixture} at ${failure.case.crash?.point ?? "no crash"}: ${failure.problems.join("; ")}`,
    );
    world.expect.that(
      `every case passed every invariant after recovery (${failures.join(" | ") || "no failure"})`,
      () => result.status === "passed" && failures.length === 0,
    );
    for (const fixture of SP211_FIXTURES) {
      const crashed = outcomes.filter(
        (outcome) => outcome.case.fixture === fixture && outcome.case.crash !== null,
      );
      const reached = new Set(crashed.map((outcome) => outcome.case.crash?.point));
      const missing = SP211_POINTS[fixture].filter((point) => !reached.has(point as never));
      world.expect.that(
        `${fixture}: the server crashed at every write step (missing: ${missing.join(", ") || "none"})`,
        () =>
          missing.length === 0 &&
          crashed.every((outcome) => outcome.case.crash?.node === "server" && outcome.passed),
      );
    }
  },
);

// SP-213: a restored older journal and rebuild-journal.

scenario(
  "SP-213",
  "a restored older journal and rebuild-journal, while devices hold cursors, bases and unacknowledged edits, leave every invariant holding",
  (world) => {
    // A and B take cursors and bases from history the restore will lose: C2 at 101, G at 102.
    world.deviceA.edit(F, C2);
    world.settle();
    world.deviceA.create(G, C5);
    world.settle();
    const lostHead = world.run.head();
    const heldCursors = [world.run.cursorOf("A"), world.run.cursorOf("B")];
    // Each device then holds an edit the server never acknowledges before the restore.
    world.server.crash();
    world.deviceB.edit(F, C3);
    world.deviceA.edit(G, C6);
    world.server.restoreOlderState(BASELINE_HEAD, false);
    world.server.beginRebuildJournal();
    world.server.finishRebuildJournal();
    world.server.restart();
    const epoch = currentEpoch(world);
    world.deviceA.resumeSync();
    world.deviceB.resumeSync();
    world.advance(HELD_MS);
    world.owner.decide("confirm-device-list");
    world.settle();

    world.expect.that(
      "both devices held cursors past the restored head",
      () =>
        lostHead > BASELINE_HEAD &&
        heldCursors.every((cursor) => cursor !== null && cursor > BASELINE_HEAD),
    );
    world.expect.that("the rebuild ended in a new epoch", () => {
      return epoch !== BASELINE_EPOCH && epochCause(world, epoch) === "rebuild-journal";
    });
    world.expect.that("no invariant was violated", () => world.run.violations.length === 0);
    world.expect.that("B's unacknowledged edit is a live file's content on the server", (truth) =>
      liveSomewhere(truth, C3),
    );
    world.expect.that("A's unacknowledged edit is a live file's content on the server", (truth) =>
      liveSomewhere(truth, C6),
    );
  },
);

// SP-214: device clocks that are years out or run backwards.

/** Every device clock reads `skew(virtualMs, firstReadingMs)` away from virtual time. */
function fixedClock(
  id: string,
  skew: (virtualMs: number, firstReadingMs: number) => number,
): FaultRegistration {
  return {
    id,
    install: ({ clock }) => {
      const first = new Map<string, number>();
      clock.addSkew({
        id,
        skewMs: (device, virtualMs) => {
          const since = first.get(device) ?? virtualMs;
          first.set(device, since);
          return skew(virtualMs, since);
        },
      });
    },
  };
}

const SKEWED_CLOCKS: readonly (readonly [string, FaultRegistration])[] = [
  ["10 years ahead", fixedClock("clock-ahead", () => TEN_YEARS_MS)],
  ["10 years behind", fixedClock("clock-behind", () => -TEN_YEARS_MS)],
  // Reads the right time at its first reading, then falls 1 ms for every 1 ms of virtual time.
  ["running backwards", fixedClock("clock-backwards", (now, since) => -2 * (now - since))],
];

/** What SP-214 compares, by name. */
function comparedParts(truth: TrueState): readonly (readonly [string, unknown])[] {
  return [
    ["journal", truth.server.journal],
    ["file IDs", [...new Set(truth.server.revisions.map((revision) => revision.file))]],
    ["revisions", truth.server.revisions],
    ["outcomes", truth.server.operationRecords],
    ["final state", truth],
  ];
}

scenario(
  "SP-214",
  "one schedule with correct clocks and with clocks 10 years ahead, 10 years behind and running backwards gives identical results",
  (world) => {
    mixedSchedule(world);
    const reference = comparedParts(world.truth());
    for (const [label, registration] of SKEWED_CLOCKS) {
      const skewed = new World({
        baseline: true,
        faults: { registrations: [registration], enabled: [registration.id] },
      });
      mixedSchedule(skewed);
      world.expect.that(`every device clock really read ${label}`, () =>
        skewed.run.devices.every(
          (device) => skewed.run.driver.clocks.skewMs(device, skewed.run.driver.now) !== 0,
        ),
      );
      const parts = comparedParts(skewed.truth());
      for (const [index, [name, value]] of reference.entries()) {
        world.expect.that(`with device clocks ${label}, the ${name} is identical`, () =>
          isDeepStrictEqual(parts[index]?.[1], value),
        );
      }
      world.expect.that(`with device clocks ${label}, no invariant was violated`, () => {
        return skewed.run.violations.length === 0;
      });
    }
    world.expect.that("the schedule made a conflict and a move to compare", (truth) => {
      return (
        liveSomewhere(truth, C4) && liveSomewhere(truth, C5) && truth.server.journal.length > 3
      );
    });
    world.expect.deviceFile("A", "archive/g.md").toHold(C3);
  },
);

// SP-221: a further fault type, registered and not enabled.

/** A fault type a later feature might add. Installing it would fail the run at once. */
function laterFault(id: string): FaultRegistration {
  return {
    id,
    install: () => {
      throw new Error(`${id} is registered and not enabled, so it must never be installed`);
    },
  };
}

const LATER_FAULTS: readonly FaultRegistration[] = [
  laterFault("fake-filesystem-fuzz"),
  laterFault("unmounted-volume"),
];

scenario(
  "SP-221",
  "a fault type registered and not enabled leaves the recorded seeds' event traces unchanged",
  (world) => {
    mixedSchedule(world);
    const plain = new World({ baseline: true });
    mixedSchedule(plain);

    world.expect.that("the world's trace equals the trace without the registration", () => {
      return world.run.driver.trace.digest === plain.run.driver.trace.digest;
    });
    world.expect.that("the world's state equals the state without the registration", (truth) =>
      isDeepStrictEqual(truth, plain.truth()),
    );
    world.expect.that("the world registered the further types", () =>
      LATER_FAULTS.every((fault) => world.run.driver.faults.ids().includes(fault.id)),
    );
    world.expect.that("the registered types are not enabled", () =>
      LATER_FAULTS.every((fault) => !world.run.driver.faults.enabledIds().includes(fault.id)),
    );

    const differing: string[] = [];
    for (const seed of BUDGET_SEEDS) {
      const without = runBudgetSeed(seed);
      const registered = runBudgetSeed(seed, LATER_FAULTS);
      if (
        registered.traceDigest !== without.traceDigest ||
        !isDeepStrictEqual(registered.events, without.events)
      ) {
        differing.push(`seed ${seed}`);
      }
    }
    world.expect.that(
      `each budget seed's trace is identical with the registration (differing: ${differing.join(", ") || "none"})`,
      () => differing.length === 0,
    );
  },
  { world: { faults: { registrations: LATER_FAULTS, enabled: [] } } },
);
