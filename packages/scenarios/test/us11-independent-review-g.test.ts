/**
 * User Story 11, part G: scenarios added by the independent review. Temporary moves, user deletes
 * during a move, deleting a queued create, and events and pull entries during a recording (T226),
 * and plain-file release, missing files, held findings beside a missing file, and displaced bytes
 * (T227). To be folded into `us11-independent-review.test.ts`.
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the ghost ledger, the device stores
 * and the messages that really crossed the wire, never what a machine says about itself.
 *
 * How each state is made.
 * - "A is hashing C2". The user saves C2 and the run advances one virtual millisecond at a time
 *   until A's recording job has read C2 and waits for its hash (`untilHashing`). This reads the
 *   device machine's state only to stop at the right instant, never to assert anything.
 * - "Offline" and "while the create is queued". A's next push is held on the network, so what the
 *   user does meanwhile is recorded behind the operation in flight (FR-026). Every hold is shorter
 *   than the 30 s reply timer (FR-145), so no hold makes A retry.
 * - "An entry arrives while A is hashing". B commits C3 as R2 while A's hints are off, and the run
 *   stops at head 101, before any periodic pull of A's. A's pull page is then held on the network
 *   for a few milliseconds, chosen so it reaches A after the user's second action and while the
 *   recording is still open. `entryDuringRecording` checks that this really happened, and the
 *   scenario asserts it.
 * - "B has recorded a move (or a folder-move step) and not yet applied it", "a member has landed".
 *   The run advances one millisecond at a time until B's durable store and vault show that state
 *   (`untilIntent`), and the user acts then.
 * - SP-388's entry that changes both F's path and content is the owner's restore of R1 after A
 *   edited F to C2 and moved it to `notes/b.md`: B applies one write that moves F back to
 *   `notes/a.md` with C1.
 * - SP-368 needs an earlier revision's content that differs from the plain file left by the crash,
 *   so A first commits C2, and the commit left unapplied (the spec's R2) holds C3 at 102. The old
 *   copy written to F's path is C1, R1's content (the spec's C0).
 * - SP-381's "A can report synced": the last status A reported to its user (`report-status`) is
 *   `synced`.
 * - SP-387's held finding: F's plain file changes while the server is down, and the guard script
 *   holds the disk-change batch at the next start (`holdDiskChanges`).
 * - SP-367: A commits a swap of a/1.md and a/2.md as one folder move, so B moves one member
 *   through its temporary path. In the second part the user edits the other member at its source
 *   while the first is at its temporary path, so the other member's step waits and the first moves
 *   back to its source; the user then deletes it there.
 * - SP-385: no merge is scripted, so the merge policy answers "conflict" for C2 and C3 on base C1
 *   and the stale round makes a conflict copy holding C2, as the reworded sentence says.
 *
 * Not here (reported to the orchestrator):
 * - SP-371: the World now lands H9 inside the step (`landEditAfterCheck`). The step puts H9 back
 *   (FR-142's other branch) and stays pending, and the disk check then commits H9 as a conflict copy
 *   of F, before and after a crash, with no disk finding record. The sentence names the "kept as a
 *   disk finding" branch, so it waits for the owner's wording.
 * - SP-376: applying H1 after the disk moved on to H2 fails INV-2 G5 (the ledger explains a
 *   "use the disk version" revision only by the latest disk change at the path, while FR-139
 *   commits the content recorded when the finding was made), and no World route preserves H2 while
 *   it stays on disk: the guard script holds H2 too, an unheld H2 becomes F's current revision,
 *   and a restored old copy is put back at once.
 *
 * Operation labels. `O1`, `O2` in the spec name A's operations in the order A makes them, while the
 * ledger numbers every device's operations together. So these scenarios find A's operations by kind
 * in what A really sent (`sentBy`), and name them in each assertion's description.
 */
import type { DeviceState } from "@obsidockd/device-core";
import type {
  DeviceId,
  GroupMoveStep,
  OperationResult,
  VaultIntent,
  VaultPath,
} from "@obsidockd/protocol";
import {
  SCRIPTED_VAULT,
  type SentOperation,
  type TrueRevision,
  type TrueState,
  type WireRecord,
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
  contentHash,
  journalHeadReached,
  requestSent,
  responseSent,
  type World,
} from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const C3 = "content three";
const F: VaultPath = BASELINE_PATH;
const B_PATH = "notes/b.md" as VaultPath;
const N = "n.md" as VaultPath;

/** Long enough for everything the user does meanwhile to be recorded, and below FR-145's 30 s. */
const HELD_MS = 3_000;

// Driving the run.

/** The device's next push is held on the network for this long. */
function holdNextPush(world: World, byMs: number = HELD_MS, device: DeviceId = "A"): void {
  world.network.fault(
    { channel: "request", from: device, to: "server", kind: "push" },
    { kind: "delay", byMs },
  );
}

function machineState(world: World, device: DeviceId): DeviceState {
  return world.run.driver.stateOf(device) as DeviceState;
}

/**
 * Advances one millisecond at a time until the device's recording job has read this content and
 * waits for its hash. Throws if it never gets there, so a scenario never runs on a wrong setup.
 */
