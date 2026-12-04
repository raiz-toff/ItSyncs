/**
 * The crash-point matrix (contract `simulation-kernel.md` section 4, "Matrix"; FR-110).
 *
 * The matrix is a cross product of operations and boundaries, generated from a dry run:
 *
 * 1. Each fixture states a starting state (`setup`) and an operation (`action`).
 * 2. A dry run applies the setup, then the operation, and records every crash boundary every node
 *    reaches while the operation settles. It records them through a random-crash source that never
 *    chooses a crash and draws nothing, so the run is exactly the run with no crash.
 * 3. Each boundary is classified against the catalogue (`crash-points.ts`). A boundary that names a
 *    catalogue point, or a row of the matrix table, becomes one case: the same setup, a crash armed
 *    at exactly that occurrence of that boundary, the same operation, a restart of the crashed node,
 *    a settle, and then the kernel's own heal and settle, which retry to completion, and every
 *    invariant.
 * 4. For a second crash, each first-crash case also records the steps of the crashed node while it
 *    recovers, and each recovery step becomes a case with a second crash armed there.
 *
 * A commit recheck is not a crash: the store answers `precondition-failed` once, at one commit of
 * an operation, and the server must decide again with nothing lost or doubled.
 *
 * Each case passes only when the run passes every invariant with nothing scripted left unfired, every
 * edit the fixture names is held by exactly as many revisions as in the run with no crash (SC-003: one
 * revision per edit, so a lost or duplicated edit fails), and the server's live plain files are those
 * of the run with no crash.
 *
 * P2 inside a local write runs twice: once with the write not started, and once torn, with a prefix
 * of the new bytes left at the path. FR-125 keeps that prefix as a conflict copy, so a live file
 * holding it is not a difference, and it must be reachable on the server (SP-305).
 *
 * A whole-vault restore or undo (row "Whole-vault restore and undo") crashes at V1 to V3, before the
 * job's first commit flushes (for a restore, the undo point's), inside an undo's conflict-copy commit
 * and at the finish commit. Once the job's first commit is durable, the job must finish with every
 * file's content and path, and its list, equal to the run with no crash; before it, the owner's
 * action may be lost with nothing changed.
 */
import {
  type ContentHash,
  holdIdFromBytes,
  sha256ContentHash,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  CRASH_POINT_GROUPS,
  CRASH_POINT_IDS,
  CRASH_POINTS,
  type CrashPointGroup,
  type CrashPointId,
} from "./crash-points.js";
import type { CrashContext, CrashPhase } from "./driver.js";
import type { NodeId } from "./network.js";
import { SERVER_NODE } from "./network.js";
import {
  type RunResult,
  SCRIPTED_VAULT,
  type ScriptedBoundary,
  ScriptedRun,
  type ScriptedRunOptions,
  type ScriptedSchedule,
  type ScriptedStep,
} from "./run.js";

// Public types.

/** The options of `runCrashMatrix`. Every field is optional. */
export interface MatrixOptions {
  /**
   * Only the cases of these crash point groups, such as `["S", "B", "D", "P", "C"]`. The
   * reachability failure applies only to a run with no filter (section 4).
   */
  readonly groups?: readonly CrashPointGroup[];
  /** Only these fixtures, by name (`MATRIX_FIXTURES`). For tests; leaves reachability unchecked. */
  readonly fixtures?: readonly string[];
  /** Only these catalogue points. For tests; leaves reachability unchecked. */
  readonly points?: readonly CrashPointId[];
  /**
   * Also crash a second time at every recovery step of each case (section 4, "Second crash during
   * recovery"). Defaults to true.
   */
  readonly secondCrash?: boolean;
  /** Also run the commit recheck row: `precondition-failed` once at each commit. Defaults to true. */
  readonly recheck?: boolean;
  /**
   * Also run P2's second run inside each local write, the torn write that leaves a prefix of the
   * new bytes at the path (section 4, P2). Defaults to true.
   */
  readonly tornWrites?: boolean;
  /** Runs at most this many cases of each fixture, first crashes and second crashes alike. */
  readonly maxCasesPerFixture?: number;
  /** Called after each case, for progress. */
  readonly onCase?: (outcome: MatrixCaseOutcome) => void;
}

/** One crash the matrix arms: a catalogue point at one occurrence of one boundary of one node. */
export interface MatrixCrash {
  readonly point: CrashPointId;
  readonly node: NodeId;
  readonly at: ScriptedBoundary;
  /** What the boundary is, in protocol words. */
  readonly note: string;
  /**
   * For P2 inside a write: the write tears, leaving this many leading bytes of the new content at
   * the path. Absent for the run where the write has not started (section 4, P2).
   */
  readonly tornPrefix?: number;
}

/** One case of the matrix. */
export interface MatrixCase {
  readonly fixture: string;
  /** The operation the fixture performs, as the matrix table names it. */
  readonly operation: string;
  /** The row of the matrix table the case belongs to. */
  readonly row: MatrixRow;
  /** The first crash, or null for a commit recheck. */
  readonly crash: MatrixCrash | null;
  /** The crash armed while the node recovers from the first, if any. */
  readonly second: MatrixCrash | null;
  /** For a commit recheck: the server commit, counted from 1, that returns `precondition-failed`. */
  readonly recheckCommit: number | null;
}

export type MatrixRow =
  | "operation"
  | "multi-operation-push"
  | "device-queue"
  | "pull"
  | "cold-start"
  | "startup"
  | "transfer"
  | "lineage"
  | "leaving-hold"
  | "other-server-commit"
  | "commit-recheck"
  | "vault-job";

export interface MatrixCaseOutcome {
  readonly case: MatrixCase;
  readonly passed: boolean;
  /** Why it failed, empty when it passed. */
  readonly problems: readonly string[];
}

export interface MatrixFailure {
  readonly case: MatrixCase;
  readonly problems: readonly string[];
  /**
   * The steps of the case as a schedule. A `ScriptedRun` with the fixture's `options` and no twin,
   * given these steps and then `finish`, repeats the case, apart from a commit recheck, which the
   * schedule cannot state and `case.recheckCommit` names.
   */
  readonly schedule: ScriptedSchedule;
}

export interface MatrixResult {
  readonly status: "passed" | "failed";
  /** The groups the run covered. */
  readonly groups: readonly CrashPointGroup[];
  /** True when the run had no filter, so reachability was checked. */
  readonly unfiltered: boolean;
  readonly cases: number;
  /** How many of those cases crashed a second time, during recovery. */
  readonly secondCrashes: number;
  /** How many first crashes fired at each catalogue point. */
  readonly reached: Readonly<Record<CrashPointId, number>>;
  /** The points of the covered groups no case reached. A failure only for an unfiltered run. */
  readonly unreached: readonly CrashPointId[];
  /** How many cases ran for each row of the matrix table. */
  readonly rows: Readonly<Partial<Record<MatrixRow, number>>>;
  readonly failures: readonly MatrixFailure[];
}

// Fixtures.

/** A starting state and one operation, whose boundaries the matrix crosses with crash points. */
export interface MatrixFixture {
  readonly name: string;
  readonly operation: string;
  /** The groups whose cases this fixture supplies. */
  readonly groups: readonly CrashPointGroup[];
  readonly options?: Pick<ScriptedRunOptions, "devices" | "merge" | "deferDeviceStart">;
  readonly setup: readonly ScriptedStep[];
  /** The operation's steps, built once the setup has run. The matrix settles after them. */
  readonly action: (run: ScriptedRun) => readonly ScriptedStep[];
  /** Contents that must be held by as many revisions as in the run with no crash (SC-003). */
  readonly edits: readonly Uint8Array[];
  /**
   * How the server's live plain files are compared with the run with no crash: by path and hash,
   * or by hash alone where a name depends on an ID drawn at run time, as a conflict copy's does.
   */
  readonly compare: "paths" | "hashes";
  /**
   * The operation comes from an initiator that does not retry, as a web or API change does. Until
   * the initiator is answered `done`, the change may also never have happened, so a case may end
   * either as the run with no crash or as the state before the operation.
   */
  readonly unretried?: true;
  /** Only these points, where the fixture exists to reach them and the rest are covered elsewhere. */
  readonly points?: readonly CrashPointId[];
  /** More setup steps, built once `setup` has run, for a state that names run-time IDs. */
  readonly setupAfter?: (run: ScriptedRun) => readonly ScriptedStep[];
  /**
   * The operation starts a whole-vault restore or undo job. A case then compares the job's list
   * as well, and once the job's first commit is durable the job must finish exactly as in the run
   * with no crash; before that, the owner's action may have been lost with nothing done.
   */
  readonly vaultJob?: "restore" | "undo";
}

const SETTLE: ScriptedStep = { kind: "settle" };

const text = (value: string): Uint8Array => utf8Encode(value);

const path = (value: string): VaultPath => value as VaultPath;

const save = (device: string, at: string, content: Uint8Array): ScriptedStep => ({
  kind: "save",
  device,
  path: path(at),
  content,
  derived: "local",
});

/** Content longer than three chunks, so its upload is a transfer of several `put-chunk` steps. */
const LARGE = text(`${"large file body ".repeat(12)}end`);

