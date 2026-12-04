/**
 * User Story 11, first part: scenarios added by the independent review. Queue bases, retries and
 * entries the device already holds (T209), and path edges, opaque merges and blocked items (T210).
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the ghost ledger, the device stores
 * and the messages that really crossed the wire, never what a machine says about itself.
 *
 * How each state is made.
 * - "While offline" and "races". A's next push is held on the network while B changes F, so B's
 *   change commits first and A's operations, recorded meanwhile, reach the server after it. A holds
 *   at most one operation per file in flight (FR-026), so a second operation recorded meanwhile
 *   waits in A's queue until the first is decided. Every hold is shorter than the 30 s reply timer
 *   (FR-145), so no hold makes A retry.
 * - "A pulls from 100". A's live-update hints are off, so B's commits do not make A pull. A pulls
 *   only once it has finished its own push (FR-057), and its cursor is still 100 then.
 * - Content that fails verification is a download rewritten on the wire to other bytes of the same
 *   length, as in SP-047.
 *
 * Operation labels. `O1`, `O2` in the spec name A's operations in the order A makes them, while the
 * ledger numbers every device's operations together. So these scenarios find A's operations by kind
 * in what A really sent (`sentBy`), and name them in each assertion's description. *
 * - SP-264 numbers the folder move's entry 101, with the cursor at 100 before it. Its members are
 *   real creates, so 150 files take 101 to 250 and the move commits at 251: B's first page of the
 *   move carries its first 100 members, and the continuation pull names cursor 250 and offset 100.
 * - SP-271's new epoch is a replaced server secret, as in User Story 5: A's push of a file it
 *   created while the server was down is rejected `epoch-mismatch`, and A offers the file in a
 *   reconcile begun under E2 while its store still holds E1.
 * - SP-246's opaque merge policy is the server's merge double alone (`serverMerge`), so A's own
 *   merge double still merges and A pushes the merge the server then rejects.
 * - SP-243, SP-244, SP-245 and SP-278 end with A keeping a blocked item for the server's file while
 *   its own file at an ancestor or descendant path stands in the way (FR-049). INV-1 accepts that
 *   item only while the kernel's record of A's disk really holds such a file.
 * - SP-247, SP-295 and SP-296 give the server alone a path policy that places `.trash/` outside
 *   the synced set (`serverPaths`), so A, which does not know that rule, sends the move, the create
 *   and the offer. In SP-247 A keeps its file at `.trash/a.md` with a missing item for the hold, as
 *   the `delete-held` row says, and INV-1 accepts that while the hold stands.
 *
 * Not here (reported to the orchestrator):
 * - SP-248: its 5,000 files are made by real creates, which take the kernel far too long (1,000
 *   creates took about 99 s and the time grows faster than the count). The same folder move of 20
 *   files is `path-rejected`, moves nothing and ends clean.
 */
import {
  type DeviceId,
  holdIdFromBytes,
  type OperationResult,
  type PullPage,
  type PullRequest,
  type VaultPath,
} from "@obsidockd/protocol";
import type { SentOperation, TrueRevision, TrueState, WireRecord } from "@obsidockd/sim-kernel";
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
  type MergeScript,
  responseArrived,
  type World,
} from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const C3 = "content three";
const C4 = "content four, merged";
const C5 = "content five";
const F: VaultPath = BASELINE_PATH;
const B_PATH = "notes/b.md" as VaultPath;
const G_CONTENT = "content of g";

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

// Reading the wire.

type Arrived = Extract<WireRecord, { event: "response-arrived" }>;
type Sent = Extract<WireRecord, { event: "request-sent" }>;

function pushResults(response: unknown): readonly OperationResult[] {
  const value = response as { kind?: string; results?: OperationResult[] };
  return value.kind === "push-result" || value.kind === "offer-result" ? (value.results ?? []) : [];
}

/** The first decided result of an operation that reached a device, or null. */
function resultOf(
  world: World,
  device: DeviceId,
  operation: string | undefined,
): OperationResult | null {
  if (operation === undefined) return null;
  const found = world.run.wire
    .filter((record): record is Arrived => record.event === "response-arrived")
    .filter((record) => record.device === device)
    .flatMap((record) => pushResults(record.response))
    .find(
      (result) =>
        result.operationId === operation &&
        result.outcome !== "content-missing" &&
        result.outcome !== "retry-later",
    );
  return found ?? null;
}

/** Every pull the device sent, with its place in the wire log. */
function pullsSent(
  wire: readonly WireRecord[],
  device: DeviceId,
  from = 0,
): { readonly index: number; readonly request: PullRequest }[] {
  return wire.flatMap((record, index) =>
    index >= from &&
    record.event === "request-sent" &&
    record.device === device &&
    record.request.kind === "pull"
      ? [{ index, request: (record as Sent).request as PullRequest }]
      : [],
  );
}

/** Every pull page that reached the device, with its place in the wire log. */
function pagesArrived(
  wire: readonly WireRecord[],
  device: DeviceId,
  from = 0,
): { readonly index: number; readonly page: PullPage }[] {
  return wire.flatMap((record, index) =>
    index >= from &&
    record.event === "response-arrived" &&
    record.device === device &&
    record.response.kind === "pull-page"
      ? [{ index, page: (record as Arrived).response as PullPage }]
      : [],
  );
}

/** The sequences of every entry the device pulled after this index, in arrival order. */
function seqsPulled(wire: readonly WireRecord[], device: DeviceId, from = 0): bigint[] {
  return pagesArrived(wire, device, from).flatMap((at) =>
    at.page.entries.map((entry): bigint => entry.seq),
  );
}