function untilHashing(world: World, device: DeviceId, content: Content): void {
  const want = contentHash(content);
  for (let ms = 0; ms < 500; ms += 1) {
    const job = machineState(world, device).job;
    if (job?.kind === "record" && job.stage === "hash" && job.plan !== undefined) {
      const bytes = job.bytes;
      if (contentHash(bytes) === want) return;
    }
    world.advance(1);
  }
  throw new Error(`device ${device} never started hashing ${want}`);
}

// Reading the wire.

type Arrived = Extract<WireRecord, { event: "response-arrived" }>;

function pushResults(response: unknown): readonly OperationResult[] {
  const value = response as { kind?: string; results?: OperationResult[] };
  return value.kind === "push-result" ? (value.results ?? []) : [];
}

/** Every result of this operation that reached the device, in arrival order. */
function resultsOf(
  world: World,
  device: DeviceId,
  operation: string | undefined,
): OperationResult[] {
  return world.run.wire
    .filter((record): record is Arrived => record.event === "response-arrived")
    .filter((record) => record.device === device)
    .flatMap((record) => pushResults(record.response))
    .filter((result) => result.operationId === operation);
}

/** The wire index of the first push from the device carrying an operation of this kind. */
function firstPushOf(world: World, device: DeviceId, kind: string): number {
  return world.run.wire.findIndex(
    (record) =>
      record.event === "request-sent" &&
      record.device === device &&
      record.request.kind === "push" &&
      record.request.operations.some((operation) => operation.kind === kind),
  );
}

/** The wire index of the first decided result of the operation reaching the device. */
function decidedAt(world: World, device: DeviceId, operation: string | undefined): number {
  return world.run.wire.findIndex(
    (record) =>
      record.event === "response-arrived" &&
      record.device === device &&
      pushResults(record.response).some(
        (result) =>
          result.operationId === operation &&
          result.outcome !== "content-missing" &&
          result.outcome !== "retry-later",
      ),
  );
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

/** The revisions an operation's commit created. */
function revisionsOf(truth: TrueState, operation: string | undefined): TrueRevision[] {
  return truth.server.revisions.filter((revision) => revision.operationId === operation);
}

/** A file's revisions, oldest first. */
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

function deviceOf(truth: TrueState, device: DeviceId): TrueState["devices"][number] | undefined {
  return truth.devices.find((candidate) => candidate.device === device);
}

function itemsOf(truth: TrueState, device: DeviceId, kind: string) {
  return (deviceOf(truth, device)?.items ?? []).filter((item) => item.kind === kind);
}

/** The order in which the device's queue items were committed, as the ledger saw them. */
function queuedKinds(world: World, device: DeviceId): string[] {
  return sentBy(world, device).map((sent) => sent.kind);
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

// T226: events during a recording.

scenario(
  "SP-373",
  "a delete while C2 is hashing queues the edit first, then the delete, and F ends deleted with C2",
  (world) => {
    world.deviceA.edit(F, C2);
    untilHashing(world, "A", C2);
    world.deviceA.remove(F);
    world.settle();
    const edit = sentBy(world, "A", "edit")[0];
    const remove = sentBy(world, "A", "delete")[0];

    world.expect.that(
      "A queued the edit holding C2 first and the delete after it",
      () =>
        edit?.contentHash === contentHash(C2) &&
        remove?.file === BASELINE_FILE &&
        queuedKinds(world, "A").join(",") === "edit,delete",
    );
    world.expect.outcome(edit?.operationId ?? "O1", "committed");
    world.expect.outcome(remove?.operationId ?? "O2", "committed");
    world.expect.that("F ends deleted with C2 in its history", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      return (
        history.at(-1)?.state === "deleted" &&
        history.some(
          (revision) => revision.state === "live" && revision.contentHash === contentHash(C2),
        )
      );
    });
    world.expect.serverFile(F).toBeAbsent();
    expectConverged(world);
  },
);

scenario(
  "SP-374",
  "a rename while C2 is hashing queues the edit first, then the move, and F ends at notes/b.md with C2",
  (world) => {
    world.deviceA.edit(F, C2);
    untilHashing(world, "A", C2);
    world.deviceA.move(F, B_PATH);
    world.settle();
    const edit = sentBy(world, "A", "edit")[0];
    const move = sentBy(world, "A", "move")[0];

    world.expect.that(
      "A queued the edit holding C2 first and the move after it",
      () =>
        edit?.contentHash === contentHash(C2) &&
        move?.file === BASELINE_FILE &&
        queuedKinds(world, "A").join(",") === "edit,move",
    );
    world.expect.outcome(edit?.operationId ?? "O1", "committed");
    world.expect.outcome(move?.operationId ?? "O2", "committed");
    world.expect.that("F ends live at notes/b.md holding C2", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return (
        latest?.state === "live" && latest.path === B_PATH && latest.contentHash === contentHash(C2)
      );
    });
    world.expect.serverFile(B_PATH).toHold(C2);
    world.expect.serverFile(F).toBeAbsent();
    expectConverged(world);
  },
);