const C1 = text("first version");
const C2 = text("device edit");
const C3 = text("other edit");
const MERGED = text("merged edit");

/** Creates files on A and settles, so both devices hold them. */
function created(files: readonly (readonly [string, Uint8Array])[]): readonly ScriptedStep[] {
  return [SETTLE, ...files.map(([at, content]) => save("A", at, content)), SETTLE];
}

const NOTE = "notes/a.md";

/** B, down, edits the note A has already edited, so B's edit reaches the server stale. */
const STALE_EDIT_SETUP: readonly ScriptedStep[] = [
  ...created([[NOTE, C1]]),
  { kind: "crash", node: "B" },
  save("A", NOTE, C3),
  SETTLE,
  save("B", NOTE, C2),
];

/** More files than one manifest page holds (100 in the store double), so a cold start pages. */
const MANY_FILES: readonly (readonly [string, Uint8Array])[] = Array.from(
  { length: 101 },
  (_, n) => [`many/${n}.md`, text(`file ${n}`)],
);

const latestRevisionAt = (run: ScriptedRun, at: string) => {
  const live = run
    .truth()
    .server.revisions.filter((revision) => revision.path === at)
    .sort((left, right) => Number(right.seq - left.seq));
  const revision = live[0];
  if (revision === undefined) throw new RangeError(`no revision at ${at}`);
  return revision.revisionId;
};

const CORE_FIXTURES: readonly MatrixFixture[] = [
  {
    name: "create",
    operation: "create",
    groups: ["S", "D", "P"],
    setup: [SETTLE],
    action: () => [save("A", NOTE, C1)],
    edits: [C1],
    compare: "paths",
  },
  {
    name: "edit",
    operation: "edit",
    groups: ["S", "D", "P"],
    setup: created([[NOTE, C1]]),
    action: () => [save("A", NOTE, C2)],
    edits: [C1, C2],
    compare: "paths",
  },
  {
    name: "delete",
    operation: "delete",
    groups: ["S", "D", "P"],
    setup: created([[NOTE, C1]]),
    action: () => [{ kind: "delete", device: "A", path: path(NOTE) }],
    edits: [C1],
    compare: "paths",
  },
  {
    name: "move",
    operation: "move",
    groups: ["S", "D", "P"],
    setup: created([[NOTE, C1]]),
    action: () => [{ kind: "move", device: "A", fromPath: path(NOTE), toPath: path("notes/b.md") }],
    edits: [C1],
    compare: "paths",
  },
  {
    name: "merge",
    operation: "merge",
    groups: ["S", "D", "P"],
    options: {
      merge: {
        merges: [
          {
            input: { path: path(NOTE), base: C1, device: C2, server: C3 },
            result: { kind: "merged", content: MERGED },
          },
        ],
      },
    },
    setup: STALE_EDIT_SETUP,
    action: () => [{ kind: "restart", node: "B" }],
    edits: [C1, C3, MERGED],
    compare: "paths",
  },
  {
    name: "conflict-copy",
    operation: "conflict-copy",
    groups: ["S", "D", "P"],
    options: { merge: { opaquePaths: [path(NOTE)] } },
    setup: STALE_EDIT_SETUP,
    action: () => [{ kind: "restart", node: "B" }],
    edits: [C1, C2, C3],
    compare: "hashes",
  },
  {
    name: "reconcile-offer",
    operation: "reconcile-offer",
    groups: ["S", "C"],
    setup: [
      ...created([
        [NOTE, C1],
        ["notes/b.md", C3],
      ]),
      { kind: "crash", node: "B" },
      { kind: "pair-again", device: "B" },
      save("B", NOTE, C2),
      save("B", "notes/b.md", MERGED),
    ],
    action: () => [{ kind: "restart", node: "B" }],
    edits: [C1, C2, C3, MERGED],
    compare: "hashes",
  },
  {
    name: "cold-start-pages",
    operation: "reconcile-offer",
    groups: ["C"],
    points: ["C3-mid-manifest"],
    setup: [
      SETTLE,
      { kind: "crash", node: "A" },
      ...MANY_FILES.map(([at, content]) => save("A", at, content)),
      { kind: "restart", node: "A" },
      SETTLE,
      { kind: "crash", node: "B" },
      { kind: "pair-again", device: "B" },
    ],
    action: () => [{ kind: "restart", node: "B" }],
    edits: [],
    compare: "paths",
  },
  {
    name: "folder-move",
    operation: "folder-move",
    groups: ["S", "D", "P"],
    setup: created([
      ["src/1.md", text("one")],
      ["src/2.md", text("two")],
      ["src/3.md", text("three")],
    ]),
    action: () => [
      { kind: "move", device: "A", fromPath: path("src"), toPath: path("dst"), folder: true },
    ],
    edits: [text("one"), text("two"), text("three")],
    compare: "paths",
  },
  {
    name: "folder-move-swap",
    operation: "folder-move",
    groups: ["S", "P"],
    setup: [
      ...created([
        ["x/a.md", text("alpha")],
        ["x/b.md", text("beta")],
      ]),
      { kind: "crash", node: "A" },
      {
        kind: "scripted-folder-move",
        device: "A",
        members: [
          { fromPath: path("x/a.md"), toPath: path("x/b.md") },
          { fromPath: path("x/b.md"), toPath: path("x/a.md") },
        ],
      },
    ],
    action: () => [{ kind: "restart", node: "A" }],
    edits: [text("alpha"), text("beta")],
    compare: "paths",
  },
  {
    name: "folder-move-chain",
    operation: "folder-move",
    groups: ["S", "P"],
    setup: [
      ...created([
        ["y/a.md", text("first")],
        ["y/b.md", text("second")],
        ["y/c.md", text("third")],
      ]),
      { kind: "crash", node: "A" },
      {
        kind: "scripted-folder-move",
        device: "A",
        members: [
          { fromPath: path("y/a.md"), toPath: path("y/b.md") },
          { fromPath: path("y/b.md"), toPath: path("y/c.md") },
          { fromPath: path("y/c.md"), toPath: path("y/d.md") },
        ],
      },
    ],
    action: () => [{ kind: "restart", node: "A" }],
    edits: [text("first"), text("second"), text("third")],
    compare: "paths",
  },
  {
    name: "multi-operation-push",
    operation: "multi-operation-push",
    groups: ["S", "P"],
    setup: [SETTLE, { kind: "crash", node: "A" }],
    action: () => [
      save("A", "m/1.md", text("m one")),
      save("A", "m/2.md", text("m two")),
      save("A", "m/3.md", text("m three")),
      { kind: "restart", node: "A" },
    ],
    edits: [text("m one"), text("m two"), text("m three")],
    compare: "paths",
  },
  {
    name: "transfer",
    operation: "create",
    groups: ["S"],
    setup: [SETTLE],
    action: () => [save("A", "big.md", LARGE)],
    edits: [LARGE],
    compare: "paths",
  },
  {
    name: "server-origin-edit",
    operation: "server-origin edit",
    groups: ["S"],
    setup: created([[NOTE, C1]]),
    action: () => [
      {
        kind: "seed",
        target: { double: "server-store" },
        method: "userWrite",
        args: [SCRIPTED_VAULT, path(NOTE), C2],
      },
      {
        kind: "server-origin-change",
        change: { origin: "disk-watcher", vault: SCRIPTED_VAULT, path: path(NOTE) },
      },
    ],
    edits: [C1, C2],
    compare: "paths",
  },
  {
    name: "server-origin-move",
    operation: "server-origin move",
    groups: ["S"],
    setup: created([[NOTE, C1]]),
    action: (run) => [
      {
        kind: "server-origin-change",
        change: {
          origin: "web",
          action: "move",
          vault: SCRIPTED_VAULT,
          path: path(NOTE),
          base: latestRevisionAt(run, NOTE),
          toPath: path("notes/moved.md"),
        },
        toPath: path("notes/moved.md"),
      },
    ],
    edits: [C1],
    compare: "paths",
    unretried: true,
  },
  {
    name: "server-origin-delete",
    operation: "server-origin delete",
    groups: ["S"],
    setup: created([[NOTE, C1]]),
    action: (run) => [
      {
        kind: "server-origin-change",
        change: {
          origin: "web",
          action: "delete",
          vault: SCRIPTED_VAULT,
          path: path(NOTE),
          base: latestRevisionAt(run, NOTE),
        },
      },
    ],
    edits: [C1],
    compare: "paths",
    unretried: true,
  },
  {
    name: "owner-restore-file",
    operation: "restore",
    groups: ["S"],
    setup: [...created([[NOTE, C1]]), save("A", NOTE, C2), SETTLE],
    action: (run) => {
      const first = run
        .truth()
        .server.revisions.find(
          (revision) => revision.path === NOTE && revision.contentHash === hashOf(C1),
        );
      return [{ kind: "owner-action", action: "restore-file", target: first?.revisionId ?? null }];
    },
    edits: [C2],
    compare: "paths",
  },
  {
    name: "startup",
    operation: "startup",
    groups: ["B"],
    setup: created([[NOTE, C1]]),
    action: () => [
      { kind: "crash", node: SERVER_NODE },
      { kind: "restart", node: SERVER_NODE },
    ],
    edits: [C1],
    compare: "paths",
  },
  {
    name: "startup-pending",
    operation: "startup",
    groups: ["B"],
    setup: [
      ...created([
        ["p/1.md", text("p one")],
        ["p/2.md", text("p two")],
        ["p/3.md", text("p three")],
      ]),
      {
        kind: "arm-crash",
        node: SERVER_NODE,
        point: "S4-committed",
        at: { phase: "effect-performed", kind: "commit", occurrence: 2 },
      },
      { kind: "move", device: "A", fromPath: path("p"), toPath: path("q"), folder: true },
      { kind: "settle-until", condition: { kind: "node-down", node: SERVER_NODE } },
    ],
    action: () => [{ kind: "restart", node: SERVER_NODE }],
    edits: [text("p one"), text("p two"), text("p three")],
    compare: "paths",
  },
  {
    name: "startup-disk",
    operation: "startup",
    groups: ["B"],
    setup: [
      ...created([[NOTE, C1]]),
      { kind: "crash", node: SERVER_NODE },
      {
        kind: "seed",
        target: { double: "server-store" },
        method: "userWrite",
        args: [SCRIPTED_VAULT, path(NOTE), C3],
      },
    ],
    action: () => [{ kind: "restart", node: SERVER_NODE }],
    edits: [C1, C3],
    compare: "paths",
  },
  {
    name: "leaving-hold",
    operation: "confirm-restore",
    groups: ["B", "S"],
    setup: [
      ...created([[NOTE, C1]]),
      save("A", NOTE, C2),
      SETTLE,
      { kind: "restore-server", toSeq: toSeq(1n), evidence: false },
      { kind: "restart", node: SERVER_NODE },
      { kind: "app-state", device: "A", state: "network-regained" },
      { kind: "advance", ms: 5_000 },
    ],
    action: () => [
      { kind: "owner-action", action: "confirm-restore", target: null },
      { kind: "advance", ms: 1_000 },
      { kind: "owner-action", action: "confirm-device-list", target: null },
    ],
    edits: [C1],
    compare: "hashes",
  },
];

