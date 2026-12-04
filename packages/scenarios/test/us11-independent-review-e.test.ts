/**
 * User Story 11, part e: scenarios added by the independent review. Serialised writers and checks
 * that the invariants raise no false alarm (T214), crash-safe local writes and waiting group moves
 * (T215), echoes during a user save, hashing the staged bytes and applying a delete entry (T218),
 * and echoes decided from current state and recording order (T224).
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the ghost ledger, the device stores
 * and the messages that really crossed the wire, never what a machine says about itself.
 *
 * How each state is made.
 * - "Races". A's next push is held on the network while B changes F, so B's change commits first.
 *   Every hold is shorter than the 30 s reply timer (FR-145), so no hold makes A retry, except where
 *   a device is wiped while its push is held: the wipe drops what the device had sent.
 * - "Every storage step is delayed" (SP-301, SP-302). The `flush-delay` fault holds every durable
 *   write of the server for a fixed time, so a second input reaches the server while the first is
 *   still being written. "Edit first" lets B's committing push reach the server before the other
 *   input is issued; "the other first" issues it before B's push is sent.
 * - Moments inside a device's own work, such as "after the read and before the staging commit" or
 *   "after the compare and before the removal", are found by letting virtual time pass one
 *   millisecond at a time and reading the ledger or the device store after each step.
 * - Echoes are held, released and lost through the vault double's own script (`holdEchoes`,
 *   `releaseEchoes`, `loseEchoes`), issued as seeding steps of the schedule, so a run replays. The
 *   world has no handle for them. A store commit's failed precondition (SP-315) is scripted the same
 *   way, through the server store double's `failNextCommitPrecondition`.
 * - SP-308's moment "before the write began" is found by stepping until A's store holds the write
 *   intent with `started` still false; A is crashed there and the user's C9 saved while it is down.
 * - A user save "while the device is down" (SP-331) is the vault double's own save, which the ledger
 *   records as the user's; the device sees it when it next reads the file.
 * - SP-313 uses F's path for the spec's `n.md`. B is down while A deletes F and creates G there, so
 *   B's first page after its restart carries both entries.
 * - SP-359's second part makes the late delete echo with B's own removal of g.md for A's delete,
 *   held until the user has recreated g.md with C9: the vault double can hold only the echoes of the
 *   device's own changes, and after the user's own delete B makes no change at g.md.
 * - SP-341's waiting write is a torn write: B sets `started` on its write of C2, goes down, and its
 *   user saves C9, so the write finds C9 on restart and waits for C9's conflict copy (FR-125). In the
 *   first part the swap waits on Y's edit, saved while B is down, and B's push is held while the
 *   server comes back with a new epoch, so B's next request leads to the reconcile. In the second
 *   part A moves F to b.md while B is down, so B's first page after its restart carries the move
 *   while its push of the copy is held. "The write finishes at b.md" is read as data-model 3.6
 *   states it: the move carries the torn bytes and the write's path to b.md at once, and the write
 *   then puts C2 there, so C2 is never written at a.md.
 */
import { type DeviceId, holdIdFromBytes, type VaultPath } from "@obsidockd/protocol";
import {
  flushDelayFault,
  type InvariantId,
  SCRIPTED_VAULT,
  type SeedTarget,
  type SentOperation,
  type TrueRevision,
  type TrueState,
} from "@obsidockd/sim-kernel";
import {
  BASELINE_CONTENT,
  BASELINE_FILE,
  BASELINE_PATH,
  BASELINE_REVISION,
} from "#src/baseline.js";
import { scenario } from "#src/scenario.js";
import {
  type Content,
  contentBytes,
  contentHash,
  deviceCrashed,
  journalHeadReached,
  type MergeScript,
  requestSent,
  type World,
} from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const C3 = "content three";
const C4 = "content four, merged";
const C5 = "content five";
const C6 = "content six";
const C9 = "content nine";
const F: VaultPath = BASELINE_PATH;

/** Long enough for one change of B's, its push and commit, to land first. */
const HELD_MS = 3_000;

// Making changes race.

/** The device's next push is held on the network for this long. */
function holdNextPush(world: World, byMs: number = HELD_MS, device: DeviceId = "A"): void {
  world.network.fault(
    { channel: "request", from: device, to: "server", kind: "push" },
    { kind: "delay", byMs },
  );
}

/** A seeding step of the schedule on one of the run's doubles. */
function seed(world: World, target: SeedTarget, method: string, args: readonly unknown[] = []) {
  world.run.apply({ kind: "seed", target, method, args });
}

function vaultOf(device: DeviceId): SeedTarget {
  return { double: "device-vault", device };
}

/** Lets virtual time pass a millisecond at a time until `done` holds, at most `maxMs`. */
function stepUntil(world: World, done: () => boolean, maxMs = 5_000): boolean {
  for (let ms = 0; ms < maxMs; ms++) {
    if (done()) return true;
    world.advance(1);
  }
  return done();
}

// Reading the ledger and true state.

/** Each operation a device really sent, once, in the order first sent, optionally of one kind. */
function sentBy(world: World, device: DeviceId, kind?: string): SentOperation[] {
  const seen = new Set<string>();
  return world.run.ledger.log.sent.filter((sent) => {
    if (sent.device !== device || (kind !== undefined && sent.kind !== kind)) return false;
    if (seen.has(sent.operationId)) return false;
    seen.add(sent.operationId);
    return true;
  });
}

function firstSent(world: World, device: DeviceId, kind: string): string | undefined {
  return sentBy(world, device, kind)[0]?.operationId;
}

function revisionsOf(truth: TrueState, operation: string | undefined): TrueRevision[] {
  return truth.server.revisions.filter((revision) => revision.operationId === operation);
}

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

function deleteRevisions(truth: TrueState): TrueRevision[] {
  return truth.server.revisions.filter((revision) => revision.state === "deleted");
}

function deviceOf(truth: TrueState, device: DeviceId): TrueState["devices"][number] | undefined {
  return truth.devices.find((candidate) => candidate.device === device);
}

/** The operation records whose outcome is this. */
function recordsWith(truth: TrueState, outcome: string) {
  return truth.server.operationRecords.filter((record) => record.outcome === outcome);
}

/** Every device holds exactly the server's live files, each with its current content. */
function converged(truth: TrueState): boolean {
  const live = liveFiles(truth);
  return truth.devices.every(
    (device) =>
      device.queue.length === 0 &&
      device.files.length === live.length &&
      live.every((revision) =>
        device.files.some(
          (file) => file.path === revision.path && file.contentHash === revision.contentHash,
        ),
      ),
  );
}

function expectConverged(world: World): void {
  world.settle();
  world.expect.that("A and B hold the server's live files and queue nothing", converged);
}

/** The run has found no violation of this invariant so far. */
function expectNoViolation(world: World, invariant: InvariantId): void {
  world.expect.that(`${invariant} reports no violation`, () =>
    world.run.violations.every((violation) => violation.invariant !== invariant),
  );
}

/** The device store's durable snapshot. */
function storeOf(world: World, device: DeviceId) {
  const snapshot = world.run.deviceDoubles(device).store.load();
  return "intents" in snapshot ? snapshot : null;
}

// The merge policy's script.