scenario(
  "SP-375",
  "a delete while C2 is hashing, lost to a crash, becomes a missing item and sends no delete",
  (world) => {
    world.deviceA.edit(F, C2);
    untilHashing(world, "A", C2);
    world.deviceA.remove(F);
    world.deviceA.crash();
    world.deviceA.restart();
    world.settle();

    world.expect.deviceFile("A", F).toBeAbsent();
    world.expect.that("A reports a missing item for F", (truth) =>
      itemsOf(truth, "A", "missing").some((item) => item.file === BASELINE_FILE),
    );
    world.expect.that("A sent no delete", () => sentBy(world, "A", "delete").length === 0);
    world.expect.that("F stays live on the server", (truth) => liveAt(truth, F) !== undefined);
  },
);

scenario(
  "SP-386",
  "a save deleted before A reads its bytes records no change and queues the delete",
  (world) => {
    world.deviceA.edit(F, C2);
    world.deviceA.remove(F);
    world.settle();

    world.expect.that("A recorded no edit", () => sentBy(world, "A", "edit").length === 0);
    world.expect.that(
      "A queued only the delete of F",
      () => queuedKinds(world, "A").join(",") === "delete",
    );
    world.expect.revisionsHolding(C2).toHaveLength(0);
    world.expect.that(
      "F ends deleted on the server",
      (truth) => latestOf(truth, BASELINE_FILE)?.state === "deleted",
    );
    expectConverged(world);
  },
);

// T226: deleting a queued create.

/** A's next push is held; A records `record`, and once that push is on the wire the user acts. */
function whileQueued(world: World, record: () => void, then: () => void): void {
  holdNextPush(world);
  record();
  world.settleUntil(requestSent("A", "push"));
  then();
}

scenario(
  "SP-372",
  "deleting a queued create: content-missing first, then the create commits and a delete names its revision",
  (world) => {
    whileQueued(
      world,
      () => world.deviceA.create(N, C2),
      () => world.deviceA.remove(N),
    );
    world.settle();
    const create = sentBy(world, "A", "create")[0];
    const remove = sentBy(world, "A", "delete")[0];
    const results = resultsOf(world, "A", create?.operationId);

    world.expect.that(
      "O1's first outcome is content-missing",
      () => results[0]?.outcome === "content-missing",
    );
    world.expect.wire("the delete was pushed only after O1's commit reached A", () => {
      const committed = decidedAt(world, "A", create?.operationId);
      return committed >= 0 && firstPushOf(world, "A", "delete") > committed;
    });
    world.expect.outcome(create?.operationId ?? "O1", "committed");
    world.expect.that("A's delete names O1's revision as its base", (truth) => {
      const made = revisionsOf(truth, create?.operationId)[0];
      return made !== undefined && remove?.base === made.revisionId;
    });
    world.expect.outcome(remove?.operationId ?? "O2", "committed");
    world.expect.that("the created file ends deleted on the server", (truth) => {
      const made = revisionsOf(truth, create?.operationId)[0];
      return made !== undefined && latestOf(truth, made.file)?.state === "deleted";
    });
    world.expect.serverFile(N).toBeAbsent();
    expectConverged(world);
  },
);

scenario(
  "SP-382",
  "a deleted queued create answered conflict-copy deletes the copy; answered already-present it clears the delete",
  (world) => {
    world.part("conflict-copy", (part) => {
      whileQueued(
        part,
        () => part.deviceA.create(N, C2),
        () => {
          part.deviceA.remove(N);
          part.deviceB.create(N, C3);
        },
      );
      part.settle();
      const create = sentBy(part, "A", "create")[0];
      const g = sentBy(part, "B", "create")[0];

      part.expect.outcome(g?.operationId ?? "O1", "committed");
      part.expect.outcome(create?.operationId ?? "O2", "conflict-copy");
      part.expect.that("the copy file holding C2 ends deleted", (truth) => {
        const copy = revisionsOf(truth, create?.operationId)[0];
        return (
          copy !== undefined &&
          copy.contentHash === contentHash(C2) &&
          latestOf(truth, copy.file)?.state === "deleted"
        );
      });
      part.expect.that("G stays live at n.md holding C3", (truth) => {
        const made = revisionsOf(truth, g?.operationId)[0];
        const live = liveAt(truth, N);
        return (
          made !== undefined && live?.file === made.file && live.contentHash === contentHash(C3)
        );
      });
      expectConverged(part);
    });
    world.part("already-present", (part) => {
      whileQueued(
        part,
        () => part.deviceA.create(N, C2),
        () => {
          part.deviceA.remove(N);
          part.deviceB.create(N, C2);
        },
      );
      part.settle();
      const create = sentBy(part, "A", "create")[0];
      const g = sentBy(part, "B", "create")[0];

      part.expect.outcome(g?.operationId ?? "O1", "committed");
      part.expect.outcome(create?.operationId ?? "O2", "already-present");
      part.expect.that("A sent no delete", () => sentBy(part, "A", "delete").length === 0);
      part.expect.queue("A").toHaveLength(0);
      part.expect.that("G stays live at n.md holding C2", (truth) => {
        const made = revisionsOf(truth, g?.operationId)[0];
        const live = liveAt(truth, N);
        return (
          made !== undefined && live?.file === made.file && live.contentHash === contentHash(C2)
        );
      });
      part.expect.deviceFile("A", N).toHold(C2);
      expectConverged(part);
    });
  },
);

const BAD = "bad:name.md" as VaultPath;

/** The last status the device reported to its user (FR-107), or undefined. */
function lastStatus(world: World, device: DeviceId): string | undefined {
  const reports = world.run.userMessages(device).filter((record) => record.kind === "status");
  const last = reports.at(-1);
  return last?.kind === "status" ? last.state : undefined;
}