// Other server commits: held deletes and the owner's decision on them, stale deletes, revivals.

/** The hold the guard script puts A's delete of the note under (FR-038). */
const HOLD = holdIdFromBytes(new Uint8Array(16).fill(0x4d));

/** The file live at a path. */
function fileAt(run: ScriptedRun, at: string): string {
  const revision = run
    .truth()
    .server.revisions.filter((entry) => entry.path === at)
    .sort((left, right) => Number(right.seq - left.seq))[0];
  if (revision === undefined) throw new RangeError(`no revision at ${at}`);
  return revision.file;
}

/** The guard holds the next delete of the note, by file, before anyone knows its operation ID. */
const holdNextDelete = (run: ScriptedRun): ScriptedStep => ({
  kind: "seed",
  target: { double: "guard" },
  method: "holdDeletesOf",
  args: [fileAt(run, NOTE), HOLD],
});

/** A's delete of the note is held under `HOLD`. */
const heldDelete = (run: ScriptedRun): readonly ScriptedStep[] => [
  holdNextDelete(run),
  { kind: "delete", device: "A", path: path(NOTE) },
  SETTLE,
];

const OTHER_COMMIT_FIXTURES: readonly MatrixFixture[] = [
  {
    name: "delete-held",
    operation: "delete-held",
    groups: ["S"],
    setup: created([[NOTE, C1]]),
    setupAfter: (run) => [holdNextDelete(run)],
    action: () => [{ kind: "delete", device: "A", path: path(NOTE) }],
    edits: [C1],
    compare: "paths",
  },
  {
    name: "hold-accept",
    operation: "hold Accept",
    groups: ["S"],
    setup: created([[NOTE, C1]]),
    setupAfter: heldDelete,
    action: () => [{ kind: "owner-action", action: "accept-hold", target: HOLD }],
    edits: [C1],
    compare: "paths",
    unretried: true,
  },
  {
    name: "hold-restore",
    operation: "hold Restore",
    groups: ["S"],
    setup: created([[NOTE, C1]]),
    setupAfter: heldDelete,
    action: () => [{ kind: "owner-action", action: "restore-hold", target: HOLD }],
    edits: [C1],
    compare: "paths",
    unretried: true,
  },
  {
    name: "delete-stale",
    operation: "delete-stale",
    groups: ["S"],
    setup: [...created([[NOTE, C1]]), save("A", NOTE, C2), SETTLE],
    action: (run) => {
      const first = run
        .truth()
        .server.revisions.find((revision) => revision.contentHash === hashOf(C1));
      if (first === undefined) throw new RangeError("no revision holds C1");
      return [
        {
          kind: "server-origin-change",
          change: {
            origin: "web",
            action: "delete",
            vault: SCRIPTED_VAULT,
            path: path(NOTE),
            base: first.revisionId,
          },
        },
      ];
    },
    edits: [C1, C2],
    compare: "paths",
    unretried: true,
  },
  {
    name: "revived",
    operation: "revived",
    groups: ["S"],
    setup: [
      ...created([[NOTE, C1]]),
      { kind: "crash", node: "B" },
      { kind: "delete", device: "A", path: path(NOTE) },
      SETTLE,
      save("B", NOTE, C2),
    ],
    action: () => [{ kind: "restart", node: "B" }],
    edits: [C1, C2],
    compare: "paths",
  },
  {
    name: "adopt-volume",
    operation: "adopt-volume",
    groups: ["B", "S"],
    setup: [
      ...created([[NOTE, C1]]),
      { kind: "crash", node: SERVER_NODE },
      {
        kind: "seed",
        target: { double: "restore-evidence" },
        method: "reportProblem",
        args: ["wrong-volume"],
      },
      { kind: "restart", node: SERVER_NODE },
      { kind: "advance", ms: 5_000 },
    ],
    action: () => [
      { kind: "owner-action", action: "adopt-volume", target: null },
      { kind: "advance", ms: 1_000 },
      { kind: "owner-action", action: "confirm-device-list", target: null },
    ],
    edits: [C1],
    compare: "paths",
  },
];

// Whole-vault restore and undo (V1 to V3).

/** Three files at the restore position, each edited after it. */
const RESTORED_FILES: readonly (readonly [string, Uint8Array, Uint8Array])[] = [
  ["v/a.md", text("a one"), text("a two")],
  ["v/b.md", text("b one"), text("b two")],
  ["v/c.md", text("c one"), text("c two")],
];
/** A file created after the restore position, so a restore lists it (FR-126). */
const LATER_FILE = "v/later.md";
const LATER = text("created after the restore position");
/** A's edit after the restore, which matches neither side, so an undo copies it (FR-128). */
const AFTER_RESTORE = text("a edited after the restore");

/** The sequence of the latest revision holding this content. */
function seqHolding(run: ScriptedRun, content: Uint8Array): number {
  const hash = hashOf(content);
  const seqs = run
    .truth()
    .server.revisions.filter((revision) => revision.contentHash === hash)
    .map((revision) => Number(revision.seq));
  if (seqs.length === 0) throw new RangeError(`no revision holds ${hash}`);
  return Math.max(...seqs);
}

/** The files are created, then each is edited and one more is created after them. */
const RESTORE_SETUP: readonly ScriptedStep[] = [
  ...created(RESTORED_FILES.map(([at, first]) => [at, first] as const)),
  ...RESTORED_FILES.map(([at, , second]) => save("A", at, second)),
  save("A", LATER_FILE, LATER),
  SETTLE,
];

/** The restore position: the create of the last of the restored files. */
function restorePosition(run: ScriptedRun): string {
  const last = RESTORED_FILES[RESTORED_FILES.length - 1];
  if (last === undefined) throw new RangeError("no restored files");
  return `${seqHolding(run, last[1])}`;
}

const RESTORE_EDITS: readonly Uint8Array[] = [
  ...RESTORED_FILES.flatMap(([, first, second]) => [first, second]),
  LATER,
];

/** The ID of the one undo point the server store holds. */
function onlyUndoPoint(run: ScriptedRun): string {
  const points = [...run.serverTables().undoPoints.values()];
  const point = points[0];
  if (points.length !== 1 || point === undefined) {
    throw new RangeError(`expected one undo point, found ${points.length}`);
  }
  return point.undoPointId;
}

/** The whole-vault restore and undo fixtures (section 4, "Whole-vault restore and undo"). */
const VAULT_JOB_FIXTURES: readonly MatrixFixture[] = [
  {
    name: "vault-restore",
    operation: "restore-vault",
    groups: ["V"],
    setup: RESTORE_SETUP,
    action: (run) => [
      { kind: "owner-action", action: "restore-vault", target: restorePosition(run) },
    ],
    edits: RESTORE_EDITS,
    compare: "paths",
    vaultJob: "restore",
  },
  {
    name: "vault-undo",
    operation: "undo-vault-restore",
    groups: ["V"],
    setup: RESTORE_SETUP,
    setupAfter: (run) => [
      { kind: "owner-action", action: "restore-vault", target: restorePosition(run) },
      SETTLE,
      save("A", "v/a.md", AFTER_RESTORE),
      SETTLE,
    ],
    action: (run) => [
      { kind: "owner-action", action: "undo-vault-restore", target: onlyUndoPoint(run) },
    ],
    edits: [...RESTORE_EDITS, AFTER_RESTORE],
    compare: "paths",
    vaultJob: "undo",
  },
];