interface ScriptedMergeOf {
  readonly path: VaultPath;
  readonly base: Content;
  readonly device: Content;
  readonly server: Content;
  readonly merged: Content;
}

function mergeOf(...merges: readonly ScriptedMergeOf[]): MergeScript {
  return {
    merges: merges.map((merge) => ({
      input: {
        path: merge.path,
        base: contentBytes(merge.base),
        device: contentBytes(merge.device),
        server: contentBytes(merge.server),
      },
      result: { kind: "merged", content: contentBytes(merge.merged) },
    })),
  };
}

// T214: invariant false-alarm checks.

/**
 * A's hints are off and its next push is held while B makes `bChanges`, so B's changes commit
 * first and A's `aChange` after them. Returns once A's queue has nothing left to send.
 */
function aCommitsAfterB(
  world: World,
  aChange: () => void,
  bChanges: () => void,
  byMs: number = HELD_MS,
): void {
  world.deviceA.hintChannel("down");
  holdNextPush(world, byMs);
  aChange();
  bChanges();
  world.settle();
}

/** The operation A sent whose recorded outcome is this. */
function aOperationWith(world: World, outcome: string): string | undefined {
  const truth = world.truth();
  return sentBy(world, "A")
    .map((sent) => sent.operationId as string)
    .find((id) =>
      truth.server.operationRecords.some(
        (record) => record.operationId === id && record.outcome === outcome,
      ),
    );
}

scenario(
  "SP-281",
  "B's delete as R2 and A's edit on R1 revived as R3: INV-11 reports no violation",
  (world) => {
    aCommitsAfterB(
      world,
      () => world.deviceA.edit(F, C2),
      () => world.deviceB.remove(F),
    );
    const edit = firstSent(world, "A", "edit");

    world.expect.that("B's delete of F was committed as R2", (truth) => {
      const r2 = historyOf(truth, BASELINE_FILE)[1];
      return r2?.state === "deleted" && r2.ordinal === 2;
    });
    world.expect.that("A's edit names base R1", () =>
      sentBy(world, "A", "edit").some((sent) => sent.base === BASELINE_REVISION),
    );
    world.expect.outcome(edit ?? "O1", "revived");
    world.expect.that("A's edit was revived as R3 holding C2", (truth) => {
      const r3 = historyOf(truth, BASELINE_FILE)[2];
      return (
        edit !== undefined &&
        r3?.operationId === edit &&
        r3.ordinal === 3 &&
        r3.state === "live" &&
        r3.contentHash === contentHash(C2)
      );
    });
    expectConverged(world);
    expectNoViolation(world, "INV-11");
  },
);

scenario(
  "SP-284",
  "B's C3 as R2 and delete as R3, and A's edit on R1 revived as R4: INV-11 reports no violation",
  (world) => {
    aCommitsAfterB(
      world,
      () => world.deviceA.edit(F, C2),
      () => {
        world.deviceB.edit(F, C3);
        world.settleUntil(journalHeadReached(101n));
        world.deviceB.remove(F);
      },
      8_000,
    );
    const revived = aOperationWith(world, "revived");

    world.expect.that("B committed C3 as R2 and deleted F as R3", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      return (
        history[1]?.contentHash === contentHash(C3) &&
        history[1].state === "live" &&
        history[2]?.state === "deleted"
      );
    });
    world.expect.that("A's edit names base R1", () =>
      sentBy(world, "A", "edit").some(
        (sent) => sent.base === BASELINE_REVISION && sent.contentHash === contentHash(C2),
      ),
    );
    world.expect.that("an operation of A's was revived as R4 holding C2", (truth) => {
      const r4 = historyOf(truth, BASELINE_FILE)[3];
      return (
        revived !== undefined &&
        r4?.operationId === revived &&
        r4.state === "live" &&
        r4.contentHash === contentHash(C2)
      );
    });
    expectConverged(world);
    expectNoViolation(world, "INV-11");
  },
);

scenario(
  "SP-287",
  "B's C3 as R2, A's edit on R1 stale, and A's merge on R2 merged as C4: INV-11 reports no violation",
  (world) => {
    holdNextPush(world);
    world.deviceA.edit(F, C2);
    world.deviceB.edit(F, C3);
    world.settle();
    const edit = firstSent(world, "A", "edit");
    const merge = sentBy(world, "A", "merge")[0];

    world.expect.that("B committed C3 as R2", (truth) => {
      const r2 = historyOf(truth, BASELINE_FILE)[1];
      return r2?.contentHash === contentHash(C3) && r2.ordinal === 2;
    });
    world.expect.outcome(edit ?? "O1", "stale");
    world.expect.that("A's merge names base R2", (truth) => {
      const r2 = historyOf(truth, BASELINE_FILE)[1];
      return merge !== undefined && merge.base === r2?.revisionId;
    });
    world.expect.outcome(merge?.operationId ?? "O3", "merged");
    world.expect.serverFile(F).toHold(C4);
    expectConverged(world);
    expectNoViolation(world, "INV-11");
  },
  { world: { merge: mergeOf({ path: F, base: C1, device: C2, server: C3, merged: C4 }) } },
);

scenario(
  "SP-288",
  "B's C3 as R2, A's edit on R1 stale, and A's conflict copy holding C2: INV-11 reports no violation",
  (world) => {
    holdNextPush(world);
    world.deviceA.edit(F, C2);
    world.deviceB.edit(F, C3);
    world.settle();
    const edit = firstSent(world, "A", "edit");
    const copy = firstSent(world, "A", "conflict-copy");

    world.expect.that("B committed C3 as R2", (truth) => {
      const r2 = historyOf(truth, BASELINE_FILE)[1];
      return r2?.contentHash === contentHash(C3) && r2.ordinal === 2;
    });
    world.expect.outcome(edit ?? "O1", "stale");
    world.expect.that("A's conflict-copy operation created a copy file holding C2", (truth) => {
      const created = revisionsOf(truth, copy);
      return (
        copy !== undefined &&
        created.length === 1 &&
        created[0]?.file !== BASELINE_FILE &&
        created[0]?.contentHash === contentHash(C2)
      );
    });
    world.expect.serverFile(F).toHold(C3);
    expectConverged(world);
    expectNoViolation(world, "INV-11");
  },
);

// T214: a delete must name the current base.

scenario(
  "SP-311",
  "a web delete with no base is refused, and one naming R1 after R2 is delete-stale",
  (world) => {
    world.part("no base", (part) => {
      part.serverOriginChange({
        origin: "web",
        action: "delete",
        vault: SCRIPTED_VAULT,
        path: F,
        base: null,
      });
      part.settle();
      const answer = part.run.driver.initiatorAnswers.at(-1)?.result as
        | { readonly kind?: string }
        | undefined;

      part.expect.that(
        "the web delete naming no base is refused",
        () => answer?.kind === "refused",
      );
      part.expect.that(
        "no revision is created",
        (truth) => historyOf(truth, BASELINE_FILE).length === 1,
      );
      part.expect.journal().toHaveLength(1);
      part.expect.serverFile(F).toHold(C1);
      expectConverged(part);
    });
    world.part("stale base", (part) => {
      part.deviceB.edit(F, C2);
      part.settle();
      part.expect.that("B committed C2 as R2", (truth) => {
        const r2 = historyOf(truth, BASELINE_FILE)[1];
        return r2?.contentHash === contentHash(C2) && r2.ordinal === 2;
      });
      part.serverOriginChange({
        origin: "web",
        action: "delete",
        vault: SCRIPTED_VAULT,
        path: F,
        base: BASELINE_REVISION,
      });
      part.settle();

      part.expect.that("the web delete's outcome is delete-stale", (truth) => {
        const answer = part.run.driver.initiatorAnswers.at(-1)?.result as
          | { readonly kind?: string; readonly outcome?: string }
          | undefined;
        return (
          answer?.outcome === "delete-stale" && recordsWith(truth, "delete-stale").length === 1
        );
      });
      part.expect.that("no delete revision exists", (truth) => deleteRevisions(truth).length === 0);
      part.expect.serverFile(F).toHold(C2);
      expectConverged(part);
    });
  },
);

