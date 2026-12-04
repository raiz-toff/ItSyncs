/**
 * User Story 11, third part: whole-vault restore and its undo (T216: SP-259, SP-316 to SP-326,
 * SP-333 to SP-337, SP-339, SP-342, SP-348).
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the server store's durable records
 * (undo points and restore jobs), the answers the owner's actions got and the ledger, never what a
 * machine says about itself.
 *
 * How each state is made.
 * - The owner's actions are `restore-vault` naming a sequence, `undo-vault-restore` and
 *   `delete-undo-point` naming the undo point the store holds. An answer to an owner action is read
 *   from what the server sent its initiator.
 * - Every file change that builds the history is a device's own save, move or delete, committed in
 *   turn, so each one is one journal entry and the spec's sequence numbers can be built exactly when
 *   they are given (SP-259, SP-316). Where the spec names no numbers, the nearest the baseline can
 *   build are used, with the same relations.
 * - A whole-vault restore needs files that exist at the restore position, and the baseline holds only
 *   F at 100. So a scenario needing several restored files creates them first and restores to the
 *   head after those creates.
 * - A restore or undo visits files by file ID, so a crash "after 2 of 5 files" is a crash after the
 *   third flushed commit of the job (the first writes the job), and "F" in SP-319 is the changed file
 *   the job visits last. B's hints are off while it races the restore, so it pushes before it pulls.
 * - SP-324: the devices are down for the 365 days, so the run does not step through a year of polls.
 *
 * Built differently from the spec's wording (reported to the orchestrator):
 * - SP-326: a server restore always puts back the undo points with the journal they were made in, so
 *   the model cannot leave an undo point whose position the history no longer holds. The scenario
 *   seeds that history directly: the store's record of the undo point's position now carries another
 *   check, as the unit test in `server-core/test/vault-undo.test.ts` does.
 */
import type { FileId, VaultPath } from "@obsidockd/protocol";
import type { UndoPoint, VaultRestoreJob } from "@obsidockd/server-core";
import {
  type CrashPointId,
  SCRIPTED_VAULT,
  type TrueJournalEntry,
  type TrueRevision,
  type TrueState,
} from "@obsidockd/sim-kernel";
import { BASELINE_CONTENT, BASELINE_EPOCH, BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { scenario } from "#src/scenario.js";
import {
  contentHash,
  journalHeadReached,
  responseArrived,
  serverCrashed,
  type World,
} from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const C9 = "content nine";
const E1 = BASELINE_EPOCH;
const F: VaultPath = BASELINE_PATH;
const G = "notes/g.md" as VaultPath;
const G_CONTENT = "content of g";
const H = "notes/h.md" as VaultPath;
const H_CONTENT = "content of h";
const X_CONTENT = "content of x";

// The owner's actions and their answers.

interface OwnerAnswer {
  readonly kind: string;
  readonly reason?: string;
  readonly detail?: string;
}

function answerCount(world: World): number {
  return world.run.driver.initiatorAnswers.length;
}

/** The answers the server sent the owner after the first `from`, in order. */
function answersSince(world: World, from: number): OwnerAnswer[] {
  return world.run.driver.initiatorAnswers
    .slice(from)
    .map((answer) => answer.result as unknown as OwnerAnswer);
}

function restoreVault(world: World, seq: bigint): void {
  world.owner.decide("restore-vault", `${seq}`);
}

function undoPoints(world: World): UndoPoint[] {
  return [...world.run.serverTables().undoPoints.values()];
}

function jobs(world: World): VaultRestoreJob[] {
  return [...world.run.serverTables().jobs.values()];
}

function jobOf(world: World, kind: VaultRestoreJob["kind"]): VaultRestoreJob | undefined {
  return jobs(world).find((job) => job.kind === kind);
}

/** The ID of the one undo point the store holds. */
function onlyUndoPoint(world: World): string {
  const points = undoPoints(world);
  if (points.length !== 1) throw new RangeError(`expected one undo point, found ${points.length}`);
  return (points[0] as UndoPoint).undoPointId;
}

/** The owner undoes the restore from its undo point. Returns the undo point's ID. */
function undoRestore(world: World): string {
  const point = onlyUndoPoint(world);
  world.owner.decide("undo-vault-restore", point);
  return point;
}

// Reading true state.

function historyOf(truth: TrueState, file: string): TrueRevision[] {
  return truth.server.revisions
    .filter((revision) => revision.file === file)
    .sort((a, b) => a.ordinal - b.ordinal);
}

function latestOf(truth: TrueState, file: string): TrueRevision | undefined {
  return historyOf(truth, file).at(-1);
}

function liveFiles(truth: TrueState): TrueRevision[] {
  const files = new Set(truth.server.revisions.map((revision) => revision.file as string));
  return [...files]
    .map((file) => latestOf(truth, file))
    .filter((revision): revision is TrueRevision => revision?.state === "live");
}

function liveAt(truth: TrueState, path: string): TrueRevision | undefined {
  return liveFiles(truth).find((revision) => revision.path === path);
}

function fileAt(world: World, path: string): FileId {
  const found = liveAt(world.truth(), path);
  if (found === undefined) throw new RangeError(`no live file at ${path}`);
  return found.file;
}

/** The file's latest revision is live and holds this content at this path. */
function holds(truth: TrueState, file: string, content: string, path: string): boolean {
  const latest = latestOf(truth, file);
  return (
    latest?.state === "live" && latest.contentHash === contentHash(content) && latest.path === path
  );
}

function noDeleteRevision(truth: TrueState): boolean {
  return !truth.server.revisions.some((revision) => revision.state === "deleted");
}

/** The file's revisions written by a restore or an undo after this sequence. */
function restoreRevisionsAfter(truth: TrueState, file: string, seq: bigint): TrueRevision[] {
  return historyOf(truth, file).filter(
    (revision) => revision.origin === "restore" && revision.seq > seq,
  );
}

function sameEntries(a: readonly TrueJournalEntry[], b: readonly TrueJournalEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (entry, i) =>
        entry.seq === b[i]?.seq &&
        entry.check === b[i]?.check &&
        entry.kind === b[i]?.kind &&
        entry.epoch === b[i]?.epoch &&
        entry.operationId === b[i]?.operationId,
    )
  );
}