export const MATRIX_FIXTURES: readonly MatrixFixture[] = [
  ...CORE_FIXTURES,
  ...OTHER_COMMIT_FIXTURES,
  ...VAULT_JOB_FIXTURES,
];

function hashOf(content: Uint8Array): ContentHash {
  return sha256ContentHash(content);
}

// Dry runs.

/** One crash boundary a dry run reached, with its occurrence counted from the arming point. */
export interface MatrixBoundary {
  readonly node: NodeId;
  readonly phase: CrashPhase;
  readonly kind: string;
  /** Counted from 1, per node, phase and kind, from the point a crash would be armed. */
  readonly occurrence: number;
  readonly subject: unknown;
}

/** The durable effects a double can be scripted to crash inside of (run.ts). */
const INSIDE_KINDS: ReadonlySet<string> = new Set([
  "commit",
  "store-content",
  "apply-plain-file",
  "open-upload",
  "put-chunk",
  "device-commit",
  "stage-content",
  "vault-apply",
]);

/** Records every boundary from now on, and an `effect-inside` one for each durable effect. */
function attachProbe(run: ScriptedRun): { readonly boundaries: MatrixBoundary[]; stop(): void } {
  const boundaries: MatrixBoundary[] = [];
  const counts = new Map<string, number>();
  let recording = true;
  const note = (node: NodeId, phase: CrashPhase, kind: string, subject: unknown): void => {
    const key = `${node}\u0000${phase}\u0000${kind}`;
    const occurrence = (counts.get(key) ?? 0) + 1;
    counts.set(key, occurrence);
    boundaries.push({ node, phase, kind, occurrence, subject });
  };
  run.driver.addRandomCrashes({
    id: "crash-matrix-probe",
    decide: (context: CrashContext) => {
      if (!recording) return null;
      note(context.node, context.phase, context.kind, context.subject);
      // A double performs every emitted durable effect, so each is also one inside boundary.
      if (context.phase === "effect-emitted" && INSIDE_KINDS.has(context.kind)) {
        note(context.node, "effect-inside", context.kind, context.subject);
      }
      return null;
    },
  });
  return {
    boundaries,
    stop: () => {
      recording = false;
    },
  };
}

function newRun(fixture: MatrixFixture): ScriptedRun {
  return new ScriptedRun({ ...fixture.options, twin: false });
}

/** The fixture's setup, applied to a fresh run. Returns the operation's steps. */
function prepare(run: ScriptedRun, fixture: MatrixFixture): readonly ScriptedStep[] {
  for (const step of fixture.setup) run.apply(step);
  for (const step of fixture.setupAfter?.(run) ?? []) run.apply(step);
  return fixture.action(run);
}

/** What the run with no crash ends with, for comparing each case. */
interface Baseline {
  readonly end: EndState;
  /** The state before the operation, which an unretried operation may also end in. */
  readonly before: EndState;
  readonly serverCommits: number;
}

/**
 * What a case is compared on: the revisions holding each edit, the live plain files, and the
 * whole-vault jobs the operation started, each with its state and list.
 */
interface EndState {
  readonly revisionsHolding: ReadonlyMap<ContentHash, number>;
  readonly liveFiles: readonly string[];
  readonly jobs: readonly JobOutcome[];
  /**
   * The prefixes torn writes left on devices (the ledger's record). FR-125 keeps each as a conflict
   * copy that the run with no crash never makes, so a live file holding one is not a difference.
   */
  readonly tornPrefixes: ReadonlySet<ContentHash>;
}

/** A whole-vault job: its state and the files it listed for the owner, in order (FR-126, FR-128). */
interface JobOutcome {
  readonly kind: string;
  readonly state: string;
  readonly listed: readonly string[];
}

/** The IDs of the whole-vault jobs the server store holds. */
function jobIds(run: ScriptedRun): ReadonlySet<string> {
  return new Set([...run.serverTables().jobs.values()].map((job) => job.jobId));
}

function endState(
  run: ScriptedRun,
  fixture: MatrixFixture,
  jobsBefore: ReadonlySet<string>,
): EndState {
  return {
    revisionsHolding: revisionCounts(run, fixture),
    liveFiles: liveFiles(run, fixture.compare),
    jobs: [...run.serverTables().jobs.values()]
      .filter((job) => !jobsBefore.has(job.jobId))
      .map((job) => ({
        kind: job.kind,
        state: job.state,
        listed: job.listed.map((entry) => `${entry.fileId} ${entry.reason}`),
      })),
    tornPrefixes: new Set(run.ledger.log.tornWrites.map((torn) => torn.contentHash)),
  };
}

export interface DryRun {
  readonly fixture: MatrixFixture;
  readonly boundaries: readonly MatrixBoundary[];
  readonly result: RunResult;
  readonly baseline: Baseline;
}

/** Runs a fixture with no crash, recording every boundary its operation reaches while it settles. */
export function dryRun(fixture: MatrixFixture): DryRun {
  const run = newRun(fixture);
  const action = prepare(run, fixture);
  const jobsBefore = jobIds(run);
  const before = endState(run, fixture, jobsBefore);
  const probe = attachProbe(run);
  for (const step of action) run.apply(step);
  run.apply(SETTLE);
  probe.stop();
  const result = run.finish();
  const boundaries = probe.boundaries;
  return {
    fixture,
    boundaries,
    result,
    baseline: {
      end: endState(run, fixture, jobsBefore),
      before,
      serverCommits: boundaries.filter(
        (boundary) =>
          boundary.node === SERVER_NODE &&
          boundary.phase === "effect-emitted" &&
          boundary.kind === "commit",
      ).length,
    },
  };
}

function revisionCounts(
  run: ScriptedRun,
  fixture: MatrixFixture,
): ReadonlyMap<ContentHash, number> {
  const revisions = run.truth().server.revisions;
  const counts = new Map<ContentHash, number>();
  for (const edit of fixture.edits) {
    const hash = hashOf(edit);
    counts.set(hash, revisions.filter((revision) => revision.contentHash === hash).length);
  }
  return counts;
}

/**
 * A conflict copy's name carries the copy's revision ID (`notes/a-<22 characters>.md`), drawn at run
 * time, so a crash that makes the copy again names it differently. The path is compared with that ID
 * masked: the copy must still sit beside the same original, holding the same content.
 */
const COPY_ID = /-[A-Za-z0-9_-]{22}(?=(\.[^/.]*)?$)/;

function liveFiles(run: ScriptedRun, compare: MatrixFixture["compare"]): readonly string[] {
  return run
    .truth()
    .server.plainFiles.map((file) => {
      const content = file.kind === "file" ? file.contentHash : "unreadable";
      return compare === "paths" ? `${file.path.replace(COPY_ID, "-<copy>")} ${content}` : content;
    })
    .sort();
}

// Reading boundaries.

type Fields = Record<string, unknown>;

function fieldsOf(value: unknown): Fields {
  return typeof value === "object" && value !== null ? (value as Fields) : {};
}

/** The transaction keys of a server or device commit, apart from the vault and its expectation. */
function transactionKeys(subject: unknown): readonly string[] {
  const transaction = fieldsOf(fieldsOf(subject).transaction);
  return Object.keys(transaction).filter((key) => key !== "vault" && key !== "expect");
}

function entryKind(subject: unknown): string | null {
  const entry = fieldsOf(fieldsOf(fieldsOf(subject).transaction).entry);
  return typeof entry.kind === "string" ? entry.kind : null;
}

function laneOf(subject: unknown): string {
  const lane = fieldsOf(subject).lane;
  return typeof lane === "string" ? lane : "write";
}

/** Where a server `send` goes, and the response kind when it goes to a connection. */
function serverSend(subject: unknown): { readonly to: string; readonly response: string | null } {
  const message = fieldsOf(fieldsOf(subject).message);
  const response = fieldsOf(message.response).kind;
  return {
    to: typeof message.to === "string" ? message.to : "",
    response: typeof response === "string" ? response : null,
  };
}

/** The request kind a device sends. */
function deviceRequest(subject: unknown): string | null {
  const kind = fieldsOf(fieldsOf(subject).request).kind;
  return typeof kind === "string" ? kind : null;
}

/** The request kind of a server `request` input, or the response kind of a device `response`. */
function inputMessage(subject: unknown): string | null {
  const fields = fieldsOf(subject);
  const kind = fieldsOf(fields.body).kind ?? fieldsOf(fields.response).kind;
  return typeof kind === "string" ? kind : null;
}

function vaultIntent(subject: unknown): { readonly action: string; readonly id: string } {
  const intent = fieldsOf(fieldsOf(subject).intent);
  return { action: String(intent.action ?? ""), id: String(intent.intentId ?? "") };
}

function operationOf(subject: unknown): string | null {
  const id = fieldsOf(fieldsOf(subject).query).operationId;
  return typeof id === "string" ? id : null;
}