// T214: the server disk's base is the last revision written to the path.

scenario(
  "SP-227",
  "a watcher change while F's plain file still reflects R1 is a conflict copy, and R2 stays current",
  (world) => {
    world.server.failPlainFile();
    world.deviceB.edit(F, C2);
    world.settle();
    const r2 = latestOf(world.truth(), BASELINE_FILE);
    world.expect.that(
      "R2 holding C2 is committed",
      () => r2?.ordinal === 2 && r2.contentHash === contentHash(C2),
    );
    world.expect.plainFile(F).toHold(C1);
    world.server.writePlainFile(F, C9);
    world.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
    world.settle();

    world.expect.that("C9 is committed as a conflict copy of F", (truth) =>
      truth.server.revisions.some(
        (revision) =>
          revision.file !== BASELINE_FILE &&
          revision.contentHash === contentHash(C9) &&
          revision.entryKind === "conflict-copy",
      ),
    );
    world.expect.that("R2 stays F's current revision", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return latest?.revisionId === r2?.revisionId && latest?.state === "live";
    });
    world.expect.serverFile(F).toHold(C2);
    expectConverged(world);
  },
);

// T214: serialised writers.

const HOLD = holdIdFromBytes(new Uint8Array(16).fill(0x4d));
/** Every durable write of the server is held this long, so inputs overlap. */
const STORAGE_HOLD_MS = 300;

const SLOW_STORAGE = {
  world: {
    faults: {
      registrations: [
        flushDelayFault({
          odds: { numerator: 1, denominator: 1 },
          minMs: STORAGE_HOLD_MS,
          maxMs: STORAGE_HOLD_MS,
          nodes: "server",
        }),
      ],
      enabled: ["flush-delay" as const],
    },
  },
};

/** B edits F to C2 and its committing push has reached the server, still being written. */
function bEditReachesServer(world: World): void {
  world.deviceB.edit(F, C2);
  world.settleUntil(requestSent("B", "push", 2));
  // Longer than any network latency and shorter than one storage hold.
  world.advance(60);
}

/** A's delete of F with base R1 is held under HOLD. Returns its operation ID. */
function heldDeleteOfA(world: World): string | undefined {
  world.server.holdDeletesOf(BASELINE_FILE, HOLD);
  world.deviceA.remove(F);
  world.settle();
  const remove = firstSent(world, "A", "delete");
  world.expect.outcome(remove ?? "O1", "delete-held");
  return remove;
}

scenario(
  "SP-301",
  "B's edit and the owner's Accept of a held delete arrive together: F ends live with C2 either way",
  (world) => {
    world.part("edit first", (part) => {
      const remove = heldDeleteOfA(part);
      bEditReachesServer(part);
      part.owner.decide("accept-hold", HOLD);
      part.settle();
      const edit = firstSent(part, "B", "edit");

      part.expect.outcome(edit ?? "O2", "committed");
      part.expect.that("O1 committed R2 holding C2", (truth) => {
        const r2 = historyOf(truth, BASELINE_FILE)[1];
        return edit !== undefined && r2?.operationId === edit && r2.contentHash === contentHash(C2);
      });
      part.expect.that("no delete revision exists", (truth) => deleteRevisions(truth).length === 0);
      part.expect.that("a conflict note naming the hold is journaled", (truth) =>
        truth.server.journal.some(
          (entry) => entry.kind === "conflict-note" && entry.operationId === remove,
        ),
      );
      part.expect.serverFile(F).toHold(C2);
      expectConverged(part);
    });
    world.part("accept first", (part) => {
      heldDeleteOfA(part);
      part.owner.decide("accept-hold", HOLD);
      part.deviceB.edit(F, C2);
      part.settle();
      const edit = firstSent(part, "B", "edit");

      part.expect.that("the delete is committed", (truth) => {
        const r2 = historyOf(truth, BASELINE_FILE)[1];
        return r2?.state === "deleted";
      });
      part.expect.outcome(edit ?? "O2", "revived");
      part.expect.that("O1 revived F with C2", (truth) =>
        revisionsOf(truth, edit).some(
          (revision) => revision.state === "live" && revision.contentHash === contentHash(C2),
        ),
      );
      part.expect.serverFile(F).toHold(C2);
      expectConverged(part);
    });
  },
  SLOW_STORAGE,
);

/** A web UI delete of F naming base R1. */
function webDeleteOnR1(world: World): void {
  world.serverOriginChange({
    origin: "web",
    action: "delete",
    vault: SCRIPTED_VAULT,
    path: F,
    base: BASELINE_REVISION,
  });
}

function webAnswer(world: World): { readonly kind?: string; readonly outcome?: string } {
  return (world.run.driver.initiatorAnswers.at(-1)?.result ?? {}) as {
    readonly kind?: string;
    readonly outcome?: string;
  };
}

scenario(
  "SP-302",
  "B's edit and a web delete on R1 arrive together: F ends live with C2 either way",
  (world) => {
    world.part("edit first", (part) => {
      bEditReachesServer(part);
      webDeleteOnR1(part);
      part.settle();
      const edit = firstSent(part, "B", "edit");

      part.expect.outcome(edit ?? "O1", "committed");
      part.expect.that("O1 committed R2 holding C2", (truth) => {
        const r2 = historyOf(truth, BASELINE_FILE)[1];
        return edit !== undefined && r2?.operationId === edit && r2.contentHash === contentHash(C2);
      });
      part.expect.that(
        "the web delete is delete-stale",
        (truth) =>
          webAnswer(part).outcome === "delete-stale" &&
          recordsWith(truth, "delete-stale").length === 1,
      );
      part.expect.that("no delete revision exists", (truth) => deleteRevisions(truth).length === 0);
      part.expect.serverFile(F).toHold(C2);
      expectConverged(part);
    });
    world.part("delete first", (part) => {
      webDeleteOnR1(part);
      part.deviceB.edit(F, C2);
      part.settle();
      const edit = firstSent(part, "B", "edit");

      part.expect.that("the web delete is committed", (truth) => {
        const r2 = historyOf(truth, BASELINE_FILE)[1];
        return r2?.state === "deleted" && r2.origin === "web";
      });
      part.expect.outcome(edit ?? "O1", "revived");
      part.expect.that("O1 revived F with C2", (truth) =>
        revisionsOf(truth, edit).some(
          (revision) => revision.state === "live" && revision.contentHash === contentHash(C2),
        ),
      );
      part.expect.serverFile(F).toHold(C2);
      expectConverged(part);
    });
  },
  SLOW_STORAGE,
);