/** The device's first pull, and it named cursor 100 and brought back these entries. */
function firstPullFrom100Brought(world: World, device: DeviceId, seqs: readonly bigint[]): boolean {
  const wire = world.run.wire;
  const first = pullsSent(wire, device)[0];
  if (first === undefined || first.request.cursor?.seq !== 100n) return false;
  const pulled = seqsPulled(wire, device, first.index);
  return seqs.every((seq) => pulled.includes(seq));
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

/** The ID of the first operation of this kind the device sent. */
function firstSent(world: World, device: DeviceId, kind: string): string | undefined {
  return sentBy(world, device, kind)[0]?.operationId;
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

/** A file's latest revision. */
function latestOf(truth: TrueState, file: string): TrueRevision | undefined {
  return historyOf(truth, file).at(-1);
}

/** Each file's latest revision whose state is live. */
function liveFiles(truth: TrueState): TrueRevision[] {
  const files = new Set(truth.server.revisions.map((revision) => revision.file as string));
  return [...files]
    .map((file) => latestOf(truth, file))
    .filter((revision): revision is TrueRevision => revision?.state === "live");
}

/** The file whose latest revision is live at this path, or undefined. */
function liveAt(truth: TrueState, path: string): TrueRevision | undefined {
  return liveFiles(truth).find((revision) => revision.path === path);
}

function deviceOf(truth: TrueState, device: DeviceId): TrueState["devices"][number] | undefined {
  return truth.devices.find((candidate) => candidate.device === device);
}

/** The device binds this file at this path. */
function boundAt(truth: TrueState, device: DeviceId, file: string, path: string): boolean {
  return (deviceOf(truth, device)?.bindings ?? []).some(
    (binding) => binding.file === file && binding.path === path,
  );
}

/** The device has queued no operation of this kind. */
function nothingQueued(truth: TrueState, device: DeviceId, kind?: string): boolean {
  return (deviceOf(truth, device)?.queue ?? []).every(
    (item) => kind !== undefined && item.kind !== kind,
  );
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

// The merge policy's script.

interface ScriptedMergeOf {
  readonly path: VaultPath;
  readonly base: Content;
  readonly device: Content;
  readonly server: Content;
  readonly merged: Content;
}

/** Merges scripted to return `merged`, and every other merge a conflict. */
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

// T209: queue bases.

/**
 * While A is offline it moves F to notes/b.md (O1) and then makes `second`, and B commits C2 as R2
 * first. Returns once A's queue has nothing left to send.
 */
function moveThenWhileOffline(world: World, second: () => void): void {
  holdNextPush(world);
  world.deviceA.move(F, B_PATH);
  second();
  world.deviceB.edit(F, C2);
  world.settle();
}

/** F's revision that B's edit holding C2 committed: R2. */
function r2Of(world: World, truth: TrueState): TrueRevision | undefined {
  const fromB = new Set(sentBy(world, "B").map((sent) => sent.operationId as string));
  return truth.server.revisions.find(
    (revision) =>
      fromB.has(revision.operationId) &&
      revision.file === BASELINE_FILE &&
      revision.contentHash === contentHash(C2),
  );
}

scenario(
  "SP-222",
  "an offline move then edit: the move commits, the edit keeps base R1 and is stale, and both contents survive",
  (world) => {
    moveThenWhileOffline(world, () => world.deviceA.edit(B_PATH, C5));
    const move = firstSent(world, "A", "move");
    const edit = sentBy(world, "A", "edit")[0];

    world.expect.that("B committed C2 as R2 before A's move reached the server", (truth) => {
      const r2 = r2Of(world, truth);
      const moved = revisionsOf(truth, move)[0];
      return r2 !== undefined && moved !== undefined && r2.seq < moved.seq;
    });
    world.expect.outcome(move ?? "O1", "committed");
    world.expect.that(
      "O2, A's edit holding C5, names base R1",
      () => edit?.contentHash === contentHash(C5) && edit.base === BASELINE_REVISION,
    );
    world.expect.outcome(edit?.operationId ?? "O2", "stale");
    world.expect.that("C2 and C5 are both live on the server", (truth) => {
      const live = liveFiles(truth);
      return (
        live.some((revision) => revision.contentHash === contentHash(C2)) &&
        live.some((revision) => revision.contentHash === contentHash(C5))
      );
    });
    expectConverged(world);
  },
);

scenario(
  "SP-223",
  "an offline move then delete: the delete keeps base R1, is delete-stale, and F stays live with C2",
  (world) => {
    moveThenWhileOffline(world, () => world.deviceA.remove(B_PATH));
    const move = firstSent(world, "A", "move");
    const remove = sentBy(world, "A", "delete")[0];

    world.expect.outcome(move ?? "O1", "committed");
    world.expect.wire("A pushed O2 only after O1's result reached it", (wire) => {
      const moveResult = wire.findIndex(
        (record) =>
          record.event === "response-arrived" &&
          record.device === "A" &&
          pushResults(record.response).some(
            (result) => result.operationId === move && result.outcome === "committed",
          ),
      );
      const deleteSent = wire.findIndex(
        (record) =>
          record.event === "request-sent" &&
          record.device === "A" &&
          record.request.kind === "push" &&
          record.request.operations.some((operation) => operation.kind === "delete"),
      );
      return moveResult >= 0 && deleteSent > moveResult;
    });
    world.expect.that(
      "O2, A's delete of F, names base R1",
      () => remove?.file === BASELINE_FILE && remove.base === BASELINE_REVISION,
    );
    world.expect.outcome(remove?.operationId ?? "O2", "delete-stale");
    world.expect.that("F stays live, holding C2", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return latest?.state === "live" && latest.contentHash === contentHash(C2);
    });
    world.expect.that(
      "no delete revision exists",
      (truth) => !truth.server.revisions.some((revision) => revision.state === "deleted"),
    );
    world.expect.serverFile(B_PATH).toHold(C2);
    expectConverged(world);
  },
);

/**
 * A's hints are off and its next push is held while B makes `bChanges`, each committed in turn
 * from 101, and then A's own `aChange` commits after them. A has not pulled when its push is
 * decided. Returns once A's queue has nothing left to send.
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

scenario(
  "SP-224",
  "B's move at 101 and A's edit at 102: pulling from 100 leaves A's file at notes/b.md with C2",
  (world) => {
    aCommitsAfterB(
      world,
      () => world.deviceA.edit(F, C2),
      () => world.deviceB.move(F, B_PATH),
    );
    const edit = firstSent(world, "A", "edit");

    world.expect.that("B's move committed at 101 and A's edit at 102", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      return (
        history[1]?.seq === 101n &&
        history[1].path === B_PATH &&
        history[2]?.seq === 102n &&
        history[2].operationId === edit &&
        history[2].contentHash === contentHash(C2)
      );
    });
    world.expect.outcome(edit ?? "O1", "committed");
    world.expect.that("A pulled from 100 and received 101 and 102", () =>
      firstPullFrom100Brought(world, "A", [101n, 102n]),
    );
    world.expect.deviceFile("A", B_PATH).toHold(C2);
    world.expect.deviceFile("A", F).toBeAbsent();
    world.expect.queue("A").toHaveLength(0);
    world.expect.cursor("A").toBe(102n);
    expectConverged(world);
  },
);

scenario(
  "SP-225",
  "B's edit at 101 and A's move at 102: pulling from 100 leaves A's file at notes/b.md with C2",
  (world) => {
    aCommitsAfterB(
      world,
      () => world.deviceA.move(F, B_PATH),
      () => world.deviceB.edit(F, C2),
    );
    const move = firstSent(world, "A", "move");

    world.expect.that("B's edit committed at 101 and A's move at 102", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      return (
        history[1]?.seq === 101n &&
        history[1].contentHash === contentHash(C2) &&
        history[2]?.seq === 102n &&
        history[2].operationId === move &&
        history[2].path === B_PATH
      );
    });
    world.expect.that("A pulled from 100 and received 101 and 102", () =>
      firstPullFrom100Brought(world, "A", [101n, 102n]),
    );
    world.expect.deviceFile("A", B_PATH).toHold(C2);
    world.expect.deviceFile("A", F).toBeAbsent();
    world.expect.that("A queued no edit", (truth) => nothingQueued(truth, "A", "edit"));
    world.expect.that("A sent no edit", () => sentBy(world, "A", "edit").length === 0);
    world.expect.cursor("A").toBe(102n);
    expectConverged(world);
  },
);

scenario(
  "SP-272",
  "a merge based on A's committed move R3 commits C4 as F's current content at notes/b.md",
  (world) => {
    moveThenWhileOffline(world, () => world.deviceA.edit(B_PATH, C3));
    const move = firstSent(world, "A", "move");
    const merge = sentBy(world, "A", "merge")[0];
    const r3 = revisionsOf(world.truth(), move)[0];

    world.expect.that(
      "A's move was committed as R3 holding C2",
      () => r3 !== undefined && r3.path === B_PATH && r3.contentHash === contentHash(C2),
    );
    world.expect.that(
      "A pushed a merge based on R3 with merged content C4",
      () =>
        merge !== undefined &&
        r3 !== undefined &&
        merge.base === r3.revisionId &&
        merge.contentHash === contentHash(C4),
    );
    world.expect.outcome(merge?.operationId ?? "O3", "merged");
    world.expect.that("C4 is F's current content at notes/b.md", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return (
        latest?.state === "live" && latest.path === B_PATH && latest.contentHash === contentHash(C4)
      );
    });
    world.expect.serverFile(B_PATH).toHold(C4);
    expectConverged(world);
  },
  { world: { merge: mergeOf({ path: B_PATH, base: C1, device: C3, server: C2, merged: C4 }) } },
);

scenario(
  "SP-273",
  "B's delete at 101 and A's revived edit at 102: pulling from 100 keeps C2 and queues nothing",
  (world) => {
    aCommitsAfterB(
      world,
      () => world.deviceA.edit(F, C2),
      () => world.deviceB.remove(F),
    );
    const edit = firstSent(world, "A", "edit");

    world.expect.that("B's delete committed at 101", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      return history[1]?.seq === 101n && history[1].state === "deleted";
    });
    world.expect.outcome(edit ?? "O1", "revived");
    world.expect.that("A's edit was revived at 102", (truth) =>
      revisionsOf(truth, edit).some((revision) => revision.seq === 102n),
    );
    world.expect.that("A pulled from 100 and received 101 and 102", () =>
      firstPullFrom100Brought(world, "A", [101n, 102n]),
    );
    world.expect.deviceFile("A", F).toHold(C2);
    world.expect.queue("A").toHaveLength(0);
    world.expect.that("A sent nothing after its edit", () => sentBy(world, "A").length === 1);
    expectConverged(world);
  },
);

scenario(
  "SP-274",
  "after B's delete and B's G at notes/a.md, A's edit revived at the copy path: A holds both",
  (world) => {
    aCommitsAfterB(
      world,
      () => world.deviceA.edit(F, C2),
      () => {
        world.deviceB.remove(F);
        world.settleUntil(responseArrived("B", "push-result"));
        world.deviceB.create(F, G_CONTENT);
      },
      8_000,
    );
    const edit = firstSent(world, "A", "edit");
    const revived = revisionsOf(world.truth(), edit)[0];

    world.expect.that("B deleted F at 101 and created G at notes/a.md at 102", (truth) => {
      const g = liveAt(truth, F);
      return (
        historyOf(truth, BASELINE_FILE)[1]?.state === "deleted" &&
        historyOf(truth, BASELINE_FILE)[1]?.seq === 101n &&
        g !== undefined &&
        g.file !== BASELINE_FILE &&
        g.seq === 102n
      );
    });
    world.expect.outcome(edit ?? "O1", "revived");
    world.expect.that(
      "A's edit revived F at 103 at a copy path",
      () =>
        revived !== undefined &&
        revived.file === BASELINE_FILE &&
        revived.seq === 103n &&
        revived.path !== F,
    );
    world.expect.that("A pulled from 100 and received 101 to 103", () =>
      firstPullFrom100Brought(world, "A", [101n, 102n, 103n]),
    );
    world.expect.deviceFile("A", revived?.path ?? "copy-path").toHold(C2);
    world.expect.that("A holds F at the copy path", (truth) =>
      boundAt(truth, "A", BASELINE_FILE, revived?.path ?? "copy-path"),
    );
    world.expect.deviceFile("A", F).toHold(G_CONTENT);
    world.expect.queue("A").toHaveLength(0);
    expectConverged(world);
  },
);

scenario(
  "SP-229",
  "B's C3 at 101 and A's merge C4 at 102: pulling from 100 keeps C4 and queues no edit",
  (world) => {
    aCommitsAfterB(
      world,
      () => world.deviceA.edit(F, C2),
      () => world.deviceB.edit(F, C3),
    );
    const merge = sentBy(world, "A", "merge")[0];

    world.expect.that("B committed C3 at 101", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      return history[1]?.seq === 101n && history[1].contentHash === contentHash(C3);
    });
    world.expect.outcome(merge?.operationId ?? "O2", "merged");
    world.expect.acknowledged(merge?.operationId ?? "O2");
    world.expect.that("A's merge of C2 and C3 committed C4 at 102", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return (
        merge?.deviceVersionHash === contentHash(C2) &&
        latest?.operationId === merge.operationId &&
        latest.seq === 102n &&
        latest.contentHash === contentHash(C4)
      );
    });
    world.expect.that("A pulled from 100 and received 101 and 102", () =>
      firstPullFrom100Brought(world, "A", [101n, 102n]),
    );
    world.expect.deviceFile("A", F).toHold(C4);
    world.expect.that("A queued no edit", (truth) => nothingQueued(truth, "A", "edit"));
    world.expect.that(
      "A sent nothing after its merge",
      () => sentBy(world, "A").at(-1)?.operationId === merge?.operationId,
    );
    world.expect.cursor("A").toBe(102n);
    expectConverged(world);
  },
  { world: { merge: mergeOf({ path: F, base: C1, device: C2, server: C3, merged: C4 }) } },
);

scenario(
  "SP-282",
  "after B's move, delete and new G at notes/b.md, A's edit revived at the copy path: A holds both",
  (world) => {
    aCommitsAfterB(
      world,
      () => world.deviceA.edit(F, C2),
      () => {
        world.deviceB.move(F, B_PATH);
        world.settleUntil(responseArrived("B", "push-result"));
        world.deviceB.remove(B_PATH);
        world.settleUntil(responseArrived("B", "push-result"));
        world.deviceB.create(B_PATH, G_CONTENT);
      },
      12_000,
    );
    const edit = firstSent(world, "A", "edit");
    const revived = revisionsOf(world.truth(), edit)[0];

    world.expect.that(
      "B moved F at 101, deleted it at 102 and created G at notes/b.md at 103",
      (truth) => {
        const history = historyOf(truth, BASELINE_FILE);
        const g = liveAt(truth, B_PATH);
        return (
          history[1]?.seq === 101n &&
          history[1].path === B_PATH &&
          history[2]?.seq === 102n &&
          history[2].state === "deleted" &&
          g !== undefined &&
          g.file !== BASELINE_FILE &&
          g.seq === 103n
        );
      },
    );
    world.expect.outcome(edit ?? "O1", "revived");
    world.expect.that(
      "A's edit revived F at 104 at a copy path",
      () =>
        revived !== undefined &&
        revived.file === BASELINE_FILE &&
        revived.seq === 104n &&
        revived.path !== B_PATH &&
        revived.path !== F,
    );
    world.expect.that("A pulled from 100 and received 101 to 104", () =>
      firstPullFrom100Brought(world, "A", [101n, 102n, 103n, 104n]),
    );
    world.expect.deviceFile("A", revived?.path ?? "copy-path").toHold(C2);
    world.expect.that("A holds F at the copy path", (truth) =>
      boundAt(truth, "A", BASELINE_FILE, revived?.path ?? "copy-path"),
    );
    world.expect.deviceFile("A", B_PATH).toHold(G_CONTENT);
    world.expect.deviceFile("A", F).toBeAbsent();
    world.expect.queue("A").toHaveLength(0);
    expectConverged(world);
  },
);

// T209: retries and content that fails verification.

/** Bytes of C2's length that are not C2, as a download body. */
const CORRUPT_C2 = Buffer.from("content tw0", "utf8").toString("base64");

/** The device's next `times` downloads arrive with bytes that fail verification. */
function corruptDownloads(world: World, device: DeviceId, times: number): void {
  for (let nth = 1; nth <= times; nth++) {
    world.network.fault(
      { channel: "transfer-response", from: "server", to: device, kind: "download", nth },
      { kind: "rewrite", set: [{ path: ["bytes"], value: CORRUPT_C2 }] },
    );
  }
}

/** Which revision each download the server answered for the device asked for. */
function downloadSources(wire: readonly WireRecord[], device: DeviceId, from = 0): string[] {
  return wire.flatMap((record, index) =>
    index >= from &&
    record.event === "response-sent" &&
    record.device === device &&
    record.response.kind === "download"
      ? [
          "current" in record.response && record.response.current !== undefined
            ? "current"
            : "named",
        ]
      : [],
  );
}

/** The blocked items a device's store durably holds. */
function blockedOn(world: World, device: DeviceId) {
  const snapshot = world.run.deviceDoubles(device).store.load();
  return "blocked" in snapshot ? snapshot.blocked : [];
}

scenario(
  "SP-242",
  "content of 101 failing 3 times, with R3 intact: B writes R3, blocks nothing and moves on",
  (world) => {
    world.deviceB.crash();
    world.deviceA.edit(F, C2);
    world.settle();
    world.deviceA.edit(F, C3);
    world.settle();
    world.expect.head().toBe(102n);
    corruptDownloads(world, "B", 3);
    const from = world.run.wire.length;
    world.deviceB.restart();
    world.settle();

    world.expect.wire(
      "B asked 3 times for entry 101's content, then for F's current revision R3",
      (wire) => downloadSources(wire, "B", from).join(",") === "named,named,named,current",
    );
    world.expect.deviceFile("B", F).toHold(C3);
    world.expect.that("B recorded no blocked item", () => blockedOn(world, "B").length === 0);
    world.expect.that("B reports no blocked item", (truth) =>
      (deviceOf(truth, "B")?.items ?? []).every((item) => item.kind !== "blocked"),
    );
    world.expect.cursor("B").toBe(102n);
    expectConverged(world);
  },
);

scenario(
  "SP-290",
  "after writing C3 from F's current revision, entries 102 and 103 leave A at notes/b.md with C3",
  (world) => {
    world.deviceA.crash();
    world.deviceB.edit(F, C2);
    world.settle();
    world.deviceB.move(F, B_PATH);
    world.settle();
    world.deviceB.edit(B_PATH, C3);
    world.settle();
    world.expect.head().toBe(103n);
    corruptDownloads(world, "A", 3);
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settle();

    world.expect.that("101 changed F's content, 102 moved it and 103 changed it to C3", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      return (
        history[1]?.seq === 101n &&
        history[1].contentHash === contentHash(C2) &&
        history[2]?.seq === 102n &&
        history[2].path === B_PATH &&
        history[3]?.seq === 103n &&
        history[3].contentHash === contentHash(C3)
      );
    });
    world.expect.wire(
      "A asked 3 times for entry 101's content, then for F's current revision",
      (wire) =>
        downloadSources(wire, "A", from).slice(0, 4).join(",") === "named,named,named,current",
    );
    world.expect.deviceFile("A", B_PATH).toHold(C3);
    world.expect.deviceFile("A", F).toBeAbsent();
    world.expect.queue("A").toHaveLength(0);
    world.expect.that("A sent no operation", () => sentBy(world, "A").length === 0);
    world.expect.cursor("A").toBe(103n);
    expectConverged(world);
  },
);

scenario(
  "SP-263",
  "a queued operation A cannot tell was sent is sent on start before any pull",
  (world) => {
    world.deviceA.crashAt("D4-sent", { outbound: "drop" });
    world.deviceA.edit(F, C2);
    world.settleUntil(deviceCrashed("A"));
    world.expect.crashReached("D4-sent");
    world.expect.that("O1, A's edit, is still queued", (truth) =>
      (deviceOf(truth, "A")?.queue ?? []).some((item) => item.contentHash === contentHash(C2)),
    );
    const restart = world.run.wire.length;
    world.deviceA.restart();
    world.settle();
    const edit = firstSent(world, "A", "edit");

    world.expect.wire("A's first sequenced request after starting is a push of O1", (wire) => {
      const first = wire.find(
        (record, index): record is Sent =>
          index >= restart &&
          record.event === "request-sent" &&
          record.device === "A" &&
          "nonce" in record.request,
      );
      return (
        first?.request.kind === "push" &&
        first.request.operations.some((operation) => operation.operationId === edit)
      );
    });
    world.expect.wire("every pull A sent after starting came after its push of O1", (wire) => {
      const pushed = wire.findIndex(
        (record, index) =>
          index >= restart &&
          record.event === "request-sent" &&
          record.device === "A" &&
          record.request.kind === "push" &&
          record.request.operations.some((operation) => operation.operationId === edit),
      );
      const pulls = pullsSent(wire, "A", restart);
      return pushed >= 0 && pulls.length > 0 && pulls.every((pull) => pull.index > pushed);
    });
    world.expect.outcome(edit ?? "O1", "committed");
    world.expect.serverFile(F).toHold(C2);
    expectConverged(world);
  },
);

scenario(
  "SP-285",
  "a blocked item for content and current revision that both failed clears once F is served intact",
  (world) => {
    // Three attempts at the named content, then one at F's current revision, all fail.
    corruptDownloads(world, "B", 4);
    world.deviceA.edit(F, C2);
    world.settle();
    world.expect.deviceFile("B", F).toHold(C1);
    world.expect.that("B recorded a blocked item for F", () =>
      blockedOn(world, "B").some((item) => item.fileId === BASELINE_FILE),
    );
    const from = world.run.wire.length;
    // Nothing is rewritten any more, so the server serves F's current revision intact.
    world.deviceB.resumeSync();
    world.settle();

    world.expect.wire("B fetched F's content again on its next sync", (wire) =>
      wire.some(
        (record, index) =>
          index >= from &&
          record.event === "response-sent" &&
          record.device === "B" &&
          record.response.kind === "download" &&
          record.response.hash === contentHash(C2),
      ),
    );
    world.expect.deviceFile("B", F).toHold(C2);
    world.expect.that("B's blocked item for F is cleared", () =>
      blockedOn(world, "B").every((item) => item.fileId !== BASELINE_FILE),
    );
    expectConverged(world);
  },
);

// T209: a duplicated push whose first response was lost.

function sequencedSent(wire: readonly WireRecord[], device: DeviceId): Sent[] {
  return wire.filter(
    (record): record is Sent =>
      record.event === "request-sent" && record.device === device && "nonce" in record.request,
  );
}

/** The counter of the last sequenced request the device sent, or 0 with none. */
function lastCounter(world: World, device: DeviceId): bigint {
  const last = sequencedSent(world.run.wire, device).at(-1)?.request;
  return last !== undefined && "nonce" in last ? last.nonce.counter : 0n;
}

/** The device syncs again and again until its last request carried this counter. */
function driveCounterTo(world: World, device: DeviceId, target: bigint): void {
  while (lastCounter(world, device) < target) {
    world.device(device).resumeSync();
    world.settle();
  }
}

scenario(
  "SP-241",
  "request-duplicate for a push delivered twice: no reconcile, a retry, and the original result",
  (world) => {
    driveCounterTo(world, "A", 6n);
    world.expect.that("A's last request carried counter 6", () => lastCounter(world, "A") === 6n);
    const from = world.run.wire.length;
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "push" },
      { kind: "duplicate", copies: 1, gapMs: 10 },
    );
    world.network.fault(
      { channel: "response", from: "server", to: "A", kind: "push-result" },
      { kind: "drop" },
    );
    world.deviceA.move(F, B_PATH);
    world.settle();
    const move = firstSent(world, "A", "move");
    const wire = world.run.wire;
    const answers7 = wire.filter(
      (record): record is Extract<WireRecord, { event: "response-sent" }> =>
        record.event === "response-sent" &&
        record.device === "A" &&
        record.response.requestCounter === 7n,
    );
    const duplicateArrived = wire.findIndex(
      (record, index) =>
        index >= from &&
        record.event === "response-arrived" &&
        record.device === "A" &&
        record.response.kind === "rejection" &&
        record.response.code === "request-duplicate" &&
        record.response.requestCounter === 7n,
    );
    const original = answers7
      .flatMap((record) => pushResults(record.response))
      .find((result) => result.operationId === move);

    world.expect.wire("A's push with counter 7 carried O1, its move of F", () =>
      sequencedSent(wire, "A").some(
        (record) =>
          record.request.kind === "push" &&
          record.request.nonce.counter === 7n &&
          record.request.operations.some((operation) => operation.operationId === move),
      ),
    );
    world.expect.wire(
      "the server committed the first copy and answered the second request-duplicate",
      () =>
        original?.outcome === "committed" &&
        answers7.some(
          (record) =>
            record.response.kind === "rejection" && record.response.code === "request-duplicate",
        ),
    );
    world.expect.wire(
      "the first response was lost and request-duplicate reached A",
      () =>
        duplicateArrived >= 0 &&
        !wire.some(
          (record) =>
            record.event === "response-arrived" &&
            record.device === "A" &&
            record.response.kind === "push-result" &&
            record.response.requestCounter === 7n,
        ),
    );
    world.expect.wire("A began no cold-start reconcile", () =>
      sequencedSent(wire, "A").every((record) => record.request.kind !== "cold-start-begin"),
    );
    world.expect.that("the ledger saw no reconcile from A", (_truth, ledger) =>
      ledger.log.reconcileStarts.every((start) => start.device !== "A"),
    );
    world.expect.wire("A then retried O1 with a higher counter", () =>
      sequencedSent(wire.slice(duplicateArrived), "A").some(
        (record) =>
          record.request.kind === "push" &&
          record.request.nonce.counter > 7n &&
          record.request.operations.some((operation) => operation.operationId === move),
      ),
    );
    world.expect.wire("A received the original result for its retry", () => {
      const received = wire
        .slice(duplicateArrived)
        .filter((record): record is Arrived => record.event === "response-arrived")
        .filter((record) => record.device === "A")
        .flatMap((record) => pushResults(record.response))
        .filter((result) => result.operationId === move);
      return (
        original !== undefined &&
        received.length > 0 &&
        received.every(
          (result) =>
            result.outcome === "committed" &&
            result.revision?.revision === original.revision?.revision &&
            result.position?.seq === original.position?.seq,
        )
      );
    });
    world.expect.outcome(move ?? "O1", "committed");
    world.expect.that("the move committed once", (truth) => revisionsOf(truth, move).length === 1);
    expectConverged(world);
  },
);