/** Requests that carry or begin something the server decides and records. */
const DECIDING_REQUESTS: ReadonlySet<string> = new Set([
  "push",
  "offer",
  "cold-start-begin",
  "confirm-held",
  "report",
]);

/** Responses to those requests. */
const DECIDING_RESPONSES: ReadonlySet<string> = new Set([
  "push-result",
  "offer-result",
  "cold-start-begun",
  "held-confirmation",
  "report-accepted",
]);

const TRANSFER_KINDS: ReadonlySet<string> = new Set(["open-upload", "put-chunk"]);

const sameKeys = (keys: readonly string[], wanted: readonly string[]): boolean =>
  keys.length === wanted.length && wanted.every((key) => keys.includes(key));

/** A boundary the classifier named, before it becomes a case. */
export interface LabelledBoundary {
  readonly point: CrashPointId;
  readonly row: MatrixRow;
  readonly boundary: MatrixBoundary;
  readonly note: string;
}

function describe(boundary: MatrixBoundary): string {
  return `${boundary.node} ${boundary.phase} of ${boundary.kind} (#${boundary.occurrence})`;
}

type Add = (point: CrashPointId, row: MatrixRow, boundary: MatrixBoundary, note: string) => void;

/**
 * Names each boundary of a dry run with the catalogue point it is, if any. The rules read only what
 * the effects and inputs themselves carry: transaction keys, lanes, request and response kinds, and
 * the order of boundaries on each node. Only points of the fixture's own groups are kept, and each
 * boundary at most once.
 */