scenario(
  "SP-381",
  "a create deleted while queued and answered path-rejected clears the delete, the item, the blocked item and the staged content",
  (world) => {
    whileQueued(
      world,
      () => world.deviceA.create(BAD, C2),
      () => world.deviceA.remove(BAD),
    );
    world.settle();
    const create = sentBy(world, "A", "create")[0];

    world.expect.that(
      "A pushed the create at bad:name.md holding C2",
      () => create?.path === BAD && create.contentHash === contentHash(C2),
    );
    world.expect.outcome(create?.operationId ?? "O1", "path-rejected");
    world.expect.that("A sent no delete", () => sentBy(world, "A", "delete").length === 0);
    world.expect.queue("A").toHaveLength(0);
    world.expect.that(
      "A holds no blocked item",
      (truth) => itemsOf(truth, "A", "blocked").length === 0,
    );
    world.expect.that(
      "A holds no staged C2",
      (truth) =>
        !(deviceOf(truth, "A")?.staged ?? []).some(
          (staged) => staged.contentHash === contentHash(C2),
        ),
    );
    world.expect.deviceFile("A", BAD).toBeAbsent();
    world.expect.that("A reports synced", () => lastStatus(world, "A") === "synced");
    world.expect.revisionsHolding(C2).toHaveLength(0);
    expectConverged(world);
  },
  { world: { paths: { rejected: ["bad:name.md"] } } },
);

const UNTITLED = "Untitled.md" as VaultPath;
const PLAN = "plan.md" as VaultPath;

scenario(
  "SP-383",
  "a create and rename made offline, then a delete: both commit and a delete of that file follows",
  (world) => {
    whileQueued(
      world,
      () => world.deviceA.create(UNTITLED, C2),
      () => {
        world.deviceA.move(UNTITLED, PLAN);
        world.deviceA.remove(PLAN);
      },
    );
    world.settle();
    const create = sentBy(world, "A", "create")[0];
    const move = sentBy(world, "A", "move")[0];
    const remove = sentBy(world, "A", "delete")[0];

    world.expect.outcome(create?.operationId ?? "O1", "committed");
    world.expect.outcome(move?.operationId ?? "O2", "committed");
    world.expect.that("A pushed a delete of the created file", (truth) => {
      const made = revisionsOf(truth, create?.operationId)[0];
      return made !== undefined && remove?.file === made.file;
    });
    world.expect.outcome(remove?.operationId ?? "O3", "committed");
    world.expect.that("the file ends deleted on the server", (truth) => {
      const made = revisionsOf(truth, create?.operationId)[0];
      return made !== undefined && latestOf(truth, made.file)?.state === "deleted";
    });
    world.expect.serverFile(UNTITLED).toBeAbsent();
    world.expect.serverFile(PLAN).toBeAbsent();
    expectConverged(world);
  },
);

// T226: a pull entry during a recording.

/**
 * B commits C3 as R2 while A's hints are off, and the run stops there, before any periodic pull of
 * A's. A then pulls with its page held on the network for `pageHeldMs`; the user saves C2 and,
 * while A hashes C2, does `meanwhile`. Returns true when the page reached A after `meanwhile` and
 * while A's recording was still open, which is the scenario's setup. The hold is chosen for that.
 */
function entryDuringRecording(world: World, pageHeldMs: number, meanwhile: () => void): boolean {
  world.deviceA.hintChannel("down");
  world.deviceB.edit(F, C3);
  world.settleUntil(journalHeadReached(101n));
  world.network.fault(
    { channel: "response", from: "server", to: "A", kind: "pull-page" },
    { kind: "delay", byMs: pageHeldMs },
  );
  world.deviceA.resumeSync();
  world.settleUntil(responseSent("A", "pull-page"));
  world.deviceA.edit(F, C2);
  untilHashing(world, "A", C2);
  const from = world.run.wire.length;
  meanwhile();
  for (let ms = 0; ms < 500; ms += 1) {
    const arrived = world.run.wire
      .slice(from)
      .some(
        (record) =>
          record.event === "response-arrived" &&
          record.device === "A" &&
          record.response.kind === "pull-page",
      );
    if (arrived) {
      const state = machineState(world, "A");
      return state.job?.kind === "record" || state.events.length > 0;
    }
    world.advance(1);
  }
  return false;
}

scenario(
  "SP-384",
  "an entry arriving while C2 is hashing and F is reverted waits for the recording; the edit is stale on R1",
  (world) => {
    const setup = entryDuringRecording(world, 25, () => world.deviceA.edit(F, C1));
    world.settle();
    const edit = sentBy(world, "A", "edit").find((sent) => sent.contentHash === contentHash(C2));
    const r2 = historyOf(world.truth(), BASELINE_FILE)[1];

    world.expect.that(
      "R2 holding C3 reached A while the recording of C2 was still open",
      () => setup && r2?.contentHash === contentHash(C3),
    );
    world.expect.that(
      "the edit holding C2 names base R1, so the entry was applied after it was recorded",
      () => edit?.base === BASELINE_REVISION,
    );
    world.expect.outcome(edit?.operationId ?? "O1", "stale");
    world.expect.that("C3 stays live on the server", (truth) =>
      liveFiles(truth).some((revision) => revision.contentHash === contentHash(C3)),
    );
    expectConverged(world);
  },
);