// T209: a continuation pull inside a folder move.

const FOLDER_FILES = 150;

function srcPath(index: number): VaultPath {
  return `src/${String(index).padStart(3, "0")}.md` as VaultPath;
}

scenario(
  "SP-264",
  "after the first 100 members of a folder move, B's next pull names its cursor and member 100",
  (world) => {
    for (let index = 1; index <= FOLDER_FILES; index++) {
      world.deviceA.create(srcPath(index), `src note ${index}`);
    }
    world.settle();
    const before = world.run.head() as bigint;
    world.expect.cursor("B").toBe(before);
    const move = before + 1n;
    const from = world.run.wire.length;
    world.deviceA.moveFolder("src", "dst");
    world.settle();

    const wire = world.run.wire;
    const movePages = pagesArrived(wire, "B", from).filter((at) =>
      at.page.entries.some((entry) => entry.seq === move),
    );
    const membersOf = (page: PullPage) =>
      page.entries.filter((entry) => entry.seq === move).flatMap((entry) => entry.members);
    const first = movePages[0];
    const second = movePages[1];
    const nextPull =
      first === undefined
        ? undefined
        : pullsSent(wire, "B", first.index).find((pull) => pull.index > first.index);

    world.expect.wire(
      "B's first page of the move carried its first 100 members and offered no cursor inside it",
      () =>
        first !== undefined &&
        membersOf(first.page).length === 100 &&
        first.page.end.seq === before &&
        first.page.continuation?.seq === move &&
        first.page.continuation.memberOffset === 100,
    );
    world.expect.wire(
      "B's next pull named cursor at the entry before the move and member offset 100",
      () => nextPull?.request.cursor?.seq === before && nextPull.request.memberOffset === 100,
    );
    world.expect.wire("the next page continued from member 101 to the last", () => {
      if (first === undefined || second === undefined) return false;
      const seen = new Set(membersOf(first.page).map((member) => member.file as string));
      const rest = membersOf(second.page);
      return (
        rest.length === FOLDER_FILES - 100 &&
        rest.every((member) => !seen.has(member.file)) &&
        movePages.length === 2
      );
    });
    world.expect.cursor("B").toBe(move);
    expectConverged(world);
  },
);