/** The journal's entries up to and including this sequence. */
function entriesUpTo(truth: TrueState, seq: bigint): TrueJournalEntry[] {
  return truth.server.journal.filter((entry) => entry.seq <= seq);
}

/** Why the job listed this file for the owner, if it did. */
function listedFor(job: VaultRestoreJob | undefined, file: string): string[] {
  return (job?.listed ?? []).filter((l) => l.fileId === file).map((l) => l.reason);
}

/** The live conflict copies of a file, as the store records them. */
function conflictCopiesOf(world: World, file: string): FileId[] {
  return [...world.run.serverTables().files.values()]
    .filter((record) => record.conflictCopyOf?.fileId === file && record.state === "live")
    .map((record) => record.fileId);
}

// Building the history.

/** B saves new content over a file, and the edit commits before anything else happens. */
function bEdits(world: World, path: string, content: string): void {
  world.deviceB.edit(path, content);
  world.settle();
}

/** B edits F with fresh content, one committed entry at a time, until the head reaches `seq`. */
function editFUntil(world: World, seq: bigint): void {
  while (world.run.head() < seq) bEdits(world, F, `F as of ${world.run.head() + 1n}`);
}

/** B creates a file, and the create commits before anything else happens. */
function bCreates(world: World, path: string, content: string): FileId {
  world.deviceB.create(path, content);
  world.settle();
  return fileAt(world, path);
}

scenario(
  "SP-259",
  "a whole-vault restore from head 120 to 100 journals above 120, keeps 100 to 120, and keeps E1",
  (world) => {
    editFUntil(world, 120n);
    const before = world.truth().server.journal;
    restoreVault(world, 100n);
    world.settle();

    world.expect.that(
      "the journal head was 120 when the owner restored to 100",
      () => before.at(-1)?.seq === 120n,
    );
    world.expect.that("the restore's new revisions are journaled above 120", (truth) => {
      const restored = truth.server.revisions.filter((revision) => revision.origin === "restore");
      return restored.length > 0 && restored.every((revision) => revision.seq > 120n);
    });
    world.expect.that("the entries up to 120 are unchanged", (truth) =>
      sameEntries(entriesUpTo(truth, 120n), before),
    );
    world.expect.that(
      "the epoch stays E1, on the server and on every entry",
      (truth) =>
        truth.server.currentEpoch === E1 &&
        truth.server.journal.every((entry) => entry.epoch === E1),
    );
    world.expect.serverFile(F).toHold(C1);
  },
);

scenario(
  "SP-316",
  "G created at 110 stays live and is listed after a restore to 100, and no delete revision exists",
  (world) => {
    editFUntil(world, 109n);
    const g = bCreates(world, G, G_CONTENT);
    const createdAt = latestOf(world.truth(), g)?.seq;
    editFUntil(world, 120n);
    const head = world.run.head();
    restoreVault(world, 100n);
    world.settle();

    world.expect.that(
      "G was created at 110 and the head was 120",
      () => createdAt === 110n && head === 120n,
    );
    world.expect.that("G stays live at its path", (truth) => holds(truth, g, G_CONTENT, G));
    world.expect.that("G is listed for the owner", () =>
      listedFor(jobOf(world, "restore"), g).includes("not-live-at-restore-position"),
    );
    world.expect.that("no delete revision exists", noDeleteRevision);
    world.expect.serverFile(F).toHold(C1);
  },
);

/**
 * G is created at 101, which is the restore position. F is then edited to C2 and G moved to
 * notes/g2.md, and the whole vault is restored to 101, so the restore changes both.
 */
function restoredTwoFiles(world: World): FileId {
  const g = bCreates(world, G, G_CONTENT);
  const position = world.run.head();
  bEdits(world, F, C2);
  world.deviceB.move(G, "notes/g2.md");
  world.settle();
  restoreVault(world, position);
  world.settle();
  return g;
}