scenario(
  "SP-315",
  "a commit of A's edit answered with a failed precondition is decided again and commits once",
  (world) => {
    let failed = 0;
    seed(world, { double: "server-store" }, "failNextCommitPrecondition", [
      (transaction: { readonly entry?: unknown }) => {
        if (transaction.entry === undefined) return false;
        failed += 1;
        return true;
      },
    ]);
    world.deviceA.edit(F, C2);
    world.settle();
    const edit = firstSent(world, "A", "edit");

    world.expect.that(
      "the store answered one commit of O1 with a failed precondition",
      () => failed === 1,
    );
    world.expect.outcome(edit ?? "O1", "committed");
    world.expect.that(
      "O1 created exactly one revision",
      (truth) => revisionsOf(truth, edit).length === 1,
    );
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.head().toBe(101n);
    expectConverged(world);
  },
);

// T214: losable device storage and INV-7.

scenario(
  "SP-329",
  "A's unsent C2, then the user's C3, and A's store destroyed: C3 reaches the server and INV-7 is quiet",
  (world) => {
    holdNextPush(world, 20_000);
    world.deviceA.edit(F, C2);
    world.settleUntil(requestSent("A", "push"));
    world.deviceA.edit(F, C3);
    world.expect.that("A holds C2 unsent", (truth) =>
      (deviceOf(truth, "A")?.queue ?? []).some(
        (item) =>
          item.contentHash === contentHash(C2) || item.deviceVersionHash === contentHash(C2),
      ),
    );
    world.expect.revisionsHolding(C2).toHaveLength(0);
    world.wipeDevice("A");
    world.deviceA.restart();
    world.settle();

    world.expect.that("A completed a cold-start reconcile", (_truth, ledger) =>
      ledger.log.reconcileStarts.some((start) => start.device === "A"),
    );
    world.expect.that("C3 is reachable on the server", (truth) =>
      truth.server.revisions.some((revision) => revision.contentHash === contentHash(C3)),
    );
    world.expect.that("no delete is created", (truth) => deleteRevisions(truth).length === 0);
    expectConverged(world);
    expectNoViolation(world, "INV-7");
  },
);

scenario(
  "SP-338",
  "losing a latest version only in A's store violates INV-7; losing one the user deleted does not",
  (world) => {
    world.part("latest version lost", (part) => {
      part.expect.violation("INV-7");
      holdNextPush(part, 20_000);
      part.deviceA.edit(F, C5);
      part.deviceB.edit(F, C6);
      part.settleUntil(journalHeadReached(101n));
      // The scripted fault: A's file goes with no vault event, so C5 is only in A's store.
      part.deviceA.evict(F);
      part.expect.that("C5 is only in A's device store", (truth) => {
        const a = deviceOf(truth, "A");
        return (
          (a?.staged ?? []).some((staged) => staged.contentHash === contentHash(C5)) &&
          (a?.files ?? []).every((file) => file.contentHash !== contentHash(C5)) &&
          truth.server.revisions.every((revision) => revision.contentHash !== contentHash(C5))
        );
      });
      part.wipeDevice("A");
      part.deviceA.restart();
      part.settle();
      part.expect.that("INV-7 reports a violation", () =>
        part.run.violations.some((violation) => violation.invariant === "INV-7"),
      );
    });
    world.part("deleted by the user", (part) => {
      holdNextPush(part, 20_000);
      part.deviceA.edit(F, C2);
      part.settleUntil(requestSent("A", "push"));
      part.deviceA.remove(F);
      part.expect.deviceFile("A", F).toBeAbsent();
      part.wipeDevice("A");
      part.deviceA.restart();
      part.settle();
      expectConverged(part);
      expectNoViolation(part, "INV-7");
    });
  },
);

// T215: crash-safe local writes.

/** The device's recorded write of `content` to F, or undefined. */
function writeIntentOf(world: World, device: DeviceId, content: Content) {
  return storeOf(world, device)?.intents.find(
    (intent) =>
      intent.action === "write" && intent.path === F && intent.contentHash === contentHash(content),
  );
}

/** Bytes a torn write of C2 leaves behind: its first seven bytes. */
const TORN_PREFIX = 7;
const C2_PREFIX = contentBytes(C2).slice(0, TORN_PREFIX);

scenario(
  "SP-305",
  "a torn write of C2 never becomes F's current revision: B ends with C2 and the prefix is a copy",
  (world) => {
    world.deviceB.crashAt("P2-inside-intent", { tornPrefix: TORN_PREFIX });
    world.deviceA.edit(F, C2);
    world.settleUntil(deviceCrashed("B"));
    world.expect.crashReached("P2-inside-intent");
    world.expect.deviceFile("B", F).toHold(C2_PREFIX);
    world.deviceB.restart();
    world.settle();

    world.expect.that("no revision of F holds the prefix", (truth) =>
      historyOf(truth, BASELINE_FILE).every(
        (revision) => revision.contentHash !== contentHash(C2_PREFIX),
      ),
    );
    world.expect.serverFile(F).toHold(C2);
    world.expect.deviceFile("B", F).toHold(C2);
    world.expect.that("the prefix is reachable only as a conflict copy", (truth) => {
      const holding = truth.server.revisions.filter(
        (revision) => revision.contentHash === contentHash(C2_PREFIX),
      );
      return (
        holding.length > 0 &&
        holding.every(
          (revision) => revision.file !== BASELINE_FILE && revision.entryKind === "conflict-copy",
        )
      );
    });
    expectConverged(world);
  },
);

scenario(
  "SP-308",
  "A recorded the write of R2 holding C2, the user saved C9 before it began: A edits on R1, stale",
  (world) => {
    world.deviceB.edit(F, C2);
    const recorded = stepUntil(world, () => {
      const intent = writeIntentOf(world, "A", C2);
      return intent !== undefined && !intent.started;
    });
    world.expect.that("A recorded its write of R2 holding C2, not started", () => recorded);
    world.expect.deviceFile("A", F).toHold(C1);
    world.deviceA.crash();
    world.deviceA.edit(F, C9);
    world.deviceA.restart();
    world.settleUntil(requestSent("A", "push"));

    world.expect.deviceFile("A", F).toHold(C9);
    world.expect.that(
      "A sent no conflict copy",
      () => sentBy(world, "A", "conflict-copy").length === 0,
    );
    world.settle();
    const edit = sentBy(world, "A", "edit").find(
      (sent) => sent.base === BASELINE_REVISION && sent.contentHash === contentHash(C9),
    );
    world.expect.that("A records C9 as an edit with base R1", () => edit !== undefined);
    world.expect.outcome(edit?.operationId ?? "none", "stale");
    world.expect.that("C2 and C9 both survive on the server", (truth) =>
      [C2, C9].every((content) =>
        truth.server.revisions.some((revision) => revision.contentHash === contentHash(content)),
      ),
    );
    expectConverged(world);
  },
);
const X_PATH = "a/1.md" as VaultPath;
const Y_PATH = "a/2.md" as VaultPath;
const X_CONTENT = "content of x";
const Y_CONTENT = "content of y";