// T209: an offer acknowledged under the epoch of the reconcile.

const NEW_PATH = "notes/new.md" as VaultPath;
const NEW_CONTENT = "new content";

scenario(
  "SP-271",
  "an offer result carrying E2 with an acknowledging outcome is A's acknowledgement under E1",
  (world) => {
    world.server.crash();
    world.deviceA.create(NEW_PATH, NEW_CONTENT);
    world.settle();
    world.server.replaceSecret();
    world.server.restart();
    const e1 = world.baseline?.epoch;
    // Run until the decided result of A's offer of notes/new.md reaches A.
    const decided = () =>
      world.run.wire.find(
        (record): record is Arrived =>
          record.event === "response-arrived" &&
          record.device === "A" &&
          record.response.kind === "offer-result" &&
          record.response.results.some((result) => result.outcome === "committed"),
      );
    for (let round = 0; round < 10 && decided() === undefined; round++) {
      world.settleUntil(responseArrived("A", "offer-result"));
    }
    const arrived = decided();
    const heldEpoch = world.run.deviceDoubles("A").store.load();
    const begin = sequencedSent(world.run.wire, "A").find(
      (record) => record.request.kind === "cold-start-begin",
    );
    const begun = world.run.wire.find(
      (record): record is Arrived =>
        record.event === "response-arrived" &&
        record.device === "A" &&
        record.response.kind === "cold-start-begun",
    );
    world.settle();
    const offer = arrived?.response.kind === "offer-result" ? arrived.response.results[0] : null;

    world.expect.that(
      "the server's epoch is now E2, not E1",
      (truth) => e1 !== undefined && truth.server.currentEpoch !== e1,
    );
    world.expect.wire("A began its cold-start reconcile under E2", () => {
      return begin !== undefined && begun !== undefined && begun.response.epoch !== e1;
    });
    world.expect.that(
      "A still held E1 when the result of its offer arrived",
      () => "state" in heldEpoch && heldEpoch.state.epoch?.epoch === e1,
    );
    world.expect.wire(
      "the offer's result carried E2 with the outcome committed",
      () =>
        arrived !== undefined &&
        arrived.response.epoch === begun?.response.epoch &&
        offer?.outcome === "committed",
    );
    world.expect.acknowledged(offer?.operationId ?? "offer");
    world.expect.that("A binds notes/new.md as the committed file", (truth) =>
      offer?.file === undefined ? false : boundAt(truth, "A", offer.file, NEW_PATH),
    );
    world.expect.that("A offered notes/new.md under one operation only", () =>
      sequencedSent(world.run.wire, "A")
        .flatMap((record) => (record.request.kind === "offer" ? record.request.offers : []))
        .filter((candidate) => candidate.path === NEW_PATH)
        .every((candidate) => candidate.operationId === offer?.operationId),
    );
    world.expect.serverFile(NEW_PATH).toHold(NEW_CONTENT);
    expectConverged(world);
  },
);