scenario(
  "SP-320",
  "an undo returns every changed file's content and path by new revisions, keeps the history and E1",
  (world) => {
    const g = restoredTwoFiles(world);
    const restoredHead = world.run.head();
    const before = world.truth().server.journal;
    undoRestore(world);
    world.settle();
    const changed = [BASELINE_FILE as string, g];

    world.expect.that("the restore had changed F and G", (truth) =>
      changed.every(
        (file) =>
          historyOf(truth, file).filter(
            (revision) => revision.origin === "restore" && revision.seq <= restoredHead,
          ).length === 1,
      ),
    );
    world.expect.that("F holds its undo-point content C2 at its undo-point path", (truth) =>
      holds(truth, BASELINE_FILE, C2, F),
    );
    world.expect.that("G holds its undo-point content at its undo-point path", (truth) =>
      holds(truth, g, G_CONTENT, "notes/g2.md"),
    );
    world.expect.that("each file is returned by one new revision after the restore", (truth) =>
      changed.every((file) => restoreRevisionsAfter(truth, file, restoredHead).length === 1),
    );
    world.expect.that("the earlier entries are unchanged", (truth) =>
      sameEntries(entriesUpTo(truth, restoredHead), before),
    );
    world.expect.that("the epoch stays E1", (truth) => truth.server.currentEpoch === E1);
    world.expect.that("no delete revision exists", noDeleteRevision);
  },
);

scenario(
  "SP-321",
  "H created after a restore finished stays live and is listed after the undo, with no delete revision",
  (world) => {
    restoredTwoFiles(world);
    const h = bCreates(world, H, H_CONTENT);
    undoRestore(world);
    world.settle();

    world.expect.that("H stays live at its path", (truth) => holds(truth, h, H_CONTENT, H));
    world.expect.that("H is listed for the owner", () =>
      listedFor(jobOf(world, "undo"), h).includes("not-live-at-undo-point"),
    );
    world.expect.that("no delete revision exists", noDeleteRevision);
    world.expect.serverFile(F).toHold(C2);
  },
);

/**
 * F holds C2 at 101 and is restored to C1 from 100. B then edits F to C9, so at the undo F's
 * content matches neither its undo-point content nor its content at the restore position. Returns
 * the head before the undo.
 */
function editedAfterRestore(world: World): bigint {
  bEdits(world, F, C2);
  restoreVault(world, 100n);
  world.settle();
  bEdits(world, F, C9);
  const editedHead = world.run.head();
  undoRestore(world);
  world.settle();
  return editedHead;
}

/** F's revision the undo wrote, and the latest revision of F's live conflict copy holding C9. */
function undoAndCopy(
  world: World,
  truth: TrueState,
  after: bigint,
): { readonly undo: TrueRevision | undefined; readonly copy: TrueRevision | undefined } {
  const undo = restoreRevisionsAfter(truth, BASELINE_FILE, after)[0];
  const copy = conflictCopiesOf(world, BASELINE_FILE)
    .map((file) => latestOf(truth, file))
    .find((revision) => revision?.contentHash === contentHash(C9));
  return { undo, copy };
}

scenario(
  "SP-322",
  "B's edit to C9 after the restore: the undo returns F and keeps C9 as a copy in the same step",
  (world) => {
    const after = editedAfterRestore(world);

    world.expect.that("F holds its undo-point content C2 at its path", (truth) =>
      holds(truth, BASELINE_FILE, C2, F),
    );
    world.expect.that(
      "C9 is reachable as a live conflict copy of F",
      (truth) => undoAndCopy(world, truth, after).copy?.state === "live",
    );
    world.expect.that("the copy and F's undo revision were committed in one entry", (truth) => {
      const { undo, copy } = undoAndCopy(world, truth, after);
      return undo !== undefined && copy !== undefined && undo.seq === copy.seq;
    });
  },
);

scenario(
  "SP-339",
  "an undo's copy and F's undo revision in one commit carry different operation IDs, and INV-5 holds",
  (world) => {
    const after = editedAfterRestore(world);
    const violations = world.run.violations;

    world.expect.that("the undo kept C9 as a copy in the same commit as F's revision", (truth) => {
      const { undo, copy } = undoAndCopy(world, truth, after);
      return undo !== undefined && copy !== undefined && undo.seq === copy.seq;
    });
    world.expect.that("the copy and F's undo revision carry different operation IDs", (truth) => {
      const { undo, copy } = undoAndCopy(world, truth, after);
      return undo !== undefined && copy !== undefined && undo.operationId !== copy.operationId;
    });
    world.expect.that("the kernel's invariant checks have reported no INV-5 violation", () =>
      violations.every((violation) => violation.invariant !== "INV-5"),
    );
  },
);