scenario(
  "SP-385",
  "a delete while C2 is hashing and an entry arrives: the edit is stale, its copy holds C2, the delete follows the copy, F stays live with C3",
  (world) => {
    const setup = entryDuringRecording(world, 20, () => world.deviceA.remove(F));
    world.settle();
    const edit = sentBy(world, "A", "edit").find((sent) => sent.contentHash === contentHash(C2));
    const copy = sentBy(world, "A", "conflict-copy")[0];
    const remove = sentBy(world, "A", "delete")[0];
    const r2 = historyOf(world.truth(), BASELINE_FILE)[1];

    world.expect.that(
      "R2 holding C3 reached A while the recording of C2 was still open",
      () => setup && r2?.contentHash === contentHash(C3),
    );
    world.expect.that(
      "A queued the edit holding C2 on base R1 and then the delete, both before the entry applied",
      () =>
        edit?.base === BASELINE_REVISION &&
        remove !== undefined &&
        queuedKinds(world, "A").indexOf("edit") < queuedKinds(world, "A").indexOf("delete"),
    );
    world.expect.outcome(edit?.operationId ?? "O1", "stale");
    world.expect.outcome(copy?.operationId ?? "O1-copy", "conflict-copy");
    world.expect.that("the conflict copy is a new file holding C2", (truth) => {
      const made = revisionsOf(truth, copy?.operationId)[0];
      return (
        made !== undefined && made.file !== BASELINE_FILE && made.contentHash === contentHash(C2)
      );
    });
    world.expect.that(
      "the delete follows the copy: it names the copy file at the copy's revision",
      (truth) => {
        const made = revisionsOf(truth, copy?.operationId)[0];
        return made !== undefined && remove?.file === made.file && remove.base === made.revisionId;
      },
    );
    world.expect.outcome(remove?.operationId ?? "O2", "committed");
    world.expect.that("the copy file ends deleted, keeping C2 in its history", (truth) => {
      const made = revisionsOf(truth, copy?.operationId)[0];
      return made !== undefined && latestOf(truth, made.file)?.state === "deleted";
    });
    world.expect.that("F stays live with C3", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return latest?.state === "live" && latest.contentHash === contentHash(C3);
    });
    world.expect.serverFile(F).toHold(C3);
    expectConverged(world);
  },
);

// T226: user deletes during a move.

/** The intents in the device's durable store. */
function intentsOn(world: World, device: DeviceId): readonly VaultIntent[] {
  const snapshot = world.run.deviceDoubles(device).store.load();
  return "intents" in snapshot ? snapshot.intents : [];
}

/**
 * Advances one millisecond at a time until `holds` is true of the device's durable intents and its
 * vault. Throws if it never is, so a scenario never runs on a wrong setup.
 */
function untilIntent(
  world: World,
  device: DeviceId,
  description: string,
  holds: (
    intents: readonly VaultIntent[],
    local: (path: VaultPath) => Uint8Array | null,
  ) => boolean,
): void {
  const local = (path: VaultPath) => world.run.localBytes(device, path);
  for (let ms = 0; ms < 2_000; ms += 1) {
    if (holds(intentsOn(world, device), local)) return;
    world.advance(1);
  }
  throw new Error(`device ${device} never reached: ${description}`);
}

function holdsContent(bytes: Uint8Array | null, content: Content): boolean {
  return bytes !== null && contentHash(bytes) === contentHash(content);
}

const X_OLD = "old/x.md" as VaultPath;
const Y_OLD = "old/y.md" as VaultPath;
const X_NEW = "new/x.md" as VaultPath;
const Y_NEW = "new/y.md" as VaultPath;
const CX = "content of x";
const CY = "content of y";

/** A creates these files and every node syncs them. */
function seedFiles(world: World, files: readonly (readonly [VaultPath, Content])[]): void {
  for (const [path, content] of files) world.deviceA.create(path, content);
  world.settle();
  for (const [path, content] of files) world.expect.deviceFile("B", path).toHold(content);
}

function fileAt(world: World, path: VaultPath): string | undefined {
  return liveAt(world.truth(), path)?.file;
}

/** A moves `old/` to `new/`, and B has not yet applied it. */
function aMovesOldFolder(world: World): void {
  seedFiles(world, [
    [X_OLD, CX],
    [Y_OLD, CY],
  ]);
  world.deviceA.moveFolder("old" as VaultPath, "new" as VaultPath);
}

/** B's open group move for the folder move, if any. */
function groupMove(intents: readonly VaultIntent[]): VaultIntent | undefined {
  return intents.find((intent) => intent.action === "group-move");
}

/** Stops once B has recorded x's step at old/x.md and has not yet moved x. */
function untilXStepRecorded(world: World): void {
  untilIntent(
    world,
    "B",
    "x's step recorded and x not yet moved",
    (intents, local) =>
      groupMove(intents)?.steps?.some((step) => step.fromPath === X_OLD) === true &&
      holdsContent(local(X_OLD), CX),
  );
}