// T210: path edges.

const PROJECTS = "projects" as VaultPath;
const PROJECTS_X = "projects/x.md" as VaultPath;
const X_CONTENT = "content of projects/x.md";
const LOCAL_PROJECTS = "A's own file named projects";

scenario(
  "SP-243",
  "a create at projects/x.md while a live file is at projects is path-collision, and nothing is created",
  (world) => {
    holdNextPush(world);
    world.deviceA.create(PROJECTS_X, X_CONTENT);
    world.deviceB.create(PROJECTS, LOCAL_PROJECTS);
    world.settleUntil(responseArrived("A", "push-result"));
    const create = firstSent(world, "A", "create");

    world.expect.that("a live file is at projects when A's create is decided", (truth) => {
      const blocker = liveAt(truth, PROJECTS);
      return blocker !== undefined && blocker.seq === 101n;
    });
    world.expect.that(
      "A pushed a create at projects/x.md",
      () => sentBy(world, "A", "create")[0]?.path === PROJECTS_X,
    );
    world.expect.outcome(create ?? "O1", "path-collision");
    world.expect.that(
      "no file is created",
      (truth) => revisionsOf(truth, create).length === 0 && liveAt(truth, PROJECTS_X) === undefined,
    );
    world.expect.revisionsHolding(X_CONTENT).toHaveLength(0);
    world.expect.serverFile(PROJECTS).toHold(LOCAL_PROJECTS);
    world.settle();
    world.expect.deviceFile("A", PROJECTS_X).toHold(X_CONTENT);
  },
);