scenario(
  "SP-333",
  "X at a/x.md before folder a/ became b/: the restore puts X at a/x.md, and the undo at b/x.md",
  (world) => {
    const x = bCreates(world, "a/x.md", X_CONTENT);
    const position = world.run.head();
    world.deviceB.moveFolder("a", "b");
    world.settle();
    const renamed = latestOf(world.truth(), x);
    restoreVault(world, position);
    world.settle();
    const restored = latestOf(world.truth(), x);
    undoRestore(world);
    world.settle();

    world.expect.that(
      "the folder rename moved X to b/x.md with no content change",
      () => renamed?.path === "b/x.md" && renamed.contentHash === contentHash(X_CONTENT),
    );
    world.expect.that(
      "the restore put X at a/x.md",
      () => restored?.path === "a/x.md" && restored.origin === "restore",
    );
    world.expect.that("the undo put X at b/x.md", (truth) => holds(truth, x, X_CONTENT, "b/x.md"));
  },
);

scenario(
  "SP-334",
  "the restore did not change G and B then edited G to C9: after the undo G holds C9 and has no copy",
  (world) => {
    const g = bCreates(world, G, G_CONTENT);
    const position = world.run.head();
    bEdits(world, F, C2);
    restoreVault(world, position);
    world.settle();
    const restoredG = historyOf(world.truth(), g).filter((r) => r.origin === "restore");
    bEdits(world, G, C9);
    undoRestore(world);
    world.settle();

    world.expect.that("the restore did not change G", () => restoredG.length === 0);
    world.expect.that("G still holds C9", (truth) => holds(truth, g, C9, G));
    world.expect.that(
      "no conflict copy of G exists",
      () => conflictCopiesOf(world, g).length === 0,
    );
    world.expect.serverFile(F).toHold(C2);
  },
);

scenario(
  "SP-337",
  "F changed by the restore, edited back to its undo-point content and deleted: the undo brings it back",
  (world) => {
    bEdits(world, F, C2);
    restoreVault(world, 100n);
    world.settle();
    bEdits(world, F, C2);
    world.deviceB.remove(F);
    world.settle();
    const deleted = latestOf(world.truth(), BASELINE_FILE);
    undoRestore(world);
    world.settle();

    world.expect.that("F was deleted before the undo", () => deleted?.state === "deleted");
    world.expect.that("F is live with its undo-point content C2 at its path", (truth) =>
      holds(truth, BASELINE_FILE, C2, F),
    );
  },
);

scenario(
  "SP-342",
  "the restore moved X to a/x.md and the owner moved it to c/x.md: the undo keeps it there and lists it",
  (world) => {
    const x = bCreates(world, "a/x.md", X_CONTENT);
    const position = world.run.head();
    world.deviceB.move("a/x.md", "b/x.md");
    world.settle();
    restoreVault(world, position);
    world.settle();
    const restored = latestOf(world.truth(), x);
    world.serverOriginChange(
      {
        origin: "web",
        action: "move",
        vault: SCRIPTED_VAULT,
        path: "a/x.md" as VaultPath,
        base: restored?.revisionId ?? null,
      },
      { toPath: "c/x.md" as VaultPath },
    );
    world.settle();
    const moved = latestOf(world.truth(), x);
    undoRestore(world);
    world.settle();

    world.expect.that(
      "the restore moved X to a/x.md, and the owner then moved it to c/x.md",
      () =>
        restored?.path === "a/x.md" && restored.origin === "restore" && moved?.path === "c/x.md",
    );
    world.expect.that("X stays at c/x.md", (truth) => holds(truth, x, X_CONTENT, "c/x.md"));
    world.expect.that("X is listed for the owner", () =>
      listedFor(jobOf(world, "undo"), x).includes("path-not-restored"),
    );
    world.expect.that(
      "the undo created no revision of X",
      (truth) => latestOf(truth, x)?.revisionId === moved?.revisionId,
    );
  },
);

// Crashes in the middle of a job.

/** The server crashes after this many flushed commits from now: the job's first writes the job. */
function crashAfterCommits(world: World, point: CrashPointId, commits: number): void {
  world.server.crashAt(point, {
    at: { phase: "effect-performed", kind: "commit", occurrence: commits },
  });
}

/** Lets the run go on until the server has crashed at its armed point, then restarts it. */
function crashThenRestart(world: World): void {
  world.settleUntil(serverCrashed());
  world.server.restart();
  world.settle();
}

interface FiveFiles {
  readonly files: readonly FileId[];
  /** The restore position, where every file holds its "one" content. */
  readonly position: bigint;
}

/**
 * F and four files B creates exist at the restore position, and B then edits each of the five, so a
 * restore to that position changes exactly these five files.
 */
function fiveChangedFiles(world: World): FiveFiles {
  const paths = ["notes/p.md", "notes/q.md", "notes/r.md", "notes/s.md"];
  const files = [BASELINE_FILE, ...paths.map((path) => bCreates(world, path, `${path} one`))];
  const position = world.run.head();
  for (const path of [F, ...paths]) bEdits(world, path, `${path} two`);
  return { files, position };
}