export function classifyBoundaries(
  fixture: MatrixFixture,
  boundaries: readonly MatrixBoundary[],
): readonly LabelledBoundary[] {
  const labelled: LabelledBoundary[] = [];
  const add: Add = (point, row, boundary, note) => {
    labelled.push({ point, row, boundary, note: `${note}: ${describe(boundary)}` });
  };
  classifyServer(fixture, boundaries, add);
  const devices = [...new Set(boundaries.map((boundary) => boundary.node))].filter(
    (node) => node !== SERVER_NODE,
  );
  for (const device of devices) {
    classifyDevice(
      boundaries.filter((boundary) => boundary.node === device),
      add,
    );
  }
  const seen = new Set<string>();
  const groups = new Set<CrashPointGroup>(fixture.groups);
  const points = fixture.points === undefined ? null : new Set<CrashPointId>(fixture.points);
  return labelled.filter((entry) => {
    if (!groups.has(groupOfCase(entry.point, entry.row))) return false;
    if (points !== null && !points.has(entry.point)) return false;
    const { node, phase, kind, occurrence } = entry.boundary;
    const key = `${node}\u0000${phase}\u0000${kind}\u0000${occurrence}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function classifyServer(fixture: MatrixFixture, all: readonly MatrixBoundary[], add: Add): void {
  const server = all.filter((boundary) => boundary.node === SERVER_NODE);
  const holdRow: MatrixRow = fixture.name === "leaving-hold" ? "leaving-hold" : "startup";
  const originFixture = fixture.operation.startsWith("server-origin");
  /** The next write-lane send to a connection or an initiator, from position `from` on. */
  const closing = (from: number): string | null => {
    for (const next of server.slice(from)) {
      if (next.kind !== "send" || next.phase !== "effect-emitted") continue;
      if (laneOf(next.subject) !== "write") continue;
      const { to, response } = serverSend(next.subject);
      if (to === "initiator") return "initiator";
      if (to === "connection") return response;
    }
    return null;
  };
  let startup = false;
  let lastInitiator: string | null = null;
  let lastOperation: string | null = null;
  let operationCommitted = false;
  /** The whole-vault job running: its first commit is durable and its finish is not. */
  let job: JobRead = { kind: "restore", running: false };
  server.forEach((boundary, index) => {
    const { phase, kind, subject } = boundary;
    const lane = laneOf(subject);
    if (phase === "input-received") {
      if (kind === "start") startup = true;
      if (kind === "owner-action" || kind === "server-origin-change") lastInitiator = kind;
      const request = inputMessage(subject) ?? "";
      if (kind === "request" && DECIDING_REQUESTS.has(request)) {
        add("S1-received", "operation", boundary, `request ${request} received`);
      }
      return;
    }
    if (TRANSFER_KINDS.has(kind) && lane !== "write") {
      if (phase === "effect-emitted") add("S1-received", "transfer", boundary, "before its flush");
      if (phase === "effect-performed") {
        add("S2-content-stored", "transfer", boundary, "after its flush");
      }
      return;
    }
    if (lane !== "write") return;
    const closedBy = closing(index);
    const ownerSegment = closedBy === "initiator" && lastInitiator === "owner-action";
    const originSegment = closedBy === "initiator" && lastInitiator === "server-origin-change";
    switch (kind) {
      case "load-boot":
        if (phase === "effect-performed" && startup) {
          add("B1-start-epoch", holdRow, boundary, "startup: the epoch is loaded, nothing after");
        }
        return;
      case "accept-journal":
        if (phase === "effect-performed") {
          startup = true;
          add("S11-owner-committed", "other-server-commit", boundary, "journal accepted");
        }
        return;
      case "adopt-volume":
        if (phase === "effect-performed") {
          // Startup goes on from its step 2 on the adopted volume, so what follows is startup.
          startup = true;
          add("S11-owner-committed", "other-server-commit", boundary, "volume adopted");
        }
        return;
      case "disk-check":
        if (phase === "effect-performed") startup = false;
        return;
      case "read-op-facts": {
        if (phase !== "effect-emitted") return;
        const operation = operationOf(subject);
        if (operationCommitted && operation !== lastOperation) {
          add("S8-between-ops", "multi-operation-push", boundary, "next operation of the push");
        }
        lastOperation = operation;
        return;
      }
      case "store-content":
        if (phase === "effect-performed") add("S2-content-stored", "operation", boundary, "stored");
        return;
      case "bind-lineage":
        if (phase === "effect-performed") {
          add("S10-lineage-issued", "lineage", boundary, "lineage bound, begin not sent");
        }
        return;
      case "apply-plain-file": {
        if (job.running) {
          if (phase === "effect-performed") {
            add(betweenFiles(job), "vault-job", boundary, "a file's plain change applied");
          }
          return;
        }
        if (startup) {
          if (phase === "effect-performed") {
            add("B2-start-pending", holdRow, boundary, "startup: a pending step applied");
          }
          return;
        }
        const row: MatrixRow = ownerSegment || originSegment ? "other-server-commit" : "operation";
        if (phase === "effect-inside") add("S5-plain-partial", row, boundary, "inside a step");
        if (phase === "effect-performed") add("S6-plain-applied", row, boundary, "step applied");
        return;
      }
      case "send": {
        const { to, response } = serverSend(subject);
        if (phase !== "effect-performed" || to !== "connection") return;
        operationCommitted = false;
        lastOperation = null;
        if (DECIDING_RESPONSES.has(response ?? "")) {
          add("S7-sent", "operation", boundary, `result ${response} sent`);
        }
        return;
      }
      case "commit":
        if (transactionKeys(subject).includes("jobs")) {
          const next = classifyJobCommit(boundary, add);
          job = phase === "effect-performed" ? next : { ...job, kind: next.kind };
          return;
        }
        classifyServerCommit(boundary, {
          startup,
          holdRow,
          ownerSegment,
          origin: originSegment || originFixture,
          deciding: DECIDING_RESPONSES.has(closedBy ?? ""),
          add,
        });
        if (phase === "effect-performed" && entryKind(subject) !== null) operationCommitted = true;
        return;
      default:
    }
  });
}

function classifyServerCommit(
  boundary: MatrixBoundary,
  context: {
    readonly startup: boolean;
    readonly holdRow: MatrixRow;
    readonly ownerSegment: boolean;
    readonly origin: boolean;
    readonly deciding: boolean;
    readonly add: Add;
  },
): void {
  const { phase, subject } = boundary;
  const { add, holdRow } = context;
  const keys = transactionKeys(subject);
  const entry = entryKind(subject);
  const performed = phase === "effect-performed";
  if (keys.includes("lineages")) {
    if (performed) add("S10-lineage-issued", "lineage", boundary, "lineage committed");
    return;
  }
  if (entry === "server-disk" || keys.includes("findings")) {
    if (performed) add("B4-start-disk", "startup", boundary, "a disk finding committed");
    return;
  }
  if (sameKeys(keys, ["vaultUpdate"])) {
    if (performed) add("B3-start-gap", holdRow, boundary, "the vault's gap commit");
    return;
  }
  if (context.startup) {
    if (performed) add("B1-start-epoch", holdRow, boundary, "startup: epoch commit");
    return;
  }
  if (context.ownerSegment) {
    if (performed) add("S11-owner-committed", "other-server-commit", boundary, "owner action");
    return;
  }
  if (entry === null && keys.includes("holds")) {
    // `delete-held`: the hold and the operation's record, with no journal entry (FR-038).
    if (phase === "effect-emitted") {
      add("S3-commit-unflushed", "other-server-commit", boundary, "delete-held commit");
    }
    if (performed) add("S4-committed", "other-server-commit", boundary, "delete-held commit");
    return;
  }
  if (entry !== null) {
    const row: MatrixRow = context.origin ? "other-server-commit" : "operation";
    if (phase === "effect-emitted") add("S3-commit-unflushed", row, boundary, `${entry} commit`);
    if (performed) add("S4-committed", row, boundary, `${entry} commit`);
    return;
  }
  if (keys.includes("epochs")) {
    if (performed) add("B1-start-epoch", holdRow, boundary, "epoch commit");
    return;
  }
  if (sameKeys(keys, ["device"]) && context.deciding && performed) {
    add("S9-accepted", "operation", boundary, "request acceptance flushed");
  }
}

/** The job record a whole-vault job's commit writes (data-model 2.16). */
function jobRecord(subject: unknown): Fields {
  const jobs = fieldsOf(fieldsOf(subject).transaction).jobs;
  return Array.isArray(jobs) ? fieldsOf(jobs[0]) : {};
}

/** What the classifier knows of the whole-vault job its boundaries belong to. */
interface JobRead {
  readonly kind: "restore" | "undo";
  readonly running: boolean;
}

/** Between two files of a job: V2 for a restore, V3 for an undo. */
const betweenFiles = (job: JobRead): CrashPointId =>
  job.kind === "undo" ? "V3-between-undo-files" : "V2-between-restore-files";

/**
 * A commit of a whole-vault restore or undo (section 4, "Whole-vault restore and undo"):
 *
 * - the job's first commit: before it flushes (for a restore, before the undo point flushes), and
 *   after it flushes, with no file done (V1 for a restore, V3 for an undo);
 * - each file's commit, after it flushes (V2 or V3), and inside it when an undo's commit also holds
 *   a conflict copy;
 * - the finish commit, before and after it flushes.
 *
 * Returns the job as it stands once this commit is durable.
 */
function classifyJobCommit(boundary: MatrixBoundary, add: Add): JobRead {
  const { phase, subject } = boundary;
  const record = jobRecord(subject);
  const keys = transactionKeys(subject);
  const kind = record.kind === "undo" ? "undo" : "restore";
  const finished = record.state === "finished";
  const first = record.nextFile === null && !finished && entryKind(subject) === null;
  const between = betweenFiles({ kind, running: true });
  if (first) {
    const what = keys.includes("undoPoints") ? "the undo point and restore job" : "the undo job";
    if (phase === "effect-emitted") {
      add("S3-commit-unflushed", "vault-job", boundary, `${what} not flushed`);
    }
    if (phase === "effect-performed") {
      const point: CrashPointId = kind === "undo" ? "V3-between-undo-files" : "V1-undo-point";
      add(point, "vault-job", boundary, `${what} flushed, no file done`);
    }
    return { kind, running: true };
  }
  if (finished) {
    if (phase === "effect-emitted") {
      add("S3-commit-unflushed", "vault-job", boundary, "the finish commit not flushed");
    }
    if (phase === "effect-performed") add(between, "vault-job", boundary, "the finish committed");
    return { kind, running: false };
  }
  const revisions = fieldsOf(fieldsOf(fieldsOf(subject).transaction).entry).revisions;
  const copies = Array.isArray(revisions) && revisions.length > 1;
  if (phase === "effect-inside" && copies && kind === "undo") {
    add("S3-commit-unflushed", "vault-job", boundary, "inside the undo's conflict-copy commit");
  }
  if (phase === "effect-performed") add(between, "vault-job", boundary, "a file's commit flushed");
  return { kind, running: true };
}

function classifyDevice(boundaries: readonly MatrixBoundary[], add: Add): void {
  const coldEnds = coldStartFinishes(boundaries);
  let mode: "idle" | "pull" | "cold" = "idle";
  let appliesSincePage = 0;
  let groupMoves = new Set<string>();
  let manifests = 0;
  let offers = 0;
  let pendingResult = false;
  let pendingOffer = false;
  boundaries.forEach((boundary, index) => {
    const { phase, kind, subject } = boundary;
    if (coldEnds.has(index)) {
      add("C6-before-finish", "cold-start", boundary, "cold start: final step not committed");
    }
    if (phase === "input-received") {
      if (kind !== "response") return;
      switch (inputMessage(subject)) {
        case "push-result":
          pendingResult = true;
          add("D5-received", "device-queue", boundary, "push result received");
          return;
        case "pull-page":
          mode = "pull";
          appliesSincePage = 0;
          groupMoves = new Set();
          return;
        case "cold-start-begun":
          add("C2-begin-received", "cold-start", boundary, "begin response received");
          return;
        case "offer-result":
          pendingOffer = true;
          return;
        default:
          return;
      }
    }
    switch (kind) {
      case "send": {
        const request = deviceRequest(subject);
        if (phase === "effect-emitted") {
          if (request === "push") add("D3-counter", "device-queue", boundary, "push not sent");
          if (request === "cold-start-begin") {
            mode = "cold";
            manifests = 0;
            offers = 0;
            add("C1-id-recorded", "cold-start", boundary, "begin not sent");
          }
          if (request === "manifest") {
            manifests += 1;
            if (manifests > 1) {
              add("C3-mid-manifest", "cold-start", boundary, "between manifest pages");
            }
          }
          if (request === "offer") {
            offers += 1;
            if (offers > 1) add("C4-between-offers", "cold-start", boundary, "between offers");
          }
        }
        if (phase === "effect-performed" && request === "push") {
          add("D4-sent", "device-queue", boundary, "push sent, no response");
        }
        return;
      }
      case "stage-content":
        if (phase === "effect-performed" && nextCommitQueues(boundaries, index)) {
          add("D1-staged", "device-queue", boundary, "bytes staged");
        }
        return;
      case "device-commit": {
        const keys = transactionKeys(subject);
        if (phase === "effect-emitted") {
          if (mode === "pull" && sameKeys(keys, ["state"]) && appliesSincePage > 0) {
            appliesSincePage = 0;
            add("P3-before-cursor", "pull", boundary, "entries applied, cursor not saved");
          }
          return;
        }
        if (phase !== "effect-performed") return;
        if (pendingResult) {
          pendingResult = false;
          add("D6-recorded-result", "device-queue", boundary, "result recorded");
        } else if (pendingOffer) {
          pendingOffer = false;
          add("C5-before-replace", "cold-start", boundary, "offer acknowledged");
        } else if (keys.includes("putQueue") && !keys.includes("state")) {
          add("D2-recorded", "device-queue", boundary, "operation recorded");
        } else if (keys.includes("putQueue")) {
          add("D3-counter", "device-queue", boundary, "counter recorded");
        }
        return;
      }
      case "vault-apply": {
        if (phase === "effect-inside") {
          add("P2-inside-intent", mode === "cold" ? "cold-start" : "pull", boundary, "write");
          return;
        }
        if (phase !== "effect-emitted") return;
        const intent = vaultIntent(subject);
        if (mode === "cold") {
          add("C5-before-replace", "cold-start", boundary, "local file not replaced");
          return;
        }
        if (intent.action === "group-move") {
          if (groupMoves.has(intent.id)) {
            add("P4-between-members", "pull", boundary, "between folder-move members");
          }
          groupMoves.add(intent.id);
          appliesSincePage += 1;
          return;
        }
        if (mode !== "pull") return;
        appliesSincePage += 1;
        if (appliesSincePage > 1) {
          add("P1-between-entries", "pull", boundary, "between entries of a page");
        }
        return;
      }
      default:
    }
  });
}

/** Whether the next device commit after `index` records a queued operation. */
function nextCommitQueues(boundaries: readonly MatrixBoundary[], index: number): boolean {
  const next = boundaries
    .slice(index + 1)
    .find((boundary) => boundary.kind === "device-commit" && boundary.phase === "effect-emitted");
  return next !== undefined && transactionKeys(next.subject).includes("putQueue");
}

/**
 * The positions of the device commits that finish each cold start: those emitted after the cold
 * start's last piece of work and before the first pull that follows it.
 */
function coldStartFinishes(boundaries: readonly MatrixBoundary[]): ReadonlySet<number> {
  const finishes = new Set<number>();
  let begun = false;
  let lastWork = -1;
  boundaries.forEach((boundary, index) => {
    const { phase, kind, subject } = boundary;
    if (kind === "send" && phase === "effect-emitted") {
      const request = deviceRequest(subject);
      if (request === "cold-start-begin") {
        begun = true;
        lastWork = index;
      }
      if (request === "pull" && begun) {
        begun = false;
        for (let at = lastWork + 1; at < index; at += 1) {
          const candidate = boundaries[at];
          if (candidate?.kind === "device-commit" && candidate.phase === "effect-emitted") {
            finishes.add(at);
          }
        }
      }
      return;
    }
    if (!begun) return;
    const work =
      (phase === "input-received" && kind === "response") ||
      (phase === "effect-performed" && (kind === "vault-apply" || kind === "transfer"));
    if (work) lastWork = index;
  });
  return finishes;
}

/**
 * The group a case is filtered by. The extra boundaries of a whole-vault job (before the undo point
 * flushes, inside an undo's conflict-copy commit, the finish commit) borrow S3's name and belong to
 * the job's row, so they run with group V.
 */
function groupOfCase(point: CrashPointId, row: MatrixRow): CrashPointGroup {
  return row === "vault-job" ? "V" : groupOf(point);
}

function groupOf(point: CrashPointId): CrashPointGroup {
  const found = CRASH_POINTS.find((entry) => entry.id === point);
  if (found === undefined) throw new RangeError(`unknown crash point ${point}`);
  return found.group;
}

// Cases.

function crashOf(entry: LabelledBoundary): MatrixCrash {
  const { node, phase, kind, occurrence } = entry.boundary;
  return { point: entry.point, node, at: { phase, kind, occurrence }, note: entry.note };
}

/**
 * How many leading bytes of the new content a torn write leaves. The vault double keeps at least one
 * byte fewer than the content, so the prefix is never the whole file.
 */
export const TORN_PREFIX = 4;

/** P2 inside a local write: a write, or a create, that a torn write can leave half done. */
function tearable(entry: LabelledBoundary): boolean {
  const { boundary } = entry;
  return (
    entry.point === "P2-inside-intent" &&
    boundary.phase === "effect-inside" &&
    boundary.kind === "vault-apply" &&
    vaultIntent(boundary.subject).action === "write"
  );
}

/** The crash cases of one labelled boundary: P2 inside a write runs twice (section 4). */
function crashesOf(entry: LabelledBoundary, tornWrites: boolean): readonly MatrixCrash[] {
  const crash = crashOf(entry);
  if (!tornWrites || !tearable(entry)) return [crash];
  return [
    crash,
    {
      ...crash,
      tornPrefix: TORN_PREFIX,
      note: `${crash.note}, torn: ${TORN_PREFIX} leading bytes of the new content at the path`,
    },
  ];
}

/** Whether a fixture runs the commit recheck row: its operation commits journal entries. */
const rechecks = (fixture: MatrixFixture): boolean =>
  fixture.groups.includes("S") || fixture.vaultJob !== undefined;

/** The first-crash cases and commit rechecks of one fixture's dry run. */
export function casesOf(
  dry: DryRun,
  options: { readonly recheck: boolean; readonly tornWrites?: boolean },
): MatrixCase[] {
  const { fixture } = dry;
  const cases: MatrixCase[] = classifyBoundaries(fixture, dry.boundaries).flatMap((entry) =>
    crashesOf(entry, options.tornWrites ?? true).map((crash) => ({
      fixture: fixture.name,
      operation: fixture.operation,
      row: entry.row,
      crash,
      second: null,
      recheckCommit: null,
    })),
  );
  if (!options.recheck || !rechecks(fixture)) return cases;
  let commit = 0;
  for (const boundary of dry.boundaries) {
    if (boundary.node !== SERVER_NODE || boundary.kind !== "commit") continue;
    if (boundary.phase !== "effect-emitted") continue;
    commit += 1;
    if (entryKind(boundary.subject) === null) continue;
    cases.push({
      fixture: fixture.name,
      operation: fixture.operation,
      row: "commit-recheck",
      crash: null,
      second: null,
      recheckCommit: commit,
    });
  }
  return cases;
}

function armStep(crash: MatrixCrash): ScriptedStep {
  return {
    kind: "arm-crash",
    node: crash.node,
    point: crash.point,
    at: crash.at,
    ...(crash.tornPrefix === undefined ? {} : { tornPrefix: crash.tornPrefix }),
  };
}

/**
 * Records the steps of a crashed node while it recovers: from its restart until it finishes startup
 * or first answers a request (the server), or first sends a request (a device). For the server every
 * effect is a step, so each startup step and each pending plain-file step is one; for a device each
 * durable effect, both inside it and after it.
 */
function attachRecoveryProbe(
  run: ScriptedRun,
  node: NodeId,
): { readonly boundaries: MatrixBoundary[] } {
  const boundaries: MatrixBoundary[] = [];
  const counts = new Map<string, number>();
  let recovering = true;
  /** A local file change in progress, kept as a step only if it changes the vault. */
  let pendingApply: { readonly boundary: MatrixBoundary; readonly before: string } | null = null;
  const push = (boundary: MatrixBoundary): void => {
    // A local file change that finds its expectation unmet writes nothing, as when a torn write is
    // found at restart, so there is nothing to crash inside of: only one that changes files counts.
    if (boundary.kind === "vault-apply" && node !== SERVER_NODE) {
      if (boundary.phase === "effect-inside") {
        pendingApply = { boundary, before: vaultFiles(run, node) };
        return;
      }
      if (pendingApply !== null && vaultFiles(run, node) !== pendingApply.before) {
        boundaries.push(pendingApply.boundary);
      }
      pendingApply = null;
    }
    boundaries.push(boundary);
  };
  const note = (phase: CrashPhase, kind: string, subject: unknown): void => {
    const key = `${phase}\u0000${kind}`;
    const occurrence = (counts.get(key) ?? 0) + 1;
    counts.set(key, occurrence);
    // A transfer step decides nothing, and an idempotent one writes nothing to crash inside of.
    const durable = INSIDE_KINDS.has(kind) && !TRANSFER_KINDS.has(kind);
    const step =
      (phase === "effect-performed" && (node === SERVER_NODE || durable)) ||
      (phase === "effect-inside" && durable);
    if (step && recovering) push({ node, phase, kind, occurrence, subject });
    // The server's startup ends with its disk check; what follows is ordinary serving.
    if (node === SERVER_NODE && kind === "disk-check" && phase === "effect-performed") {
      recovering = false;
    }
  };
  run.driver.addRandomCrashes({
    id: "crash-matrix-recovery-probe",
    decide: (context: CrashContext) => {
      if (context.node !== node) return null;
      note(context.phase, context.kind, context.subject);
      if (context.phase === "effect-emitted" && INSIDE_KINDS.has(context.kind)) {
        note("effect-inside", context.kind, context.subject);
      }
      if (context.kind === "send" && context.phase === "effect-performed") {
        const { to } = serverSend(context.subject);
        if (node !== SERVER_NODE || to === "connection" || to === "initiator") recovering = false;
      }
      return null;
    },
  });
  return { boundaries };
}

/** A device's local files and their contents, as one string to compare. */
function vaultFiles(run: ScriptedRun, node: NodeId): string {
  const device = run.truth().devices.find((entry) => entry.device === node);
  return (device?.files ?? []).map((file) => `${file.path} ${file.contentHash}`).join("|");
}

interface CaseRun {
  readonly outcome: MatrixCaseOutcome;
  readonly reached: readonly CrashPointId[];
  readonly schedule: ScriptedSchedule;
  /** Recovery steps of the crashed node, when they were asked for. */
  readonly recovery: readonly MatrixBoundary[];
}

/** Runs one case: the setup, the crash armed, the operation, then heal, settle and every check. */
export function runMatrixCase(dry: DryRun, matrixCase: MatrixCase): MatrixCaseOutcome {
  return runCase(dry, matrixCase, false).outcome;
}

/** Virtual time a restarted node is given to recover before the heal phase. */
const RECOVERY_MS = 30_000;

const NO_ENTRY = "a commit with no journal entry";

function runCase(dry: DryRun, matrixCase: MatrixCase, wantRecovery: boolean): CaseRun {
  const { fixture, baseline } = dry;
  const problems: string[] = [];
  const run = newRun(fixture);
  let reached: readonly CrashPointId[] = [];
  let recovery: MatrixBoundary[] = [];
  /** The entry kind of the commit a recheck failed, once it has. */
  let rechecked: string | null = null;
  try {
    const action = prepare(run, fixture);
    const jobsBefore = jobIds(run);
    const before = run.driver.reachedCrashPoints.length;
    const answersBefore = run.driver.initiatorAnswers.length;
    const recheck = matrixCase.recheckCommit;
    if (recheck !== null) {
      let seen = 0;
      run.serverStore.failNextCommitPrecondition((transaction) => {
        seen += 1;
        if (seen !== recheck) return false;
        rechecked = transaction.entry?.kind ?? NO_ENTRY;
        return true;
      });
    }
    const { crash, second } = matrixCase;
    if (crash !== null) run.apply(armStep(crash));
    for (const step of action) run.apply(step);
    if (crash !== null) {
      run.apply({ kind: "settle-until", condition: { kind: "node-down", node: crash.node } });
      // The heal phase ends every random-crash source, the probe among them, so the node is
      // restarted here and given time to recover before heal, with a second crash and without. A
      // bounded advance, not a settle: a lost owner action can leave devices waiting until heal.
      if (!run.driver.isUp(crash.node)) {
        if (second !== null) run.apply(armStep(second));
        else if (wantRecovery) recovery = attachRecoveryProbe(run, crash.node).boundaries;
        run.apply({ kind: "restart", node: crash.node });
        run.apply({ kind: "advance", ms: RECOVERY_MS });
      }
    } else {
      run.apply(SETTLE);
    }
    const result = run.finish();
    reached = run.driver.reachedCrashPoints.slice(before);
    for (const violation of result.violations) {
      problems.push(`${violation.invariant} at step ${violation.step}: ${violation.message}`);
    }
    for (const unfired of result.unfiredScript) problems.push(`never fired: ${unfired}`);
    if (recheck !== null && rechecked === null) {
      problems.push(`commit ${recheck} never happened, so the recheck was not exercised`);
    }
    if (rechecked === NO_ENTRY) {
      problems.push(`the recheck failed ${rechecked} instead of an operation's commit`);
    }
    const answeredDone = run.driver.initiatorAnswers
      .slice(answersBefore)
      .some((answer) => fieldsOf(answer.result).kind === "done");
    const end = endState(run, fixture, jobsBefore);
    problems.push(...compareWithBaseline(end, fixture, baseline, answeredDone));
    problems.push(...tornProblems(run, end));
  } catch (cause) {
    problems.push(`the case threw: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  return {
    outcome: { case: matrixCase, passed: problems.length === 0, problems },
    reached,
    schedule: run.schedule(),
    recovery,
  };
}

/**
 * SC-003 and the end state: every edit is held by as many revisions as in the run with no crash, and
 * the live plain files are the same. An unretried operation whose initiator was never answered
 * `done` may instead have left everything as it was before the operation.
 */
function compareWithBaseline(
  end: EndState,
  fixture: MatrixFixture,
  baseline: Baseline,
  answeredDone: boolean,
): string[] {
  if (fixture.vaultJob !== undefined) return compareJob(end, baseline, answeredDone);
  const problems = differences(end, baseline.end);
  if (problems.length === 0) return problems;
  if (
    fixture.unretried === true &&
    !answeredDone &&
    differences(end, baseline.before).length === 0
  ) {
    return [];
  }
  return problems;
}

/**
 * A whole-vault restore or undo (section 4): once the job's first commit is durable, the job must
 * finish with every file's content and path, and its list, equal to the run with no crash. A crash
 * before that commit flushed may lose the owner's action, which nobody retries, and then nothing
 * may have changed (SP-318).
 */
function compareJob(end: EndState, baseline: Baseline, answeredDone: boolean): string[] {
  if (end.jobs.length === 0) {
    const problems = differences(end, baseline.before);
    if (answeredDone) problems.push("the owner was answered done, yet no job was recorded");
    return problems.map((problem) => `no job was recorded, so nothing may change: ${problem}`);
  }
  const problems = differences(end, baseline.end);
  if (end.jobs.length > 1) problems.push(`the action recorded ${end.jobs.length} jobs`);
  const job = end.jobs[0] as JobOutcome;
  const wanted = baseline.end.jobs[0];
  if (job.state !== "finished") problems.push(`the ${job.kind} job ended ${job.state}`);
  if (wanted !== undefined && job.listed.join("|") !== wanted.listed.join("|")) {
    problems.push(
      `the ${job.kind} listed [${job.listed.join(", ")}], the run with no crash listed [${wanted.listed.join(", ")}]`,
    );
  }
  return problems;
}

/** The content hash of a live file as `liveFiles` writes it: the last word. */
const liveHash = (file: string): ContentHash =>
  file.slice(file.lastIndexOf(" ") + 1) as ContentHash;

/**
 * SP-305: the prefix a torn write left is reachable on the server as a conflict copy, and is never
 * the current content of the file the write was for (the path comparison checks the second).
 */
function tornProblems(run: ScriptedRun, end: EndState): string[] {
  const revisions = run.truth().server.revisions;
  return [...end.tornPrefixes]
    .filter((hash) => !revisions.some((revision) => revision.contentHash === hash))
    .map((hash) => `FR-125: the torn prefix ${hash} is not reachable on the server`);
}

function differences(end: EndState, wanted: EndState): string[] {
  const problems: string[] = [];
  for (const [hash, held] of end.revisionsHolding) {
    const expected = wanted.revisionsHolding.get(hash) ?? 0;
    if (held === expected) continue;
    const what = held > expected ? "duplicated" : "lost";
    problems.push(
      `SC-003: an edit was ${what}: ${held} revisions hold ${hash}, the run with no crash has ${expected}`,
    );
  }
  const missing = wanted.liveFiles.filter((file) => !end.liveFiles.includes(file));
  const extra = end.liveFiles.filter(
    (file) => !wanted.liveFiles.includes(file) && !end.tornPrefixes.has(liveHash(file)),
  );
  if (missing.length > 0 || extra.length > 0) {
    problems.push(
      `the server's live files differ from the run with no crash: missing [${missing.join(", ")}], extra [${extra.join(", ")}]`,
    );
  }
  return problems;
}