scenario(
  "SP-244",
  "a move of F to projects while a live file is at projects/x.md is path-collision, and F stays",
  (world) => {
    holdNextPush(world);
    world.deviceA.move(F, PROJECTS);
    world.deviceB.create(PROJECTS_X, X_CONTENT);
    world.settleUntil(responseArrived("A", "push-result"));
    const move = firstSent(world, "A", "move");

    world.expect.that("a live file is at projects/x.md when A's move is decided", (truth) => {
      const blocker = liveAt(truth, PROJECTS_X);
      return blocker !== undefined && blocker.seq === 101n;
    });
    world.expect.outcome(move ?? "O1", "path-collision");
    world.expect.that(
      "the move created no revision",
      (truth) => revisionsOf(truth, move).length === 0,
    );
    world.expect.that("F stays at notes/a.md", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return latest?.state === "live" && latest.path === F && latest.seq === 100n;
    });
    world.expect.serverFile(F).toHold(C1);
    world.expect.serverFile(PROJECTS_X).toHold(X_CONTENT);
    world.settle();
  },
);

scenario(
  "SP-245",
  "a lost state's local file at projects, with a live projects/x.md, is offered as a conflict copy",
  (world) => {
    world.deviceB.create(PROJECTS_X, X_CONTENT);
    world.settle();
    world.expect.deviceFile("A", PROJECTS_X).toHold(X_CONTENT);
    world.wipeDevice("A");
    // While A is down its folder becomes a file of the same name, with no vault event.
    world.deviceA.evict(PROJECTS_X);
    world.deviceA.changeUnseen(PROJECTS, LOCAL_PROJECTS);
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settle();

    const offered = world.run.wire
      .slice(from)
      .flatMap((record) =>
        record.event === "request-sent" && record.device === "A" && record.request.kind === "offer"
          ? record.request.offers.filter(
              (offer) =>
                offer.path === PROJECTS && offer.content.hash === contentHash(LOCAL_PROJECTS),
            )
          : [],
      );
    const result = resultOf(world, "A", offered[0]?.operationId);

    world.expect.wire("A offered its local file at projects", () => offered.length > 0);
    world.expect.outcome(offered[0]?.operationId ?? "offer", "conflict-copy");
    world.expect.that(
      "the result names a copy file other than projects",
      () => result?.copy !== undefined && result.copy.path !== PROJECTS,
    );
    world.expect.serverFile(PROJECTS_X).toHold(X_CONTENT);
    world.expect.that("A's content is a live file of its own", (truth) =>
      liveFiles(truth).some(
        (revision) =>
          revision.contentHash === contentHash(LOCAL_PROJECTS) && revision.path !== PROJECTS_X,
      ),
    );
    world.expect.serverFile(result?.copy?.path ?? "copy-path").toHold(LOCAL_PROJECTS);
  },
);