function contentAtPosition(path: string): string {
  return path === F ? C1 : `${path} one`;
}

scenario(
  "SP-317",
  "a restore of 5 changed files that crashed after 2 finishes at restart with one revision each",
  (world) => {
    const { files, position } = fiveChangedFiles(world);
    const before = world.run.head();
    const paths = files.map((file) => latestOf(world.truth(), file)?.path ?? "");
    crashAfterCommits(world, "V2-between-restore-files", 3);
    restoreVault(world, position);
    world.settleUntil(serverCrashed());
    const atCrash = world.truth();
    const pointAtCrash = undoPoints(world);
    world.server.restart();
    world.settle();

    world.expect.crashReached("V2-between-restore-files");
    world.expect.that(
      "the server crashed after restoring 2 of the 5 files",
      () =>
        files.filter((file) => restoreRevisionsAfter(atCrash, file, before).length === 1).length ===
        2,
    );
    world.expect.that("the restore finished", () => jobOf(world, "restore")?.state === "finished");
    world.expect.that("each of the 5 files has exactly one restore revision", (truth) =>
      files.every((file) => restoreRevisionsAfter(truth, file, before).length === 1),
    );
    world.expect.that("each of the 5 files holds its content at the restore position", (truth) =>
      files.every((file, i) =>
        holds(truth, file, contentAtPosition(paths[i] as string), paths[i] as string),
      ),
    );
    world.expect.that("the undo point still describes the state before the restore", () => {
      const points = undoPoints(world);
      return (
        points.length === 1 &&
        pointAtCrash.length === 1 &&
        points[0]?.undoPointId === pointAtCrash[0]?.undoPointId &&
        points[0]?.position.seq === before &&
        points[0]?.position.check === pointAtCrash[0]?.position.check
      );
    });
  },
);

scenario(
  "SP-318",
  "a crash before the undo point flushed restores nothing; a crash after it finishes the restore",
  (world) => {
    world.part("before the undo point flushed", (part) => {
      bEdits(part, F, C2);
      const before = part.run.head();
      part.server.crashAt("S3-commit-unflushed");
      restoreVault(part, 100n);
      crashThenRestart(part);

      part.expect.crashReached("S3-commit-unflushed");
      part.expect.that("no undo point exists", () => undoPoints(part).length === 0);
      part.expect.that("no file has been restored", (truth) =>
        truth.server.revisions.every((revision) => revision.origin !== "restore"),
      );
      part.expect.that("no restore job exists", () => jobs(part).length === 0);
      part.expect.head().toBe(before);
      part.expect.serverFile(F).toHold(C2);
    });
    world.part("after the undo point flushed", (part) => {
      bEdits(part, F, C2);
      const before = part.run.head();
      crashAfterCommits(part, "V1-undo-point", 1);
      restoreVault(part, 100n);
      part.settleUntil(serverCrashed());
      const pointsAtCrash = undoPoints(part).length;
      const restoredAtCrash = part
        .truth()
        .server.revisions.filter((revision) => revision.origin === "restore").length;
      part.server.restart();
      part.settle();

      part.expect.crashReached("V1-undo-point");
      part.expect.that(
        "the crash came after the undo point flushed and before any file was restored",
        () => pointsAtCrash === 1 && restoredAtCrash === 0,
      );
      part.expect.that(
        "the undo point exists",
        () => undoPoints(part).length === 1 && undoPoints(part)[0]?.position.seq === before,
      );
      part.expect.that("the restore finishes", () => jobOf(part, "restore")?.state === "finished");
      part.expect.serverFile(F).toHold(C1);
    });
  },
);

scenario(
  "SP-323",
  "an undo of 5 changed files that crashed after 2 finishes at restart with one undo revision each",
  (world) => {
    const { files, position } = fiveChangedFiles(world);
    restoreVault(world, position);
    world.settle();
    const restoredHead = world.run.head();
    const paths = files.map((file) => latestOf(world.truth(), file)?.path ?? "");
    crashAfterCommits(world, "V3-between-undo-files", 3);
    undoRestore(world);
    world.settleUntil(serverCrashed());
    const atCrash = world.truth();
    world.server.restart();
    world.settle();

    world.expect.crashReached("V3-between-undo-files");
    world.expect.that(
      "the restore had changed all 5 files",
      (truth) =>
        files.filter(
          (file) =>
            historyOf(truth, file).filter(
              (revision) => revision.origin === "restore" && revision.seq <= restoredHead,
            ).length === 1,
        ).length === 5,
    );
    world.expect.that(
      "the server crashed after undoing 2 of the 5 files",
      () =>
        files.filter((file) => restoreRevisionsAfter(atCrash, file, restoredHead).length === 1)
          .length === 2,
    );
    world.expect.that("the undo finished", () => jobOf(world, "undo")?.state === "finished");
    world.expect.that("each of the 5 files has exactly one undo revision", (truth) =>
      files.every((file) => restoreRevisionsAfter(truth, file, restoredHead).length === 1),
    );
    world.expect.that("each of the 5 files holds its undo-point content", (truth) =>
      files.every((file, i) => holds(truth, file, `${paths[i]} two`, paths[i] as string)),
    );
  },
);