// The matrix.

/** `MatrixOptions`, plus a fixture list of its own, for tests of the matrix itself. */
export interface MatrixRunOptions extends MatrixOptions {
  /** Fixtures to use instead of `MATRIX_FIXTURES`. */
  readonly fixtureSet?: readonly MatrixFixture[];
}

/**
 * Runs the crash-point matrix (FR-110). With no filter, the run fails if any catalogue ID was never
 * reached. A run filtered by groups, fixtures, points or a case limit checks only what it ran.
 */
export function runCrashMatrix(options: MatrixRunOptions = {}): MatrixResult {
  const groups = options.groups ?? CRASH_POINT_GROUPS;
  const unfiltered =
    options.groups === undefined &&
    options.fixtures === undefined &&
    options.points === undefined &&
    options.maxCasesPerFixture === undefined;
  const wanted = new Set<CrashPointGroup>(groups);
  const points = options.points === undefined ? null : new Set<CrashPointId>(options.points);
  const secondCrash = options.secondCrash ?? true;
  const recheck = options.recheck ?? true;
  const tornWrites = options.tornWrites ?? true;
  const limit = options.maxCasesPerFixture ?? Number.POSITIVE_INFINITY;
  const fixtures = (options.fixtureSet ?? MATRIX_FIXTURES).filter(
    (fixture) =>
      (options.fixtures === undefined || options.fixtures.includes(fixture.name)) &&
      fixture.groups.some((group) => wanted.has(group)),
  );

  const reached = Object.fromEntries(CRASH_POINT_IDS.map((id) => [id, 0])) as Record<
    CrashPointId,
    number
  >;
  const rows: Partial<Record<MatrixRow, number>> = {};
  const failures: MatrixFailure[] = [];
  let count = 0;
  let seconds = 0;
  const record = (run: CaseRun): void => {
    count += 1;
    const { row, second } = run.outcome.case;
    rows[row] = (rows[row] ?? 0) + 1;
    if (second === null) for (const point of run.reached) reached[point] += 1;
    else seconds += 1;
    if (!run.outcome.passed) {
      failures.push({
        case: run.outcome.case,
        problems: run.outcome.problems,
        schedule: run.schedule,
      });
    }
    options.onCase?.(run.outcome);
  };
  /** A commit recheck runs with group S, or with group V for a whole-vault job. */
  const recheckGroup = (matrixCase: MatrixCase): CrashPointGroup =>
    fixtures.find((fixture) => fixture.name === matrixCase.fixture)?.vaultJob === undefined
      ? "S"
      : "V";
  const included = (matrixCase: MatrixCase): boolean => {
    if (matrixCase.crash === null) return wanted.has(recheckGroup(matrixCase)) && points === null;
    const { point } = matrixCase.crash;
    return wanted.has(groupOfCase(point, matrixCase.row)) && (points?.has(point) ?? true);
  };

  for (const fixture of fixtures) {
    const dry = dryRun(fixture);
    if (dry.result.status !== "passed") {
      failures.push(dryRunFailure(fixture, dry.result));
      continue;
    }
    let ran = 0;
    for (const first of casesOf(dry, { recheck, tornWrites }).filter(included)) {
      if (ran >= limit) break;
      ran += 1;
      const run = runCase(dry, first, secondCrash && first.crash !== null);
      record(run);
      const crash = first.crash;
      if (crash === null) continue;
      for (const step of run.recovery) {
        if (ran >= limit) break;
        ran += 1;
        const second: MatrixCrash = {
          point: crash.point,
          node: step.node,
          at: { phase: step.phase, kind: step.kind, occurrence: step.occurrence },
          note: `second crash while recovering from ${crash.point}: ${describe(step)}`,
        };
        record(runCase(dry, { ...first, second }, false));
      }
    }
  }

  const covered = CRASH_POINTS.filter((point) => wanted.has(point.group)).map((point) => point.id);
  const unreached = covered.filter((id) => reached[id] === 0);
  const failed = failures.length > 0 || (unfiltered && unreached.length > 0);
  return {
    status: failed ? "failed" : "passed",
    groups: [...groups],
    unfiltered,
    cases: count,
    secondCrashes: seconds,
    reached,
    unreached,
    rows,
    failures,
  };
}

function dryRunFailure(fixture: MatrixFixture, result: RunResult): MatrixFailure {
  return {
    case: {
      fixture: fixture.name,
      operation: fixture.operation,
      row: "operation",
      crash: null,
      second: null,
      recheckCommit: null,
    },
    problems: [
      "the run with no crash failed",
      ...result.violations.map((violation) => `${violation.invariant}: ${violation.message}`),
      ...result.unfiredScript.map((unfired) => `never fired: ${unfired}`),
    ],
    schedule: result.decisionLog ?? { steps: [] },
  };
}