/** A created X at a/1.md and Y at a/2.md, and every device holds both. */
function createXAndY(world: World): void {
  world.deviceA.create(X_PATH, X_CONTENT);
  world.deviceA.create(Y_PATH, Y_CONTENT);
  world.settle();
}

/** While A is down, its user swaps X and Y in one folder move, and A commits it on restart. */
function aSwapsXAndY(world: World): void {
  world.deviceA.crash();
  world.deviceA.scriptFolderMove([
    [X_PATH, Y_PATH],
    [Y_PATH, X_PATH],
  ]);
  world.deviceA.restart();
}

scenario(
  "SP-309",
  "B crashes while applying a committed swap of X and Y, and on restart each holds its own content",
  (world) => {
    createXAndY(world);
    world.deviceB.crashAt("P4-between-members", {
      at: { phase: "effect-emitted", kind: "vault-apply", occurrence: 2 },
    });
    aSwapsXAndY(world);
    world.settleUntil(deviceCrashed("B"));
    world.expect.crashReached("P4-between-members");
    world.expect.that("the folder move swapping X and Y is committed", (truth) =>
      truth.server.journal.some((entry) => entry.kind === "folder-move"),
    );
    world.deviceB.restart();
    world.settle();

    world.expect.deviceFile("B", Y_PATH).toHold(X_CONTENT);
    world.expect.deviceFile("B", X_PATH).toHold(Y_CONTENT);
    world.expect.that("B queues no edit", (truth) =>
      (deviceOf(truth, "B")?.queue ?? []).every((item) => item.kind !== "edit"),
    );
    world.expect.that("B sent no edit", () => sentBy(world, "B", "edit").length === 0);
    expectConverged(world);
  },
);

const G_CONTENT = "content of g";

scenario(
  "SP-313",
  "a late delete event for n.md after G was written there queues no delete, and G stays live",
  (world) => {
    // B is down while A deletes F and creates G at its path, so B pulls both in one page.
    world.deviceB.crash();
    world.deviceA.remove(F);
    world.settle();
    world.deviceA.create(F, G_CONTENT);
    world.settle();
    world.deviceB.restart();
    seed(world, vaultOf("B"), "holdEchoes");
    world.settle();
    world.expect.wire("one page carried the delete of F and the create of G at n.md", (wire) =>
      wire.some(
        (record) =>
          record.event === "response-arrived" &&
          record.device === "B" &&
          record.response.kind === "pull-page" &&
          record.response.entries.some((entry) => entry.kind === "delete") &&
          record.response.entries.some((entry) => entry.kind === "create"),
      ),
    );
    world.expect.deviceFile("B", F).toHold(G_CONTENT);
    seed(world, vaultOf("B"), "releaseEchoes");
    world.settle();

    world.expect.that("B queues no delete", (truth) =>
      (deviceOf(truth, "B")?.queue ?? []).every((item) => item.kind !== "delete"),
    );
    world.expect.that("B sent no delete", () => sentBy(world, "B", "delete").length === 0);
    world.expect.serverFile(F).toHold(G_CONTENT);
    world.expect.deviceFile("B", F).toHold(G_CONTENT);
    expectConverged(world);
  },
);

scenario(
  "SP-331",
  "a started write, a crash, the user's C9, and B's store destroyed: B keeps C9 and offers it",
  (world) => {
    world.deviceA.edit(F, C2);
    const started = stepUntil(world, () => writeIntentOf(world, "B", C2)?.started === true);
    world.expect.that("B set started on its write of C2", () => started);
    world.expect.deviceFile("B", F).toHold(C1);
    world.deviceB.crash();
    world.deviceB.edit(F, C9);
    world.wipeDevice("B");
    world.expect.deviceFile("B", F).toHold(C9);
    const from = world.run.wire.length;
    world.deviceB.restart();
    world.settle();

    world.expect.wire("B's cold-start reconcile offered C9", (wire) =>
      wire.some(
        (record, index) =>
          index >= from &&
          record.event === "request-sent" &&
          record.device === "B" &&
          record.request.kind === "offer" &&
          record.request.offers.some((offer) => offer.content.hash === contentHash(C9)),
      ),
    );
    world.expect.that("C9 reached the server", (truth) =>
      truth.server.revisions.some((revision) => revision.contentHash === contentHash(C9)),
    );
    expectConverged(world);
  },
);

// T215: waiting group moves.

const Y_EDITED = "content of y, edited";

/**
 * X at a/1.md and Y at a/2.md; while B is down, A swaps them in one folder move and then edits F
 * to C2. B's first page after it restarts, carrying both entries, is held on the network, and
 * `beforePage` runs once B has asked for it.
 */
function swapReachesB(world: World, beforePage: () => void = () => {}): void {
  createXAndY(world);
  world.deviceB.crash();
  aSwapsXAndY(world);
  world.settle();
  world.deviceA.edit(F, C2);
  world.settle();
  world.network.fault(
    { channel: "response", from: "server", to: "B", kind: "pull-page" },
    { kind: "delay", byMs: 2_000 },
  );
  world.deviceB.restart();
  world.settleUntil(requestSent("B", "pull"));
  beforePage();
}

/** B's group move of the swap, as its store durably holds it, or undefined. */
function groupOf(world: World, device: DeviceId = "B") {
  return storeOf(world, device)?.intents.find((intent) => intent.action === "group-move");
}

/** The device's local path for a file holding this content, or undefined. */
function pathHolding(world: World, device: DeviceId, content: Content): string | undefined {
  return deviceOf(world.truth(), device)?.files.find(
    (file) => file.contentHash === contentHash(content),
  )?.path;
}

scenario(
  "SP-340",
  "X and Y wait to swap for Y's edit: B sends it, applies F meanwhile, and swaps after the ack",
  (world) => {
    swapReachesB(world, () => world.deviceB.edit(Y_PATH, Y_EDITED));
    const waited = stepUntil(world, () => groupOf(world)?.waiting === true);
    world.expect.that("X and Y wait to swap until Y's edit is acknowledged", () => waited);
    world.expect.that("Y's edit is still queued, unacknowledged", (truth) =>
      (deviceOf(truth, "B")?.queue ?? []).some(
        (item) => item.kind === "edit" && item.contentHash === contentHash(Y_EDITED),
      ),
    );
    const appliedMeanwhile = stepUntil(
      world,
      () => world.run.localBytes("B", F) !== null && pathHolding(world, "B", C2) === F,
    );
    world.expect.that(
      "B applied F's change while the swap still waited",
      () => appliedMeanwhile && groupOf(world)?.waiting === true,
    );
    const acknowledged = stepUntil(world, () =>
      (deviceOf(world.truth(), "B")?.queue ?? []).every((item) => item.kind !== "edit"),
    );
    world.expect.that(
      "when Y's edit was acknowledged, X and Y had not yet swapped",
      () =>
        acknowledged &&
        pathHolding(world, "B", X_CONTENT) === X_PATH &&
        pathHolding(world, "B", Y_EDITED) === Y_PATH,
    );
    world.settle();
    const edit = sentBy(world, "B", "edit").find(
      (sent) => sent.contentHash === contentHash(Y_EDITED),
    );

    world.expect.outcome(edit?.operationId ?? "O3", "committed");
    world.expect.deviceFile("B", Y_PATH).toHold(X_CONTENT);
    world.expect.deviceFile("B", X_PATH).toHold(Y_EDITED);
    world.expect.deviceFile("B", F).toHold(C2);
    expectConverged(world);
  },
);