scenario(
  "SP-246",
  "a merge of an opaque file is merge-rejected, creates no revision, and A then pushes a conflict copy",
  (world) => {
    holdNextPush(world);
    world.deviceA.edit(F, C2);
    world.deviceB.edit(F, C3);
    world.settle();
    const merge = sentBy(world, "A", "merge")[0];
    const copy = sentBy(world, "A", "conflict-copy")[0];

    world.expect.that("A pushed a merge operation for F", () => merge?.file === BASELINE_FILE);
    world.expect.outcome(merge?.operationId ?? "O2", "merge-rejected");
    world.expect.that(
      "the merge created no revision",
      (truth) => revisionsOf(truth, merge?.operationId).length === 0,
    );
    world.expect.revisionsHolding(C4).toHaveLength(0);
    world.expect.wire("A then pushed a conflict copy, after the merge's result", (wire) => {
      const rejected = wire.findIndex(
        (record) =>
          record.event === "response-arrived" &&
          record.device === "A" &&
          pushResults(record.response).some(
            (result) =>
              result.operationId === merge?.operationId && result.outcome === "merge-rejected",
          ),
      );
      const copied = wire.findIndex(
        (record) =>
          record.event === "request-sent" &&
          record.device === "A" &&
          record.request.kind === "push" &&
          record.request.operations.some(
            (operation) => operation.operationId === copy?.operationId,
          ),
      );
      return copy !== undefined && rejected >= 0 && copied > rejected;
    });
    world.expect.that("C2 and C3 are both live on the server", (truth) => {
      const live = liveFiles(truth);
      return (
        live.some((revision) => revision.contentHash === contentHash(C2)) &&
        live.some((revision) => revision.contentHash === contentHash(C3))
      );
    });
    expectConverged(world);
  },
  {
    world: {
      merge: mergeOf({ path: F, base: C1, device: C2, server: C3, merged: C4 }),
      serverMerge: { opaquePaths: [F] },
    },
  },
);

scenario(
  "SP-261",
  "a create at ../outside.md is path-rejected, and no file is created",
  (world) => {
    const outside = "../outside.md" as VaultPath;
    world.deviceA.create(outside, C2);
    world.settle();
    const create = sentBy(world, "A", "create")[0];

    world.expect.that(
      "the path interface rejects ../outside.md as escaping the vault",
      () => !world.run.paths.check(outside).ok,
    );
    world.expect.that("A pushed a create at ../outside.md", () => create?.path === outside);
    world.expect.outcome(create?.operationId ?? "O1", "path-rejected");
    world.expect.that("no file is created", (truth) =>
      create === undefined
        ? false
        : revisionsOf(truth, create.operationId).length === 0 &&
          liveAt(truth, outside) === undefined,
    );
    world.expect.revisionsHolding(C2).toHaveLength(0);
    world.expect.journal().toHaveLength(1);
  },
);

/**
 * A's create of its own file at projects is path-rejected, so A keeps the local file as a blocked
 * item. Then, while A is down, B commits projects/x.md at 101 and edits F to C2 at 102.
 */
function blockedProjectsThen101And102(world: World): void {
  world.deviceA.create(PROJECTS, LOCAL_PROJECTS);
  world.settle();
  world.deviceA.crash();
  world.deviceB.create(PROJECTS_X, X_CONTENT);
  world.settle();
  world.deviceB.edit(F, C2);
  world.settle();
  world.expect.head().toBe(102n);
}