scenario(
  "SP-377",
  "a user delete of a member's source before its step: B queues its delete; after a crash, a missing item instead",
  (world) => {
    world.part("event processed", (part) => {
      aMovesOldFolder(part);
      untilXStepRecorded(part);
      const x = fileAt(part, X_OLD) ?? fileAt(part, X_NEW);
      part.deviceB.remove(X_OLD);
      untilIntent(part, "B", "the group move ended", (intents) => groupMove(intents) === undefined);

      part.expect.that("once the step settled, B queued a delete of x", (truth) =>
        (deviceOf(truth, "B")?.queue ?? []).some(
          (item) => item.kind === "delete" && item.file === x,
        ),
      );
      part.expect.deviceFile("B", X_NEW).toBeAbsent();
      part.expect.deviceFile("B", Y_NEW).toHold(CY);
      part.expect.deviceFile("B", Y_OLD).toBeAbsent();
      part.settle();
      part.expect.that("B sent the delete of x", () =>
        sentBy(part, "B", "delete").some((sent) => sent.file === x),
      );
    });
    world.part("crash before the event", (part) => {
      aMovesOldFolder(part);
      untilXStepRecorded(part);
      const x = fileAt(part, X_OLD) ?? fileAt(part, X_NEW);
      part.deviceB.remove(X_OLD);
      part.deviceB.crash();
      part.deviceB.restart();
      untilIntent(part, "B", "the group move ended", (intents) => groupMove(intents) === undefined);

      part.expect.that("B reports a missing item for x", (truth) =>
        itemsOf(truth, "B", "missing").some((item) => item.file === x),
      );
      part.expect.deviceFile("B", X_NEW).toBeAbsent();
      part.expect.deviceFile("B", Y_NEW).toHold(CY);
      part.expect.that("B queued no delete", (truth) =>
        (deviceOf(truth, "B")?.queue ?? []).every((item) => item.kind !== "delete"),
      );
      part.settle();
      part.expect.that("B sent no delete", () => sentBy(part, "B", "delete").length === 0);
    });
  },
);

scenario(
  "SP-378",
  "a user delete of a member that landed while the group runs queues its delete on the move's revision",
  (world) => {
    aMovesOldFolder(world);
    untilIntent(
      world,
      "B",
      "x landed at new/x.md while the group move is open",
      (intents, local) => groupMove(intents) !== undefined && holdsContent(local(X_NEW), CX),
    );
    const x = fileAt(world, X_NEW);
    world.deviceB.remove(X_NEW);
    world.settle();
    const move = sentBy(world, "A", "folder-move")[0];
    const remove = sentBy(world, "B", "delete")[0];

    world.expect.that(
      "B queued a delete of x naming the folder move's revision as its base",
      (truth) => {
        const moved = revisionsOf(truth, move?.operationId).find((revision) => revision.file === x);
        return (
          moved !== undefined &&
          remove !== undefined &&
          remove.file === x &&
          remove.base === moved.revisionId
        );
      },
    );
    world.expect.outcome(remove?.operationId ?? "O4", "committed");
    world.expect.deviceFile("B", Y_NEW).toHold(CY);
    world.expect.that(
      "B's group move has completed",
      () => groupMove(intentsOn(world, "B")) === undefined,
    );
    expectConverged(world);
  },
);

const P1 = "a/1.md" as VaultPath;
const P2 = "a/2.md" as VaultPath;

scenario(
  "SP-379",
  "a user delete of p after X left it and Y landed on it during a swap queues a delete of Y and none of X",
  (world) => {
    seedFiles(world, [
      [P1, CX],
      [P2, CY],
    ]);
    const x = fileAt(world, P1);
    const y = fileAt(world, P2);
    // While A is down its user swaps X and Y in one folder move, and A commits it on restart.
    world.deviceA.crash();
    world.deviceA.scriptFolderMove([
      [P1, P2],
      [P2, P1],
    ]);
    world.deviceA.restart();
    untilIntent(
      world,
      "B",
      "X left a/1.md and Y landed on it while the swap is open",
      (intents, local) => groupMove(intents) !== undefined && holdsContent(local(P1), CY),
    );
    world.deviceB.remove(P1);
    untilIntent(world, "B", "the swap ended", (intents) => groupMove(intents) === undefined);
    world.settleUntil(requestSent("B", "push"));

    world.expect.that("B queued a delete of Y", (truth) =>
      (deviceOf(truth, "B")?.queue ?? []).some((item) => item.kind === "delete" && item.file === y),
    );
    world.expect.that("B queued no delete of X", (truth) =>
      (deviceOf(truth, "B")?.queue ?? []).every(
        (item) => item.kind !== "delete" || item.file !== x,
      ),
    );
    world.settle();
    world.expect.that(
      "B sent a delete of Y and none of X",
      () =>
        sentBy(world, "B", "delete").some((sent) => sent.file === y) &&
        sentBy(world, "B", "delete").every((sent) => sent.file !== x),
    );
    world.expect.deviceFile("B", P2).toHold(CX);
    expectConverged(world);
  },
);

/** Commits a swap of a/1.md and a/2.md on A, after A synced both, as one folder move. */
function aSwaps(world: World): void {
  seedFiles(world, [
    [P1, CX],
    [P2, CY],
  ]);
  world.deviceA.crash();
  world.deviceA.scriptFolderMove([
    [P1, P2],
    [P2, P1],
  ]);
  world.deviceA.restart();
}