/** What a finished restore left: each file's content and path, and the whole list for the owner. */
interface RestoreResult {
  readonly files: ReadonlyMap<string, string>;
  readonly listed: readonly string[];
}

function restoreResult(world: World): RestoreResult {
  const files = new Map<string, string>();
  for (const revision of liveFiles(world.truth())) {
    files.set(revision.file, `${revision.path} ${revision.contentHash}`);
  }
  const listed = (jobOf(world, "restore")?.listed ?? []).map((l) => `${l.fileId} ${l.reason}`);
  return { files, listed };
}

function sameResult(a: RestoreResult | null, b: RestoreResult): boolean {
  return (
    a !== null &&
    a.files.size === b.files.size &&
    [...a.files].every(([file, state]) => b.files.get(file) === state) &&
    a.listed.length === b.listed.length &&
    a.listed.every((entry, i) => b.listed[i] === entry)
  );
}

/**
 * Two files B creates exist at the restore position. Two more, G and another, are created after it,
 * so the restore lists both, and then F and the first two are edited. G is the listed file the
 * restore visits first, so another file always follows it. Returns G and the restore position.
 */
function listedLater(world: World): { readonly g: FileId; readonly position: bigint } {
  bCreates(world, "notes/k.md", "k one");
  bCreates(world, "notes/m.md", "m one");
  const position = world.run.head();
  const later = [bCreates(world, G, G_CONTENT), bCreates(world, H, H_CONTENT)].sort();
  bEdits(world, F, C2);
  bEdits(world, "notes/k.md", "k two");
  bEdits(world, "notes/m.md", "m two");
  return { g: later[0] as FileId, position };
}

/** The files the restore visits, in its order: every live file, by file ID. */
function visitOrder(world: World): string[] {
  return liveFiles(world.truth())
    .map((revision) => revision.file as string)
    .sort();
}

scenario(
  "SP-336",
  "a restore that listed G and crashed before its next file keeps G listed and matches a run with no crash",
  (world) => {
    let uncrashed: RestoreResult | null = null;
    world.part("no crash", (part) => {
      const { g, position } = listedLater(part);
      restoreVault(part, position);
      part.settle();
      uncrashed = restoreResult(part);

      part.expect.that("the restore finished and listed G", () =>
        listedFor(jobOf(part, "restore"), g).includes("not-live-at-restore-position"),
      );
    });
    world.part("a crash after G was listed", (part) => {
      const { g, position } = listedLater(part);
      const order = visitOrder(part);
      const index = order.indexOf(g);
      const next = order[index + 1];
      // The job's own commit, then one commit per file up to and including G's.
      crashAfterCommits(part, "V2-between-restore-files", index + 2);
      restoreVault(part, position);
      part.settleUntil(serverCrashed());
      const listedAtCrash = listedFor(jobOf(part, "restore"), g);
      const nextVisitedAtCrash =
        listedFor(jobOf(part, "restore"), next ?? "").length > 0 ||
        part.truth().server.revisions.some((r) => r.file === next && r.origin === "restore");
      part.server.restart();
      part.settle();

      part.expect.crashReached("V2-between-restore-files");
      part.expect.that(
        "the restore had listed G and crashed before its next file",
        () =>
          listedAtCrash.includes("not-live-at-restore-position") &&
          next !== undefined &&
          !nextVisitedAtCrash,
      );
      part.expect.that("the restore finished and G is still listed, once", () => {
        const job = jobOf(part, "restore");
        const reasons = listedFor(job, g);
        return (
          job?.state === "finished" &&
          reasons.length === 1 &&
          reasons[0] === "not-live-at-restore-position"
        );
      });
      part.expect.that(
        "every file's content and path and the whole list equal those of the run with no crash",
        () => sameResult(uncrashed, restoreResult(part)),
      );
    });
  },
);

scenario(
  "SP-335",
  "deleting the undo point of an undo that has finished 2 of 5 files is refused, and the undo finishes",
  (world) => {
    const { files, position } = fiveChangedFiles(world);
    restoreVault(world, position);
    world.settle();
    const restoredHead = world.run.head();
    const paths = files.map((file) => latestOf(world.truth(), file)?.path ?? "");
    const point = undoRestore(world);
    world.settleUntil(journalHeadReached(restoredHead + 2n));
    const undoneAtRequest = files.filter(
      (file) => restoreRevisionsAfter(world.truth(), file, restoredHead).length === 1,
    ).length;
    const from = answerCount(world);
    world.owner.decide("delete-undo-point", point);
    world.settle();
    const undo = jobOf(world, "undo");

    world.expect.that("the undo had finished 2 of the 5 files", () => undoneAtRequest === 2);
    world.expect.that("the request to delete the undo point is refused", () =>
      answersSince(world, from).some(
        (answer) =>
          answer.kind === "refused" &&
          answer.reason === "undo-point-in-use" &&
          answer.detail === undo?.jobId,
      ),
    );
    world.expect.that(
      "the undo point stays, and with it the protection of what it needs",
      () => undoPoints(world).length === 1 && undoPoints(world)[0]?.undoPointId === point,
    );
    world.expect.that("the undo finishes", () => undo?.state === "finished");
    world.expect.that("each of the 5 files holds its undo-point content", (truth) =>
      files.every((file, i) => holds(truth, file, `${paths[i]} two`, paths[i] as string)),
    );
  },
);