scenario(
  "SP-283",
  "once the user moves the local projects away, A downloads projects/x.md and clears its blocked item",
  (world) => {
    blockedProjectsThen101And102(world);
    world.deviceA.restart();
    world.settle();
    world.expect.that("A recorded a blocked item for projects/x.md", () =>
      blockedOn(world, "A").some((item) => item.path === PROJECTS_X),
    );
    world.deviceA.move(PROJECTS, "projects.md");
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settle();

    world.expect.wire("A downloaded the current revision of projects/x.md", (wire) =>
      wire.some(
        (record, index) =>
          index >= from &&
          record.event === "response-sent" &&
          record.device === "A" &&
          record.response.kind === "download" &&
          record.response.hash === contentHash(X_CONTENT),
      ),
    );
    world.expect.deviceFile("A", PROJECTS_X).toHold(X_CONTENT);
    world.expect.that("A's blocked item for projects/x.md is cleared", () =>
      blockedOn(world, "A").every((item) => item.path !== PROJECTS_X),
    );
    world.expect.deviceFile("A", "projects.md").toHold(LOCAL_PROJECTS);
  },
  { world: { paths: { rejected: [PROJECTS] } } },
);

scenario(
  "SP-278",
  "a pull past projects/x.md, blocked by A's local projects, keeps the file and applies entry 102",
  (world) => {
    blockedProjectsThen101And102(world);
    world.expect.that("A holds projects as a blocked local file", () =>
      blockedOn(world, "A").some((item) => item.path === PROJECTS && item.fileId === null),
    );
    world.expect.cursor("A").toBe(100n);
    world.deviceA.restart();
    world.settle();
    const x = liveAt(world.truth(), PROJECTS_X);

    world.expect.that("A pulled from 100 and received 101 and 102", () =>
      firstPullFrom100Brought(world, "A", [101n, 102n]),
    );
    world.expect.deviceFile("A", PROJECTS).toHold(LOCAL_PROJECTS);
    world.expect.deviceFile("A", PROJECTS_X).toBeAbsent();
    world.expect.that("A recorded a blocked item for projects/x.md", () =>
      blockedOn(world, "A").some(
        (item) => item.path === PROJECTS_X && x !== undefined && item.fileId === x.file,
      ),
    );
    world.expect.deviceFile("A", F).toHold(C2);
    world.expect.cursor("A").toBe(102n);
  },
  { world: { paths: { rejected: [PROJECTS] } } },
);

// T210: paths only the server places outside the synced set.

/** Only the server reports `.trash/` outside the synced set, so A sends what it records there. */
const SERVER_TRASH = { world: { serverPaths: { outsideSyncedSet: [".trash"] } } } as const;
const TRASH_N = ".trash/n.md" as VaultPath;
const N_CONTENT = "content of .trash/n.md";

/** The operations of a device's offers, after this wire index, at this path with this content. */
function offersAt(world: World, device: DeviceId, path: VaultPath, content: Content, from = 0) {
  return world.run.wire
    .slice(from)
    .flatMap((record) =>
      record.event === "request-sent" && record.device === device && record.request.kind === "offer"
        ? record.request.offers.filter(
            (offer) => offer.path === path && offer.content.hash === contentHash(content),
          )
        : [],
    );
}

scenario(
  "SP-295",
  "a create at .trash/n.md, outside the synced set, is path-rejected and A's local file is untouched",
  (world) => {
    world.deviceA.create(TRASH_N, N_CONTENT);
    world.settleUntil(responseArrived("A", "push-result"));
    const create = firstSent(world, "A", "create");

    world.expect.that(
      "A pushed a create at .trash/n.md",
      () => sentBy(world, "A", "create")[0]?.path === TRASH_N,
    );
    world.expect.outcome(create ?? "O1", "path-rejected");
    world.expect.that(
      "no file is created",
      (truth) => revisionsOf(truth, create).length === 0 && liveAt(truth, TRASH_N) === undefined,
    );
    world.expect.revisionsHolding(N_CONTENT).toHaveLength(0);
    world.expect.deviceFile("A", TRASH_N).toHold(N_CONTENT);
  },
  SERVER_TRASH,
);

scenario(
  "SP-296",
  "a lost state's local file at .trash/n.md is offered, path-rejected, and kept as a blocked item",
  (world) => {
    world.wipeDevice("A");
    world.deviceA.changeUnseen(TRASH_N, N_CONTENT);
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settle();
    const offered = offersAt(world, "A", TRASH_N, N_CONTENT, from);

    world.expect.wire("A offered its local file at .trash/n.md", () => offered.length > 0);
    world.expect.outcome(offered[0]?.operationId ?? "offer", "path-rejected");
    world.expect.that(
      "no file is created",
      (truth) =>
        liveAt(truth, TRASH_N) === undefined &&
        liveFiles(truth).every((revision) => revision.contentHash !== contentHash(N_CONTENT)),
    );
    world.expect.revisionsHolding(N_CONTENT).toHaveLength(0);
    world.expect.deviceFile("A", TRASH_N).toHold(N_CONTENT);
    world.expect.that("A keeps .trash/n.md as a blocked item", () =>
      blockedOn(world, "A").some((item) => item.path === TRASH_N && item.fileId === null),
    );
  },
  SERVER_TRASH,
);

const TRASH_A = ".trash/a.md" as VaultPath;
const TRASH_HOLD = holdIdFromBytes(new Uint8Array(16).fill(0x47));

scenario(
  "SP-247",
  "a move of F into .trash/, outside the synced set, with the guard answering hold, is delete-held and F stays",
  (world) => {
    world.server.holdDeletesOf(BASELINE_FILE, TRASH_HOLD);
    world.deviceA.move(F, TRASH_A);
    world.settleUntil(responseArrived("A", "push-result"));
    const move = sentBy(world, "A", "move")[0];

    world.expect.that(
      "A pushed a move of F to .trash/a.md with base R1",
      () =>
        move?.file === BASELINE_FILE && move.path === TRASH_A && move.base === BASELINE_REVISION,
    );
    world.expect.outcome(move?.operationId ?? "O1", "delete-held");
    world.expect.that(
      "F stays live at notes/a.md",
      (truth) =>
        latestOf(truth, BASELINE_FILE)?.state === "live" &&
        latestOf(truth, BASELINE_FILE)?.path === F,
    );
    world.expect.that(
      "no move revision exists",
      (truth) =>
        revisionsOf(truth, move?.operationId).length === 0 &&
        historyOf(truth, BASELINE_FILE).every((revision) => revision.entryKind !== "move"),
    );
  },
  SERVER_TRASH,
);