/** Stops once a swap member is at its temporary path and gone from its source; returns its step. */
function untilAtTemporary(world: World): GroupMoveStep {
  let found: GroupMoveStep | undefined;
  untilIntent(world, "B", "a swap member at its temporary path", (intents, local) => {
    found = groupMove(intents)?.steps?.find((step) => step.state === "at-temporary");
    return found !== undefined && local(found.fromPath) === null;
  });
  return found as GroupMoveStep;
}

scenario(
  "SP-367",
  "a swap's own moves through a temporary path record nothing, and the user's delete of a member moved back reaches B's sync core",
  (world) => {
    world.part("the delete event of a member's source arrives during the swap", (part) => {
      aSwaps(part);
      untilAtTemporary(part);
      untilIntent(part, "B", "the swap ended", (intents) => groupMove(intents) === undefined);

      part.expect.that("B queued no delete", (truth) =>
        (deviceOf(truth, "B")?.queue ?? []).every((item) => item.kind !== "delete"),
      );
      part.expect.deviceFile("B", P1).toHold(CY);
      part.expect.deviceFile("B", P2).toHold(CX);
      part.settle();
      part.expect.that("B sent no delete", () => sentBy(part, "B", "delete").length === 0);
      expectConverged(part);
    });
    world.part("a member moved back from its temporary path to its source", (part) => {
      aSwaps(part);
      const step = untilAtTemporary(part);
      const back = step.fromPath;
      const other = back === P1 ? P2 : P1;
      const content = back === P1 ? CX : CY;
      const member = step.fileId;
      // The user edits the other member at its source, so its step waits and the member at its
      // temporary path moves back to its source.
      part.deviceB.edit(other, C2);
      untilIntent(
        part,
        "B",
        "the member moved back to its source and the group waits",
        (intents, local) =>
          groupMove(intents)?.waiting === true && holdsContent(local(back), content),
      );
      part.advance(50);

      part.expect.that("B recorded no edit or create for the member moved back", (truth) =>
        (deviceOf(truth, "B")?.queue ?? []).every(
          (item) => item.kind !== "create" && (item.kind !== "edit" || item.file !== member),
        ),
      );
      part.deviceB.remove(back);
      part.advance(50);
      part.expect.that("the delete reached B's sync core", (truth) =>
        (deviceOf(truth, "B")?.queue ?? []).some(
          (item) => item.kind === "delete" && item.file === member,
        ),
      );
      part.settle();
      expectConverged(part);
    });
  },
);

scenario(
  "SP-380",
  "a user delete before B applies a pulled move reaches the server on B's base and is delete-stale",
  (world) => {
    world.deviceA.move(F, B_PATH);
    untilIntent(
      world,
      "B",
      "B recorded the move of F and has not applied it",
      (intents, local) =>
        intents.some((intent) => intent.action === "move" && intent.path === F) &&
        holdsContent(local(F), C1),
    );
    world.deviceB.remove(F);
    world.settle();
    const remove = sentBy(world, "B", "delete")[0];

    world.expect.that(
      "B's delete names R1, the base B held",
      () => remove?.file === BASELINE_FILE && remove.base === BASELINE_REVISION,
    );
    world.expect.outcome(remove?.operationId ?? "O2", "delete-stale");
    world.expect.that("F stays live at notes/b.md", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return latest?.state === "live" && latest.path === B_PATH;
    });
    world.expect.serverFile(B_PATH).toHold(C1);
    expectConverged(world);
  },
);

scenario(
  "SP-388",
  "an entry changing F's path and content, then the delete event at the old path: B queues no delete",
  (world) => {
    world.deviceA.edit(F, C2);
    world.settle();
    world.deviceA.move(F, B_PATH);
    world.settle();
    world.expect.deviceFile("B", B_PATH).toHold(C2);
    // Restoring R1 puts F back at notes/a.md holding C1: one entry changing both path and content.
    world.owner.decide("restore-file", BASELINE_REVISION);
    world.settle();

    world.expect.that("the restore is one entry that changes F's path and content", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return latest?.path === F && latest.contentHash === contentHash(C1);
    });
    world.expect.that("B sent no delete", () => sentBy(world, "B", "delete").length === 0);
    world.expect.that(
      "B queued nothing",
      (truth) => (deviceOf(truth, "B")?.queue.length ?? 1) === 0,
    );
    world.expect.deviceFile("B", F).toHold(C1);
    world.expect.deviceFile("B", B_PATH).toBeAbsent();
    expectConverged(world);
  },
);

// T227: plain-file release and missing files.

/** One plain-file change per row, in the order the server keeps them. */
function plainChangesAt(truth: TrueState, path: VaultPath) {
  return truth.server.plainChanges.filter(
    (change) => change.toPath === path || change.fromPath === path,
  );
}

function findingsAt(truth: TrueState, path: VaultPath, category: string) {
  return truth.server.diskFindings.filter(
    (finding) => finding.path === path && finding.category === category,
  );
}