// An edit that races a running restore.

const C5 = "content five";

scenario(
  "SP-319",
  "B's edit of F acknowledged as R5 before the running restore reaches F stays current, and the restored content is a copy",
  (world) => {
    const names = ["b", "c", "d", "e", "g", "h", "i", "j", "k", "m", "n"];
    const paths = names.map((name) => `notes/${name}.md`);
    for (const path of paths) bCreates(world, path, `${path} one`);
    const position = world.run.head();
    for (const path of [F, ...paths]) bEdits(world, path, `${path} two`);
    // "F" is the changed file the restore visits last, so the restore reaches it last.
    const last = visitOrder(world).at(-1) as FileId;
    const path = latestOf(world.truth(), last)?.path as string;
    const atPosition = contentAtPosition(path);
    // B saves C5, and the server asks for its bytes. The owner restores then, so B uploads them and
    // pushes again while the restore is running, well before it reaches F. B's hints are off, so
    // the restored entries do not send B pulling before it has pushed (FR-057).
    world.deviceB.hintChannel("down");
    world.deviceB.edit(path, C5);
    world.settleUntil(responseArrived("B", "push-result"));
    restoreVault(world, position);
    world.settle();
    world.deviceB.hintChannel("up");
    world.settle();
    const point = undoPoints(world)[0];
    const r5 = historyOf(world.truth(), last).find(
      (revision) => revision.contentHash === contentHash(C5),
    );
    const copyOfLast = (truth: TrueState) =>
      conflictCopiesOf(world, last)
        .map((file) => latestOf(truth, file))
        .find((revision) => revision?.contentHash === contentHash(atPosition));

    world.expect.that(
      "B's edit committed as R5 after the restore's undo point, while the restore was running",
      () =>
        r5 !== undefined &&
        point !== undefined &&
        r5.seq > point.position.seq &&
        jobOf(world, "restore") !== undefined,
    );
    world.expect.acknowledged(r5?.operationId ?? "R5");
    world.expect.that("the restore reached F only after R5", (truth) => {
      const copy = copyOfLast(truth);
      return r5 !== undefined && copy !== undefined && copy.seq > r5.seq;
    });
    world.expect.that(
      "R5 stays F's current revision",
      (truth) => r5 !== undefined && latestOf(truth, last)?.revisionId === r5.revisionId,
    );
    world.expect.that(
      "the restored content is a live conflict copy of F",
      (truth) => copyOfLast(truth)?.state === "live",
    );
    world.expect.that("the restore finished", () => jobOf(world, "restore")?.state === "finished");
  },
);

// Retention and undo points.

/** One day of server time. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** The store still holds this content, readable and intact. */
function contentHeld(truth: TrueState, content: string): boolean {
  const hash = contentHash(content);
  return truth.server.blobs.some(
    (blob) => blob.contentHash === hash && blob.readable && blob.bytesHash === hash,
  );
}

/**
 * F held C2 at 101 and is restored to C1 from 100, so the undo point at 101 needs F's revision
 * holding C2, which nothing else keeps once F holds C1. Retention tracks C2 as a base revision's
 * content at 101, so a floor past 101 lets it go unless the undo point protects it.
 */
function undoPointOnlyKeepsC2(world: World): string {
  bEdits(world, F, C2);
  restoreVault(world, 100n);
  world.settle();
  world.server.retainAsBase(C2, 101n);
  return onlyUndoPoint(world);
}

scenario(
  "SP-324",
  "past the floor, at the quota and 365 days on, the undo point's revisions stay readable and the undo succeeds",
  (world) => {
    const point = undoPointOnlyKeepsC2(world);
    const pointAt = undoPoints(world)[0]?.position.seq ?? 0n;
    const floor = world.run.head();
    world.server.runRetention(floor);
    world.server.setQuota(1);
    // The devices are down for the year, so the run need not step through a year of their polls.
    world.deviceA.crash();
    world.deviceB.crash();
    world.advance(365 * DAY_MS);
    world.deviceA.restart();
    world.deviceB.restart();
    world.server.runRetention();
    const readable = contentHeld(world.truth(), C2);
    const kept = undoPoints(world).map((p) => p.undoPointId);
    undoRestore(world);
    world.settle();

    world.expect.that("the retention floor passed the undo point", () => floor > pointAt);
    world.expect.that(
      "every revision the undo point needs can still be read",
      () => readable && kept.length === 1 && kept[0] === point,
    );
    world.expect.ownerAlerted("quota");
    world.expect.that("the undo succeeded", () => jobOf(world, "undo")?.state === "finished");
    world.expect.serverFile(F).toHold(C2);
  },
);