scenario(
  "SP-332",
  "a failed step of a swap returns X and waits for Y's edit, and X with unsent C5 never moves aside",
  (world) => {
    world.part("Y's step fails", (part) => {
      swapReachesB(part);
      const aside = stepUntil(part, () => {
        const steps = groupOf(part)?.steps ?? [];
        return (
          steps.some((step) => step.fromPath === X_PATH && step.state === "done") &&
          steps.some((step) => step.state === "at-temporary") &&
          part.run.localBytes("B", X_PATH) === null &&
          pathHolding(part, "B", Y_CONTENT) === Y_PATH
        );
      });
      part.expect.that("X is at its temporary path and Y has not moved", () => aside);
      part.deviceB.edit(Y_PATH, Y_EDITED);
      const back = stepUntil(
        part,
        () => groupOf(part)?.waiting === true && pathHolding(part, "B", X_CONTENT) === X_PATH,
      );
      part.expect.that("X returned to its source path a/1.md", () => back);
      const recorded = stepUntil(part, () =>
        part.run.ledger.log.editsRecorded.some(
          (edit) => edit.device === "B" && edit.contentHash === contentHash(Y_EDITED),
        ),
      );
      part.expect.that(
        "Y's edit is recorded while the swap waits",
        () => recorded && groupOf(part)?.waiting === true,
      );
      part.expect.deviceFile("B", Y_PATH).toHold(Y_EDITED);
      const acknowledged = stepUntil(part, () =>
        (deviceOf(part.truth(), "B")?.queue ?? []).every((item) => item.kind !== "edit"),
      );
      part.expect.that(
        "until Y's edit was acknowledged, neither moved again",
        () =>
          acknowledged &&
          pathHolding(part, "B", X_CONTENT) === X_PATH &&
          pathHolding(part, "B", Y_EDITED) === Y_PATH,
      );
      part.settle();
      const edit = sentBy(part, "B", "edit").find(
        (sent) => sent.contentHash === contentHash(Y_EDITED),
      );

      part.expect.outcome(edit?.operationId ?? "O3", "committed");
      part.expect.deviceFile("B", Y_PATH).toHold(X_CONTENT);
      part.expect.deviceFile("B", X_PATH).toHold(Y_EDITED);
      expectConverged(part);
    });
    world.part("X holds unsent C5", (part) => {
      swapReachesB(part, () => part.deviceB.edit(X_PATH, C5));
      const queued = stepUntil(part, () =>
        (deviceOf(part.truth(), "B")?.queue ?? []).some(
          (item) => item.kind === "edit" && item.contentHash === contentHash(C5),
        ),
      );
      part.expect.that("X holds unsent C5", () => queued);
      let movedAside = false;
      let lostC5 = false;
      const acknowledged = stepUntil(part, () => {
        const unsent = (deviceOf(part.truth(), "B")?.queue ?? []).some(
          (item) => item.kind === "edit" && item.contentHash === contentHash(C5),
        );
        if (!unsent) return true;
        const steps = groupOf(part)?.steps ?? [];
        if (steps.some((step) => step.fromPath === X_PATH && step.state !== "pending")) {
          movedAside = true;
        }
        if (part.run.localBytes("B", X_PATH) === null) movedAside = true;
        if (pathHolding(part, "B", C5) !== X_PATH) lostC5 = true;
        return false;
      });
      part.expect.that("B received the page carrying the swap", () =>
        part.run.wire.some(
          (record) =>
            record.event === "response-arrived" &&
            record.device === "B" &&
            record.response.kind === "pull-page" &&
            record.response.entries.some((entry) => entry.kind === "folder-move"),
        ),
      );
      part.expect.that(
        "while C5 was unsent, X never moved to a temporary path",
        () => acknowledged && !movedAside,
      );
      part.expect.that("C5 stayed in X's local file", () => !lostC5);
      part.settle();
      part.expect.deviceFile("B", Y_PATH).toHold(C5);
      part.expect.deviceFile("B", X_PATH).toHold(Y_CONTENT);
      expectConverged(part);
    });
  },
);

// T215: a torn write waiting for its copy.

const B_PATH = "notes/b.md" as VaultPath;

/** The device's `awaitingCopy` write of `content`, wherever it now waits, or undefined. */
function awaitingWriteOf(world: World, device: DeviceId, content: Content) {
  return storeOf(world, device)?.intents.find(
    (intent) =>
      intent.awaitingCopy &&
      intent.action === "write" &&
      intent.contentHash === contentHash(content),
  );
}

/**
 * A edits F to C2 and B sets `started` on its write of C2, then B goes down and its user saves C9
 * at F, so on restart the write finds bytes matching neither side: C9 waits for its conflict copy.
 * `whileDown` runs while B is down.
 */
function tornWriteOfC2(world: World, whileDown: () => void = () => {}): void {
  world.deviceA.edit(F, C2);
  const started = stepUntil(world, () => writeIntentOf(world, "B", C2)?.started === true);
  world.expect.that("B set started on its write of C2", () => started);
  world.deviceB.crash();
  world.deviceB.edit(F, C9);
  whileDown();
}

/** Whether the device sent, from wire index `from` on, an offer of this content. */
function offeredBy(world: World, device: DeviceId, content: Content, from = 0): boolean {
  return world.run.wire.some(
    (record, index) =>
      index >= from &&
      record.event === "request-sent" &&
      record.device === device &&
      record.request.kind === "offer" &&
      record.request.offers.some((offer) => offer.content.hash === contentHash(content)),
  );
}