scenario(
  "SP-368",
  "an old copy at F's path while a committed change waits is a restored old copy, and the waiting change still lands",
  (world) => {
    // R1 holds C1 and A's R2 holds C2. A's next edit commits C3 at 102 (the spec's R2), and the
    // server goes down before that commit's plain-file step, so the plain file still holds C2.
    world.deviceA.edit(F, C2);
    world.settle();
    world.deviceA.edit(F, C3);
    world.settleUntil(journalHeadReached(102n));
    world.server.crash();
    const before = plainChangesAt(world.truth(), F).length;
    world.expect.that(
      "C3's plain-file change is committed and pending",
      (truth) =>
        latestOf(truth, BASELINE_FILE)?.contentHash === contentHash(C3) &&
        plainChangesAt(truth, F).some(
          (change) => change.seq === 102n && change.state === "pending",
        ),
    );
    world.expect.plainFile(F).toHold(C2);
    // F's path receives C1, R1's content (the spec's C0).
    world.server.writePlainFile(F, C1);
    world.server.restart();
    world.settle();

    world.expect.that("C1 is recorded as a restored old copy", (truth) =>
      findingsAt(truth, F, "restored-old-copy").some(
        (finding) => finding.contentHash === contentHash(C1),
      ),
    );
    world.expect.that(
      "no second plain-file change is added for F",
      (truth) => plainChangesAt(truth, F).length === before,
    );
    world.expect.plainFile(F).toHold(C3);
    expectConverged(world);
  },
);

scenario(
  "SP-369",
  "the same old copy returning while its finding is open adds no second finding and is put back again",
  (world) => {
    world.deviceA.edit(F, C2);
    world.settle();
    world.server.crash();
    world.server.writePlainFile(F, C1);
    world.server.restart();
    world.settle();
    world.expect.that(
      "a restored old copy finding for C1 at F's path is open",
      (truth) =>
        findingsAt(truth, F, "restored-old-copy").filter(
          (finding) =>
            finding.contentHash === contentHash(C1) &&
            (finding.state === "held" || finding.state === "flagged"),
        ).length === 1,
    );
    world.expect.plainFile(F).toHold(C2);

    world.server.crash();
    world.server.writePlainFile(F, C1);
    world.server.restart();
    world.settle();

    world.expect.that(
      "no second finding is recorded",
      (truth) => findingsAt(truth, F, "restored-old-copy").length === 1,
    );
    world.expect.plainFile(F).toHold(C2);
    expectConverged(world);
  },
);

scenario(
  "SP-370",
  "a commit to a file whose plain file is missing writes the plain file and ends the missing finding",
  (world) => {
    world.server.removePlainFile(F);
    world.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
    world.settle();
    world.expect.that(
      "F's plain file is missing and flagged",
      (truth) =>
        findingsAt(truth, F, "missing").some((finding) => finding.state === "flagged") &&
        !truth.server.plainFiles.some((file) => file.path === F),
    );
    world.deviceA.edit(F, C2);
    world.settle();
    const edit = sentBy(world, "A", "edit")[0];

    world.expect.outcome(edit?.operationId ?? "O1", "committed");
    world.expect.plainFile(F).toHold(C2);
    world.expect.that("the missing finding has ended", (truth) =>
      findingsAt(truth, F, "missing").every(
        (finding) => finding.state !== "held" && finding.state !== "flagged",
      ),
    );
    expectConverged(world);
  },
);

// T227: held findings beside a missing file.

const H = "disk content h";

/** Whether the server holds these bytes readable in its content store. */
function readableBlob(truth: TrueState, content: Content): boolean {
  return truth.server.blobs.some(
    (blob) =>
      blob.contentHash === contentHash(content) &&
      blob.readable &&
      blob.bytesHash === contentHash(content),
  );
}

/**
 * While the server is down, F's plain file is changed to `content`, and the delete guard answers
 * "hold" to the disk-change batch at the next start (FR-132), so a held finding records it.
 */
function heldFindingAtF(world: World, content: Content): void {
  world.server.crash();
  world.server.writePlainFile(F, content);
  world.run.guard.holdDiskChanges();
  world.server.restart();
  world.settle();
  world.expect.that("a held finding records the disk content at F's path", (truth) =>
    truth.server.diskFindings.some(
      (finding) =>
        finding.path === F &&
        finding.state === "held" &&
        finding.contentHash === contentHash(content),
    ),
  );
}

scenario(
  "SP-387",
  "a commit to F while a held finding records H and the file is missing writes the plain file, ends the missing finding, and keeps H held",
  (world) => {
    heldFindingAtF(world, H);
    world.server.removePlainFile(F);
    world.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
    world.settle();
    world.expect.that(
      "F's plain file is missing and flagged",
      (truth) =>
        findingsAt(truth, F, "missing").some((finding) => finding.state === "flagged") &&
        !truth.server.plainFiles.some((file) => file.path === F),
    );
    world.deviceA.edit(F, C2);
    world.settle();
    const edit = sentBy(world, "A", "edit")[0];

    world.expect.outcome(edit?.operationId ?? "O1", "committed");
    world.expect.plainFile(F).toHold(C2);
    world.expect.that("the missing finding has ended", (truth) =>
      findingsAt(truth, F, "missing").every(
        (finding) => finding.state !== "held" && finding.state !== "flagged",
      ),
    );
    world.expect.that("H stays held", (truth) =>
      truth.server.diskFindings.some(
        (finding) =>
          finding.path === F && finding.state === "held" && finding.contentHash === contentHash(H),
      ),
    );
    world.expect.that("H stays readable", (truth) => readableBlob(truth, H));
  },
);