scenario(
  "SP-325",
  "deleting an undo point changes no file, adds no entry, ends its protection, and a later undo is refused",
  (world) => {
    const point = undoPointOnlyKeepsC2(world);
    const floor = world.run.head();
    world.server.runRetention(floor);
    const protectedBefore = contentHeld(world.truth(), C2);
    const journal = world.truth().server.journal;
    const live = liveFiles(world.truth()).map((revision) => revision.revisionId);
    const from = answerCount(world);
    world.owner.decide("delete-undo-point", point);
    world.settle();
    const deleted = answersSince(world, from);
    const afterDelete = world.truth();
    world.server.runRetention();
    const releasedAfter = !contentHeld(world.truth(), C2);
    const fromUndo = answerCount(world);
    world.owner.decide("undo-vault-restore", point);
    world.settle();

    world.expect.that("the owner's delete is done", () => deleted[0]?.kind === "done");
    world.expect.that("no live file changed", () => {
      const now = liveFiles(afterDelete).map((revision) => revision.revisionId);
      return now.length === live.length && now.every((id) => live.includes(id));
    });
    world.expect.that("no delete revision exists", () => noDeleteRevision(afterDelete));
    world.expect.that("no journal entry was created", () =>
      sameEntries(afterDelete.server.journal, journal),
    );
    world.expect.that("the undo point is gone", () => undoPoints(world).length === 0);
    world.expect.that(
      "its retention protection ended: C2 outlived a retention run before, and not after",
      () => protectedBefore && releasedAfter,
    );
    world.expect.that("a later undo from it is refused", () =>
      answersSince(world, fromUndo).some((answer) => answer.kind === "refused"),
    );
    world.expect.that("the refused undo created no revision", (truth) =>
      truth.server.revisions.every((revision) => revision.seq <= floor),
    );
    world.expect.serverFile(F).toHold(C1);
  },
);

scenario(
  "SP-348",
  "content retention removed keeps F's content and lists F, every other file is restored, and the job finishes",
  (world) => {
    const g = bCreates(world, G, G_CONTENT);
    const position = world.run.head();
    bEdits(world, F, C2);
    bEdits(world, G, "content of g, two");
    world.server.retainAsBase(C1, 100n);
    world.server.runRetention(world.run.head());
    const removed = !contentHeld(world.truth(), C1);
    restoreVault(world, position);
    world.settle();

    world.expect.that(
      "retention had removed the content F held at the restore position",
      () => removed,
    );
    world.expect.that("F keeps its current content", (truth) => holds(truth, BASELINE_FILE, C2, F));
    world.expect.that("F is listed for the owner with the reason", () =>
      listedFor(jobOf(world, "restore"), BASELINE_FILE).includes("content-not-held"),
    );
    world.expect.that("every other file is restored", (truth) => holds(truth, g, G_CONTENT, G));
    world.expect.that(
      "the restore job finished",
      () => jobOf(world, "restore")?.state === "finished",
    );
  },
);

/**
 * The model cannot replace the history at an undo point's position while keeping the undo point: a
 * server restore puts back the undo points with the journal they were made in. So the history the
 * restore leaves is seeded as the store's own record of that position, now carrying another check,
 * exactly as a restored journal that differs there would hold it.
 */
scenario(
  "SP-326",
  "an undo point whose position is no longer in the history is refused with the reason, makes nothing, and stays",
  (world) => {
    bEdits(world, F, C2);
    restoreVault(world, 100n);
    world.settle();
    const point = undoPoints(world)[0] as UndoPoint;
    const head = world.run.head();
    const other = [...world.run.serverTables().positions.values()].find(
      (record) => record.seq === head,
    );
    world.run.seedServerCommit({
      vault: SCRIPTED_VAULT,
      expect: { head: head as never, files: [] },
      position: { vaultId: SCRIPTED_VAULT, seq: point.position.seq, check: other?.check as never },
    });
    const revisions = world.truth().server.revisions.length;
    const from = answerCount(world);
    world.owner.decide("undo-vault-restore", point.undoPointId);
    world.settle();

    world.expect.that(
      "the undo point's position is no longer in the current history",
      () =>
        other !== undefined &&
        other.check !== point.position.check &&
        [...world.run.serverTables().positions.values()].some(
          (record) => record.seq === point.position.seq && record.check !== point.position.check,
        ),
    );
    world.expect.that("the undo is refused, saying why", () =>
      answersSince(world, from).some(
        (answer) => answer.kind === "refused" && answer.reason === "not-in-history",
      ),
    );
    world.expect.that(
      "no revision is created",
      (truth) => truth.server.revisions.length === revisions,
    );
    world.expect.that("no undo job exists", () => jobOf(world, "undo") === undefined);
    world.expect.that("the undo point stays", () =>
      undoPoints(world).some((p) => p.undoPointId === point.undoPointId),
    );
  },
);