scenario(
  "SP-341",
  "a reconcile drops both waiting changes and offers C9; a torn write moved to b.md finishes there",
  (world) => {
    world.part("cold-start reconcile", (part) => {
      createXAndY(part);
      tornWriteOfC2(part, () => {
        part.deviceB.edit(Y_PATH, Y_EDITED);
        aSwapsXAndY(part);
        part.settle();
      });
      holdNextPush(part, 20_000, "B");
      part.deviceB.restart();
      const waiting = stepUntil(
        part,
        () =>
          awaitingWriteOf(part, "B", C2) !== undefined &&
          groupOf(part)?.waiting === true &&
          (deviceOf(part.truth(), "B")?.queue ?? []).some(
            (item) => item.kind === "edit" && item.contentHash === contentHash(Y_EDITED),
          ),
      );
      part.expect.that(
        "B's write of C2 waits for the copy of C9 and the swap waits on Y's edit",
        () => waiting,
      );
      const before = deviceOf(part.truth(), "B")?.files.map((f) => [f.path, f.contentHash]);
      const waitingIds = (storeOf(part, "B")?.intents ?? [])
        .filter((intent) => intent.awaitingCopy || intent.waiting)
        .map((intent) => intent.intentId);
      // The server comes back with a new epoch, so B's next request leads to a reconcile.
      part.server.crash();
      part.server.replaceSecret();
      part.server.restart();
      const from = part.run.wire.length;
      part.settleUntil(requestSent("B", "cold-start-begin"));

      part.expect.that("B's local files are unchanged when the reconcile starts", () => {
        const now = deviceOf(part.truth(), "B")?.files.map((f) => [f.path, f.contentHash]);
        return JSON.stringify(now) === JSON.stringify(before);
      });
      part.expect.deviceFile("B", F).toHold(C9);
      part.expect.deviceFile("B", X_PATH).toHold(X_CONTENT);
      part.expect.deviceFile("B", Y_PATH).toHold(Y_EDITED);
      part.expect.that("recording the cold-start ID removed both waiting changes", () =>
        (storeOf(part, "B")?.intents ?? []).every(
          (intent) =>
            !intent.awaitingCopy && !intent.waiting && !waitingIds.includes(intent.intentId),
        ),
      );
      part.settle();
      part.expect.that("neither waiting change is applied afterwards", () =>
        (storeOf(part, "B")?.intents ?? []).every(
          (intent) => !waitingIds.includes(intent.intentId),
        ),
      );
      part.expect.that("B offered C9", () => offeredBy(part, "B", C9, from));
      expectConverged(part);
    });
    world.part("moved while waiting", (part) => {
      tornWriteOfC2(part, () => {
        part.deviceA.move(F, B_PATH);
        part.settle();
      });
      holdNextPush(part, HELD_MS, "B");
      const from = part.run.wire.length;
      part.deviceB.restart();
      let wroteAtA = false;
      const moved = stepUntil(part, () => {
        if (part.run.localBytes("B", F) !== null && pathHolding(part, "B", C2) === F) {
          wroteAtA = true;
        }
        return awaitingWriteOf(part, "B", C2)?.path === B_PATH;
      });
      part.expect.that("the entry moving F to b.md reached B while the write waited", () =>
        part.run.wire.some(
          (record, index) =>
            index >= from &&
            record.event === "response-arrived" &&
            record.device === "B" &&
            record.response.kind === "pull-page" &&
            record.response.entries.some((entry) =>
              entry.revisions.some((revision) => revision.path === B_PATH),
            ),
        ),
      );
      part.expect.that("the copy of C9 is not yet acknowledged", () =>
        (deviceOf(part.truth(), "B")?.queue ?? []).some(
          (item) => item.kind === "conflict-copy" && item.contentHash === contentHash(C9),
        ),
      );
      part.expect.that("B's write of C2 waits at b.md", () => moved);
      const finished = stepUntil(
        part,
        () => {
          if (part.run.localBytes("B", F) !== null && pathHolding(part, "B", C2) === F) {
            wroteAtA = true;
          }
          return awaitingWriteOf(part, "B", C2) === undefined && writeOf(part, C2) === undefined;
        },
        20_000,
      );
      const copy = sentBy(part, "B", "conflict-copy").find(
        (sent) => sent.contentHash === contentHash(C9),
      );
      part.expect.acknowledged(copy?.operationId ?? "none");
      part.expect.that("the write finished at b.md", () => finished);
      part.expect.deviceFile("B", B_PATH).toHold(C2);
      part.expect.deviceFile("B", F).toBeAbsent();
      part.expect.that("the write never put C2 at a.md", () => !wroteAtA);
      part.settle();
      part.expect.deviceFile("B", F).toBeAbsent();
      part.expect.that("C9 survives on the server", (truth) =>
        truth.server.revisions.some((revision) => revision.contentHash === contentHash(C9)),
      );
      expectConverged(part);
    });
  },
);

/** The device B's write of `content`, waiting or not, or undefined. */
function writeOf(world: World, content: Content) {
  return storeOf(world, "B")?.intents.find(
    (intent) => intent.action === "write" && intent.contentHash === contentHash(content),
  );
}

// T218 and T224: echoes during a user save.

/** B holds every echo of its own writes from now on, while user events keep flowing. */
function holdEchoesOf(world: World, device: DeviceId = "B"): void {
  seed(world, vaultOf(device), "holdEchoes");
}

function releaseEchoesOf(world: World, device: DeviceId = "B"): void {
  seed(world, vaultOf(device), "releaseEchoes");
}

/** The device's recorded edits holding this content, from the ledger. */
function editsRecordedOf(world: World, device: DeviceId, content: Content) {
  return world.run.ledger.log.editsRecorded.filter(
    (edit) => edit.device === device && edit.contentHash === contentHash(content),
  );
}

/** A edits F to C2, and B applies R2 with the echo of its write held. Returns R2. */
function bAppliesR2WithEchoHeld(world: World): TrueRevision | undefined {
  holdEchoesOf(world);
  world.deviceA.edit(F, C2);
  world.settle();
  world.expect.deviceFile("B", F).toHold(C2);
  return latestOf(world.truth(), BASELINE_FILE);
}

scenario(
  "SP-343",
  "a user save of C9 while the echo of B's write of R2 is delayed is recorded as an edit on R2",
  (world) => {
    const r2 = bAppliesR2WithEchoHeld(world);
    world.deviceB.edit(F, C9);
    world.settle();
    const edit = sentBy(world, "B", "edit").find((sent) => sent.contentHash === contentHash(C9));

    world.expect.that(
      "the save reached B's sync core",
      () => editsRecordedOf(world, "B", C9).length === 1,
    );
    world.expect.that(
      "B recorded C9 as an edit with base R2",
      () => r2 !== undefined && r2.contentHash === contentHash(C2) && edit?.base === r2.revisionId,
    );
    world.expect.serverFile(F).toHold(C9);
    releaseEchoesOf(world);
    world.settle();
    world.expect.outcome(edit?.operationId ?? "O2", "committed");
    world.expect.serverFile(F).toHold(C9);
    expectConverged(world);
  },
);

scenario(
  "SP-358",
  "C9 and then C2 saved again while the echo of B's write of C2 is delayed: both reach the core",
  (world) => {
    bAppliesR2WithEchoHeld(world);
    world.deviceB.edit(F, C9);
    world.settle();
    world.deviceB.edit(F, C2);
    world.settle();

    world.expect.that(
      "the save of C9 reached B's sync core",
      () => editsRecordedOf(world, "B", C9).length === 1,
    );
    world.expect.that(
      "the second save of C2 reached B's sync core",
      () => editsRecordedOf(world, "B", C2).length === 1,
    );
    world.expect.serverFile(F).toHold(C2);
    releaseEchoesOf(world);
    world.settle();
    world.expect.that("the server ends holding C2 as F's current content", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return (
        latest?.state === "live" && latest.contentHash === contentHash(C2) && latest.ordinal === 4
      );
    });
    expectConverged(world);
  },
);

const G_PATH = "g.md" as VaultPath;

scenario(
  "SP-359",
  "a delete of g.md whose earlier echo was lost reaches the core, and a late delete echo deletes nothing",
  (world) => {
    world.part("the user deletes g.md", (part) => {
      holdEchoesOf(part);
      part.deviceA.create(G_PATH, G_CONTENT);
      part.settle();
      part.expect.deviceFile("B", G_PATH).toHold(G_CONTENT);
      seed(part, vaultOf("B"), "loseEchoes", [G_PATH]);
      const g = liveAt(part.truth(), G_PATH);
      part.expect.that("g.md is bound to live file G on B", (truth) =>
        (deviceOf(truth, "B")?.bindings ?? []).some(
          (binding) => binding.file === g?.file && binding.path === G_PATH,
        ),
      );
      part.deviceB.remove(G_PATH);
      part.settle();
      const remove = sentBy(part, "B", "delete")[0];

      part.expect.that(
        "B queued a delete of G",
        () => remove !== undefined && remove.file === g?.file,
      );
      part.expect.outcome(remove?.operationId ?? "O2", "committed");
      part.expect.serverFile(G_PATH).toBeAbsent();
      releaseEchoesOf(part);
      expectConverged(part);
    });
    world.part("a late delete echo", (part) => {
      part.deviceA.create(G_PATH, G_CONTENT);
      part.settle();
      holdEchoesOf(part);
      part.deviceA.remove(G_PATH);
      part.settle();
      part.expect.deviceFile("B", G_PATH).toBeAbsent();
      part.deviceB.create(G_PATH, C9);
      part.settle();
      const deletesBefore = sentBy(part, "B", "delete").length;
      releaseEchoesOf(part);
      part.settle();

      part.expect.that(
        "B queued no further delete",
        (truth) =>
          sentBy(part, "B", "delete").length === deletesBefore &&
          (deviceOf(truth, "B")?.queue ?? []).every((item) => item.kind !== "delete"),
      );
      part.expect.deviceFile("B", G_PATH).toHold(C9);
      part.expect.serverFile(G_PATH).toHold(C9);
      expectConverged(part);
    });
  },
);

// T218 and T224: hashing the staged bytes and recording order.

/** A has read `content` from F and has not yet staged it. */
function readNotStaged(world: World, content: Content): boolean {
  const { log } = world.run.ledger;
  return (
    log.vaultReads.some(
      (read) => read.device === "A" && read.path === F && read.contentHash === contentHash(content),
    ) &&
    !log.contentStaged.some(
      (staged) => staged.device === "A" && staged.contentHash === contentHash(content),
    )
  );
}

/** Bytes of C2's length that are not C2, as a download body. */
const CORRUPT_C2 = "content tw0";

scenario(
  "SP-352",
  "the staged bytes are the C2 that was read, not the C9 saved meanwhile, and a bad download stages nothing",
  (world) => {
    world.part("a save before the staging commit", (part) => {
      part.deviceA.edit(F, C2);
      const between = stepUntil(part, () => readNotStaged(part, C2));
      part.expect.that("A read C2 from F and has not staged it", () => between);
      part.deviceA.edit(F, C9);
      part.settle();
      const edits = sentBy(part, "A", "edit");
      const c2 = editsRecordedOf(part, "A", C2)[0];
      const c9 = editsRecordedOf(part, "A", C9)[0];

      part.expect.that("A staged C2 under C2's hash", (_truth, ledger) =>
        ledger.log.contentStaged.some(
          (staged) => staged.device === "A" && staged.contentHash === contentHash(C2),
        ),
      );
      part.expect.that("the operation names C2", () => edits[0]?.contentHash === contentHash(C2));
      part.expect.that(
        "C9 is recorded as a later edit",
        () =>
          c2 !== undefined &&
          c9 !== undefined &&
          c9.at > c2.at &&
          edits[1]?.contentHash === contentHash(C9),
      );
      part.expect.that("the server received C2's bytes under C2's hash", (truth) =>
        truth.server.blobs.some(
          (blob) => blob.contentHash === contentHash(C2) && blob.bytesHash === contentHash(C2),
        ),
      );
      part.expect.serverFile(F).toHold(C9);
      expectConverged(part);
    });
    world.part("a download that fails its hash", (part) => {
      part.network.fault(
        { channel: "transfer-response", from: "server", to: "A", kind: "download" },
        {
          kind: "rewrite",
          set: [{ path: ["bytes"], value: Buffer.from(CORRUPT_C2, "utf8").toString("base64") }],
        },
      );
      part.deviceB.edit(F, C2);
      part.settle();

      part.expect.that(
        "A staged nothing from the download that failed its hash",
        (truth, ledger) =>
          ledger.log.contentStaged
            .filter((staged) => staged.device === "A")
            .every((staged) => staged.contentHash !== contentHash(CORRUPT_C2)) &&
          (deviceOf(truth, "A")?.staged ?? []).every(
            (staged) => staged.bytesHash === staged.contentHash,
          ),
      );
      part.expect.deviceFile("A", F).toHold(C2);
      expectConverged(part);
    });
  },
);

scenario(
  "SP-360",
  "C2 then C9 saved while C2's hash runs: C2 is queued first, F is read again after, then C9",
  (world) => {
    world.deviceA.edit(F, C2);
    const hashing = stepUntil(world, () => readNotStaged(world, C2));
    world.expect.that("A read C2 and its hash is still running", () => hashing);
    world.deviceA.edit(F, C9);
    world.settle();
    const { log } = world.run.ledger;
    const c2 = editsRecordedOf(world, "A", C2)[0];
    const c9 = editsRecordedOf(world, "A", C9)[0];
    const readC9 = log.vaultReads.find(
      (read) => read.device === "A" && read.path === F && read.contentHash === contentHash(C9),
    );

    world.expect.that(
      "C2 is queued first",
      () => c2 !== undefined && c9 !== undefined && c2.at < c9.at,
    );
    world.expect.that(
      "A read F again only after C2's queue item committed",
      () => c2 !== undefined && readC9 !== undefined && readC9.at > c2.at,
    );
    world.expect.that("C9 is queued after C2", () => {
      const edits = sentBy(world, "A", "edit");
      return edits[0]?.contentHash === contentHash(C2) && edits[1]?.contentHash === contentHash(C9);
    });
    world.expect.serverFile(F).toHold(C9);
    expectConverged(world);
  },
);

// T218: applying a delete entry.

scenario(
  "SP-353",
  "B removes F for A's delete, but keeps C9 saved after its compare and records it as an edit",
  (world) => {
    world.part("the file holds the base content", (part) => {
      part.deviceA.remove(F);
      part.settle();
      part.expect.that(
        "A's delete of F is committed",
        (truth) => latestOf(truth, BASELINE_FILE)?.state === "deleted",
      );
      part.expect.deviceFile("B", F).toBeAbsent();
      expectConverged(part);
    });
    world.part("a save after the compare", (part) => {
      part.deviceA.remove(F);
      const compared = stepUntil(part, () =>
        (storeOf(part, "B")?.intents ?? []).some(
          (intent) => intent.action === "remove" && intent.path === F,
        ),
      );
      part.expect.that("B compared the file and recorded its removal", () => compared);
      part.expect.deviceFile("B", F).toHold(C1);
      part.deviceB.edit(F, C9);
      part.settle();
      const edit = sentBy(part, "B", "edit").find((sent) => sent.contentHash === contentHash(C9));

      part.expect.deviceFile("B", F).toHold(C9);
      part.expect.that("B recorded C9 as an edit", () => edit !== undefined);
      part.expect.that("C9 is on the server", (truth) =>
        truth.server.revisions.some((revision) => revision.contentHash === contentHash(C9)),
      );
      expectConverged(part);
    });
  },
);
