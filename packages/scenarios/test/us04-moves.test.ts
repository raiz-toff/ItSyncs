/**
 * User Story 4: moves and folder renames keep a file's identity. Single moves against concurrent
 * edits, moves and deletes (T146: SP-092 to SP-101), folder moves as one operation, with skipped
 * members and collisions (T147: SP-102 to SP-112), and moves applied over local work and moves out
 * of the synced set (T148: SP-113 to SP-115).
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the ghost ledger, and the messages
 * that really crossed the wire, never what a machine says about itself.
 *
 * How a stale move is made. As in User Story 3, the pushing device's next push is held on the
 * network (`delayNextPush`) while the other device changes F, so the other change commits first and
 * the held push, still based on R1, reaches the server after it. The held device knows nothing of
 * the other change when it acts, so its vault never sees the path the other change took.
 *
 * Folder scenarios first have A create the members, each one entry, and let every node sync them:
 * `old/x.md` and `old/y.md` at 101 and 102, so a member's base is its create revision, which the
 * spec calls R1 for that file.
 *
 * SP-103 makes its 2,000 files with real creates from A while B is down, since every step's
 * invariant checks grow with the vault. B pulls everything when the run heals at the end.
 *
 * SP-104 needs one folder move whose members swap two paths. No single vault rename produces that,
 * so while A is down its user makes the swap as one scripted folder move (`scriptFolderMove`): the
 * files swap in A's vault, the ledger records each member's move as the user's own, and the folder
 * move waits in A's durable queue, which A sends once it is back. B then applies the swap.
 *
 * Operation labels. `O1` in the spec names the operation the scenario is about, while the ledger
 * numbers every device's operations together. So these scenarios find each device's operations by
 * kind in what it really sent (`sentBy`), and name them in each assertion's description.
 *
 * Telling the user. A `move-stale` result is reported to the user, under a message code the device
 * chooses. The check accepts a message whose code or reason names `move-stale` (`toldUser`).
 */
import type {
  DeviceId,
  Operation,
  OperationResult,
  PresentedEntry,
  PullPage,
  VaultPath,
} from "@obsidockd/protocol";
import type { SentOperation, TrueRevision, TrueState, WireRecord } from "@obsidockd/sim-kernel";
import {
  BASELINE_CONTENT,
  BASELINE_FILE,
  BASELINE_PATH,
  BASELINE_REVISION,
} from "#src/baseline.js";
import { scenario } from "#src/scenario.js";
import { type Content, contentHash, requestSent, responseArrived, type World } from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const F: VaultPath = BASELINE_PATH;
const B_PATH = "notes/b.md" as VaultPath;
const C_PATH = "notes/c.md" as VaultPath;

/** Long enough for the other device's whole change, push, upload and commit to land first. */
const HELD_MS = 3_000;

// Making changes race.

/** The device's next push is held on the network, so changes made meanwhile reach the server first. */
function delayNextPush(world: World, device: DeviceId = "A"): void {
  world.network.fault(
    { channel: "request", from: device, to: "server", kind: "push" },
    { kind: "delay", byMs: HELD_MS },
  );
}

/**
 * A's change of F is held while B's change commits first. Returns once the decided result of A's
 * push has reached A. A deferred result such as `content-missing` is not a decision, so the run
 * goes on past it.
 */
function aRacesB(world: World, aChange: () => void, bChange: () => void): void {
  delayNextPush(world);
  aChange();
  bChange();
  world.settleUntil(responseArrived("A", "push-result"));
}

// Reading the wire.

type Arrived = Extract<WireRecord, { event: "response-arrived" }>;
type Sent = Extract<WireRecord, { event: "request-sent" }>;

function pushResults(response: unknown): readonly OperationResult[] {
  const value = response as { kind?: string; results?: OperationResult[] };
  return value.kind === "push-result" ? (value.results ?? []) : [];
}

/** The decided result of an operation that reached a device first, or null. */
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

/** The operation as the device first put it on the wire. */
function operationSent(world: World, operation: string | undefined): Operation | null {
  if (operation === undefined) return null;
  for (const record of world.run.wire) {
    if (record.event !== "request-sent" || record.request.kind !== "push") continue;
    const found = (
      record as Sent & { request: { operations: Operation[] } }
    ).request.operations.find((candidate) => candidate.operationId === operation);
    if (found !== undefined) return found;
  }
  return null;
}

/** The downloads the server answered for a device. */
function downloadsSent(wire: readonly WireRecord[], device: DeviceId): number {
  return wire.filter(
    (record) =>
      record.event === "response-sent" &&
      record.device === device &&
      record.response.kind === "download",
  ).length;
}

/** Every pull page that reached any device and presents the entry at `seq`. */
function pagesWith(wire: readonly WireRecord[], seq: bigint): PullPage[] {
  return wire.flatMap((record) =>
    record.event === "response-arrived" &&
    record.response.kind === "pull-page" &&
    (record.response as PullPage).entries.some((entry) => entry.seq === seq)
      ? [record.response as PullPage]
      : [],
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

/** The file whose latest revision is live at this path, or undefined. */
function liveAt(truth: TrueState, path: string): TrueRevision | undefined {
  const files = new Set(truth.server.revisions.map((revision) => revision.file as string));
  return [...files]
    .map((file) => latestOf(truth, file))
    .find((revision) => revision?.state === "live" && revision.path === path);
}

function deviceOf(truth: TrueState, device: DeviceId): TrueState["devices"][number] | undefined {
  return truth.devices.find((candidate) => candidate.device === device);
}

/** A queued operation on the device holds this content. */
function queuedHolding(
  truth: TrueState,
  device: DeviceId,
  content: Content,
  kind?: string,
): boolean {
  const hash = contentHash(content);
  return (deviceOf(truth, device)?.queue ?? []).some(
    (item) => item.contentHash === hash && (kind === undefined || item.kind === kind),
  );
}

/** The device showed its user a message about this outcome, by code or by reason. */
function toldUser(world: World, device: DeviceId, outcome: string): boolean {
  return world.run
    .userMessages(device)
    .some(
      (record) =>
        record.kind === "notify" && (record.code === outcome || record.detail.reason === outcome),
    );
}

/** The device reports a blocked item for this file at this path. */
function blockedAt(
  truth: TrueState,
  device: DeviceId,
  file: string | undefined,
  path: VaultPath,
): boolean {
  return (deviceOf(truth, device)?.items ?? []).some(
    (item) => item.kind === "blocked" && item.file === file && item.path === path,
  );
}

/** Every device holds exactly the server's live files, each with its current content. */
function converged(truth: TrueState): boolean {
  const files = new Set(truth.server.revisions.map((revision) => revision.file as string));
  const live = [...files]
    .map((file) => latestOf(truth, file))
    .filter((revision): revision is TrueRevision => revision?.state === "live");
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

// T146: single moves against concurrent edits, moves and deletes.

scenario(
  "SP-092",
  "a move keeps F's file ID and history, and B moves it without a download",
  (world) => {
    world.deviceA.move(F, B_PATH);
    world.settle();
    const move = firstSent(world, "A", "move");

    world.expect.that("A pushed a move of F to notes/b.md based on R1", () => {
      const sent = sentBy(world, "A", "move")[0];
      return sent?.file === BASELINE_FILE && sent.base === BASELINE_REVISION;
    });
    world.expect.outcome(move ?? "O1", "committed");
    world.expect.that("F keeps F1, with R1 then the move in its history", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      const made = revisionsOf(truth, move);
      return (
        history.length === 2 &&
        history[0]?.revisionId === BASELINE_REVISION &&
        history[0].path === F &&
        history[1]?.path === B_PATH &&
        history[1].contentHash === contentHash(C1) &&
        made.length === 1 &&
        made[0]?.file === BASELINE_FILE
      );
    });
    world.expect.serverFile(B_PATH).toHold(C1);
    world.expect.serverFile(F).toBeAbsent();
    world.expect.deviceFile("B", B_PATH).toHold(C1);
    world.expect.deviceFile("B", F).toBeAbsent();
    world.expect.that("B's binding of F1 is at notes/b.md", (truth) =>
      (deviceOf(truth, "B")?.bindings ?? []).some(
        (binding) => binding.file === BASELINE_FILE && binding.path === B_PATH,
      ),
    );
    world.expect.wire("B downloaded nothing", (wire) => downloadsSent(wire, "B") === 0);
    expectConverged(world);
  },
);

scenario(
  "SP-093",
  "a new file at F's old path gets a new file ID, and F's history is unchanged",
  (world) => {
    world.deviceA.move(F, B_PATH);
    world.settle();
    world.deviceA.create(F, C2);
    world.settle();
    const create = firstSent(world, "A", "create");

    world.expect.outcome(create ?? "O2", "committed");
    world.expect.that("the file at notes/a.md has a file ID other than F1", (truth) => {
      const made = liveAt(truth, F);
      return made !== undefined && made.file !== BASELINE_FILE && made.operationId === create;
    });
    world.expect.serverFile(F).toHold(C2);
    world.expect.that("F's history is still R1 then the move, at notes/b.md", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      return (
        history.length === 2 &&
        history[0]?.revisionId === BASELINE_REVISION &&
        history[1]?.path === B_PATH &&
        history[1].state === "live" &&
        history[1].contentHash === contentHash(C1)
      );
    });
    world.expect.serverFile(B_PATH).toHold(C1);
    expectConverged(world);
  },
);

scenario(
  "SP-094",
  "a move based on R1 after B's edit R2 commits, and F holds C2 at notes/b.md",
  (world) => {
    aRacesB(
      world,
      () => world.deviceA.move(F, B_PATH),
      () => world.deviceB.edit(F, C2),
    );
    const move = firstSent(world, "A", "move");

    world.expect.that("A pushed the move based on R1", () => {
      const sent = sentBy(world, "A", "move")[0];
      return sent?.base === BASELINE_REVISION;
    });
    world.expect.that("B's edit R2 committed before the move", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      return history[1]?.contentHash === contentHash(C2) && history[1].path === F;
    });
    world.expect.outcome(move ?? "O1", "committed");
    world.expect.serverFile(B_PATH).toHold(C2);
    world.expect.serverFile(F).toBeAbsent();
    expectConverged(world);
    world.expect.deviceFile("A", B_PATH).toHold(C2);
    world.expect.deviceFile("B", B_PATH).toHold(C2);
  },
);

scenario(
  "SP-095",
  "an edit based on R1 after B's move R2 commits at notes/b.md with no conflict",
  (world) => {
    delayNextPush(world);
    world.deviceA.edit(F, C2);
    world.deviceB.move(F, B_PATH);
    world.settle();
    const edit = firstSent(world, "A", "edit");
    const result = resultOf(world, "A", edit);

    world.expect.that("A pushed edit O1 of F based on R1 holding C2", () => {
      const sent = sentBy(world, "A", "edit")[0];
      return (
        sent?.file === BASELINE_FILE &&
        sent.base === BASELINE_REVISION &&
        sent.contentHash === contentHash(C2)
      );
    });
    world.expect.that("B's move R2 committed before O1 was decided", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      return history[1]?.path === B_PATH && history[1].contentHash === contentHash(C1);
    });
    world.expect.outcome(edit ?? "O1", "committed");
    world.expect.that(
      "the result of O1 names the current path notes/b.md",
      () => result?.currentPath === B_PATH,
    );
    world.expect.serverFile(B_PATH).toHold(C2);
    world.expect.serverFile(F).toBeAbsent();
    world.expect.that("no conflict copy exists", (truth) =>
      truth.server.revisions.every((revision) => revision.entryKind !== "conflict-copy"),
    );
    expectConverged(world);
    world.expect.deviceFile("A", B_PATH).toHold(C2);
    world.expect.deviceFile("A", F).toBeAbsent();
  },
);

scenario(
  "SP-096",
  "a move to notes/c.md after B's move to notes/b.md is move-stale, and A follows",
  (world) => {
    aRacesB(
      world,
      () => world.deviceA.move(F, C_PATH),
      () => world.deviceB.move(F, B_PATH),
    );
    const move = firstSent(world, "A", "move");
    const result = resultOf(world, "A", move);

    world.expect.that("A pushed a move of F to notes/c.md based on R1", () => {
      const sent = sentBy(world, "A", "move")[0];
      const op = operationSent(world, sent?.operationId);
      return sent?.base === BASELINE_REVISION && op?.kind === "move" && op.toPath === C_PATH;
    });
    world.expect.outcome(move ?? "O1", "move-stale");
    world.expect.that(
      "the move-stale result names notes/b.md",
      () => result?.currentPath === B_PATH,
    );
    world.expect.that(
      "the move created no revision",
      (truth) => revisionsOf(truth, move).length === 0,
    );
    world.expect.serverFile(B_PATH).toHold(C1);
    world.expect.serverFile(C_PATH).toBeAbsent();
    world.settle();
    world.expect.deviceFile("A", B_PATH).toHold(C1);
    world.expect.deviceFile("A", C_PATH).toBeAbsent();
    world.expect.that("A told its user the move was stale", () =>
      toldUser(world, "A", "move-stale"),
    );
    expectConverged(world);
  },
);

scenario(
  "SP-097",
  "the same move as B's already committed is already-present and adds nothing",
  (world) => {
    aRacesB(
      world,
      () => world.deviceA.move(F, B_PATH),
      () => world.deviceB.move(F, B_PATH),
    );
    const move = firstSent(world, "A", "move");

    world.expect.that(
      "A pushed its move based on R1",
      () => sentBy(world, "A", "move")[0]?.base === BASELINE_REVISION,
    );
    world.expect.outcome(move ?? "O1", "already-present");
    world.expect.that(
      "A's move created no revision",
      (truth) => revisionsOf(truth, move).length === 0,
    );
    world.expect.that(
      "F has exactly R1 and B's move",
      (truth) => historyOf(truth, BASELINE_FILE).length === 2,
    );
    world.expect.journal().toHaveLength(2);
    world.expect.serverFile(B_PATH).toHold(C1);
    expectConverged(world);
  },
);

scenario(
  "SP-098",
  "a delete based on R1 after B's move is delete-stale, and F stays live",
  (world) => {
    aRacesB(
      world,
      () => world.deviceA.remove(F),
      () => world.deviceB.move(F, B_PATH),
    );
    const remove = firstSent(world, "A", "delete");

    world.expect.that("A pushed a delete of F based on R1", () => {
      const sent = sentBy(world, "A", "delete")[0];
      return sent?.file === BASELINE_FILE && sent.base === BASELINE_REVISION;
    });
    world.expect.outcome(remove ?? "O1", "delete-stale");
    world.expect.that("no delete revision exists", (truth) =>
      truth.server.revisions.every((revision) => revision.state !== "deleted"),
    );
    world.expect.that("F is live at notes/b.md", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return latest?.state === "live" && latest.path === B_PATH;
    });
    world.expect.serverFile(B_PATH).toHold(C1);
    expectConverged(world);
  },
);

scenario(
  "SP-099",
  "a move based on R1 after B's delete is move-stale, and F stays deleted",
  (world) => {
    aRacesB(
      world,
      () => world.deviceA.move(F, B_PATH),
      () => world.deviceB.remove(F),
    );
    const move = firstSent(world, "A", "move");

    world.expect.that(
      "A pushed its move based on R1",
      () => sentBy(world, "A", "move")[0]?.base === BASELINE_REVISION,
    );
    world.expect.outcome(move ?? "O1", "move-stale");
    world.expect.that(
      "the move created no revision",
      (truth) => revisionsOf(truth, move).length === 0,
    );
    world.expect.that(
      "F's latest revision is B's delete",
      (truth) => latestOf(truth, BASELINE_FILE)?.state === "deleted",
    );
    world.expect.serverFile(B_PATH).toBeAbsent();
    world.expect.serverFile(F).toBeAbsent();
    world.expect.that(
      "C1 is still restorable from F's history",
      (truth) =>
        historyOf(truth, BASELINE_FILE).some(
          (revision) =>
            revision.revisionId === BASELINE_REVISION && revision.contentHash === contentHash(C1),
        ) &&
        truth.server.blobs.some((blob) => blob.contentHash === contentHash(C1) && blob.readable),
    );
    world.settle();
    world.expect.that(
      "F is still deleted once every device has settled",
      (truth) => latestOf(truth, BASELINE_FILE)?.state === "deleted",
    );
  },
);

scenario("SP-100", "a move onto G's path is path-collision, and nothing changes", (world) => {
  const G = "content of G";
  aRacesB(
    world,
    () => world.deviceA.move(F, B_PATH),
    () => world.deviceB.create(B_PATH, G),
  );
  const move = firstSent(world, "A", "move");
  const result = resultOf(world, "A", move);

  world.expect.outcome(move ?? "O1", "path-collision");
  world.expect.that("the result names notes/b.md", () =>
    (result?.collidingPaths ?? []).includes(B_PATH),
  );
  world.expect.that(
    "the move created no revision",
    (truth) => revisionsOf(truth, move).length === 0,
  );
  world.expect.that("F is still R1 at notes/a.md", (truth) => {
    const history = historyOf(truth, BASELINE_FILE);
    return history.length === 1 && history[0]?.path === F;
  });
  world.expect.that("G is unchanged at notes/b.md", (truth) => {
    const g = liveAt(truth, B_PATH);
    return g !== undefined && g.file !== BASELINE_FILE && historyOf(truth, g.file).length === 1;
  });
  world.expect.serverFile(F).toHold(C1);
  world.expect.serverFile(B_PATH).toHold(G);
  world.expect.deviceFile("A", B_PATH).toHold(C1);
  // The result has reached A; the notice is an effect A performs once it has applied it.
  world.settle();
  // FR-044: A's local file stays where the user moved it, as a blocked item, and A says so.
  world.expect.deviceFile("A", B_PATH).toHold(C1);
  world.expect.deviceFile("A", F).toBeAbsent();
  world.expect.that("A keeps F at notes/b.md as a blocked item", (truth) =>
    blockedAt(truth, "A", BASELINE_FILE, B_PATH),
  );
  world.expect.userNotified("A", "blocked-item", "path-collision");
});

scenario(
  "SP-101",
  "a move to Notes/A.md, the same canonical key, commits and keeps the new spelling",
  (world) => {
    const spelled = "Notes/A.md" as VaultPath;
    world.deviceA.move(F, spelled);
    world.settle();
    const move = firstSent(world, "A", "move");

    world.expect.outcome(move ?? "O1", "committed");
    world.expect.that("F's path is Notes/A.md, spelled as A moved it", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return latest?.path === spelled && latest.state === "live";
    });
    world.expect.serverFile(spelled).toHold(C1);
    world.expect.serverFile(F).toBeAbsent();
    expectConverged(world);
  },
);

// T147: folder moves as one operation.

const OLD = "old";
const NEW = "new";
const X_OLD = "old/x.md" as VaultPath;
const Y_OLD = "old/y.md" as VaultPath;
const Z_OLD = "old/z.md" as VaultPath;
const X_NEW = "new/x.md" as VaultPath;
const Y_NEW = "new/y.md" as VaultPath;
const Z_NEW = "new/z.md" as VaultPath;
const X_OTHER = "other/x.md" as VaultPath;
const Y_OTHER = "other/y.md" as VaultPath;
const CX = "content of x";
const CY = "content of y";
const CZ = "content of z";
const CX2 = "content of x, edited";

/** A creates these files and every node syncs them. Returns the head after the last create. */
function seedFiles(world: World, files: readonly (readonly [VaultPath, Content])[]): bigint {
  for (const [path, content] of files) world.deviceA.create(path, content);
  world.settle();
  for (const [path, content] of files) world.expect.deviceFile("B", path).toHold(content);
  return world.run.head() as bigint;
}

/** `old/x.md` and `old/y.md`, synced everywhere. */
function seedOld(world: World): bigint {
  return seedFiles(world, [
    [X_OLD, CX],
    [Y_OLD, CY],
  ]);
}

/** The file live at a path now, or undefined. */
function fileAt(world: World, path: VaultPath): string | undefined {
  return liveAt(world.truth(), path)?.file;
}

function folderMoveEntries(truth: TrueState): TrueState["server"]["journal"] {
  return truth.server.journal.filter((entry) => entry.kind === "folder-move");
}

scenario(
  "SP-102",
  "a folder move of 3 files is one entry at one sequence, and no pull sees only some moved",
  (world) => {
    const head = seedFiles(world, [
      [X_OLD, CX],
      [Y_OLD, CY],
      [Z_OLD, CZ],
    ]);
    const move = head + 1n;
    world.deviceA.moveFolder(OLD, NEW);
    world.settle();
    const op = firstSent(world, "A", "folder-move");

    world.expect.outcome(op ?? "O4", "committed");
    world.expect.that("one folder-move entry at one sequence moves all 3 files", (truth) => {
      const entries = folderMoveEntries(truth);
      const made = revisionsOf(truth, op);
      return (
        entries.length === 1 &&
        entries[0]?.seq === move &&
        made.length === 3 &&
        made.every((revision) => revision.seq === move && revision.entryKind === "folder-move")
      );
    });
    world.expect.journal().toHaveLength(Number(move - 100n) + 1);
    world.expect.head().toBe(move);
    world.expect.wire(
      "every page with the move presents all 3 members and no cursor inside it",
      (wire) => {
        const pages = pagesWith(wire, move);
        return (
          pages.length > 0 &&
          pages.every((page) => {
            const entry = page.entries.find(
              (candidate) => candidate.seq === move,
            ) as PresentedEntry;
            return (
              page.continuation === null &&
              entry.members.length === 3 &&
              entry.revisions.length === 3
            );
          })
        );
      },
    );
    for (const [path, content] of [
      [X_NEW, CX],
      [Y_NEW, CY],
      [Z_NEW, CZ],
    ] as const) {
      world.expect.serverFile(path).toHold(content);
      world.expect.deviceFile("B", path).toHold(content);
    }
    world.expect.cursor("B").toBe(move);
    // Three members always fit one page here: devices send no page size, so the server's default
    // applies. A move split across pages (FR-054) is SP-054's, with 500 members.
    expectConverged(world);
  },
);

const MANY = 2_000;

scenario(
  "SP-103",
  "a folder move of 2,000 files commits without consulting the delete guard",
  (world) => {
    const files: [VaultPath, string][] = [];
    for (let index = 1; index <= MANY; index++) {
      const name = String(index).padStart(4, "0");
      files.push([`big/${name}.md` as VaultPath, `big note ${name}`]);
    }
    // B stays down until the run heals, which keeps 2,000 files to the cost of one device.
    world.deviceB.crash();
    for (const [path, content] of files) world.deviceA.create(path, content);
    world.settle();
    const guardBefore = world.run.guardRequests().length;
    world.expect.that(
      "no delete was asked of the guard while the files were made",
      () => guardBefore === 0,
    );
    world.deviceA.moveFolder("big", "moved");
    world.settle();
    const op = firstSent(world, "A", "folder-move");

    world.expect.outcome(op ?? "O2001", "committed");
    world.expect.that(
      "the delete guard was never consulted",
      () => world.run.guardRequests().length === 0,
    );
    world.expect.that("no delete revision exists", (truth) =>
      truth.server.revisions.every((revision) => revision.state !== "deleted"),
    );
    world.expect.that("all 2,000 files moved in one folder-move entry", (truth) => {
      const made = revisionsOf(truth, op);
      return (
        folderMoveEntries(truth).length === 1 &&
        made.length === MANY &&
        made.every((revision) => revision.path.startsWith("moved/"))
      );
    });
    world.expect.serverFile("moved/0001.md").toHold("big note 0001");
    world.expect.serverFile("big/0001.md").toBeAbsent();
  },
);

/**
 * SP-104 proves Table B's swap on the server (one folder move whose members trade paths commits as
 * one entry) and device B's apply of it. Device A's side is scripted by `scriptFolderMove`: its
 * vault swap and queued folder move are set up, not made by A's own rename handling. A's apply of a
 * pulled swap is unit-tested in device-core (pull-folder-move-order).
 */
scenario("SP-104", "one folder move that swaps two files' paths commits", (world) => {
  const one = "a/1.md" as VaultPath;
  const two = "a/2.md" as VaultPath;
  seedFiles(world, [
    [one, CX],
    [two, CY],
  ]);
  const x = fileAt(world, one);
  const y = fileAt(world, two);
  // No single rename swaps two paths, so A's user makes the swap as one scripted folder move.
  world.deviceA.crash();
  world.deviceA.scriptFolderMove([
    [one, two],
    [two, one],
  ]);
  world.deviceA.restart();
  world.settleUntil(responseArrived("A", "push-result"));
  const op = firstSent(world, "A", "folder-move");

  world.expect.that("A pushed one folder move sending X to a/2.md and Y to a/1.md", () => {
    const sent = operationSent(world, op);
    return (
      sent?.kind === "folder-move" &&
      sent.members.length === 2 &&
      sent.members.some((m) => m.file === x && m.toPath === two) &&
      sent.members.some((m) => m.file === y && m.toPath === one)
    );
  });
  world.expect.outcome(op ?? "O3", "committed");
  world.expect.that("X is now at a/2.md and Y at a/1.md", (truth) => {
    const nowX = latestOf(truth, x ?? "x");
    const nowY = latestOf(truth, y ?? "y");
    return (
      x !== undefined &&
      y !== undefined &&
      nowX?.path === two &&
      nowX.contentHash === contentHash(CX) &&
      nowY?.path === one &&
      nowY.contentHash === contentHash(CY)
    );
  });
  world.expect.that(
    "the swap is one folder-move entry",
    (truth) => folderMoveEntries(truth).length === 1,
  );
  world.expect.serverFile(one).toHold(CY);
  world.expect.serverFile(two).toHold(CX);
  expectConverged(world);
  world.expect.deviceFile("B", one).toHold(CY);
  world.expect.deviceFile("B", two).toHold(CX);
});

scenario(
  "SP-105",
  "a folder move naming R1 for old/x.md after B's edit moves the file and keeps the edit",
  (world) => {
    seedOld(world);
    const x = fileAt(world, X_OLD);
    const xBase = latestOf(world.truth(), x ?? "x")?.revisionId;
    aRacesB(
      world,
      () => world.deviceA.moveFolder(OLD, NEW),
      () => world.deviceB.edit(X_OLD, CX2),
    );
    const op = firstSent(world, "A", "folder-move");

    world.expect.that("A's folder move names x's create revision as its base", () => {
      const sent = operationSent(world, op);
      return (
        sent?.kind === "folder-move" &&
        sent.members.some((member) => member.file === x && member.base.revision === xBase)
      );
    });
    world.expect.that("B's edit of old/x.md committed first", (truth) => {
      const history = historyOf(truth, x ?? "x");
      return history[1]?.contentHash === contentHash(CX2) && history[1].path === X_OLD;
    });
    world.expect.outcome(op ?? "O3", "committed");
    world.expect.serverFile(X_NEW).toHold(CX2);
    world.expect.serverFile(Y_NEW).toHold(CY);
    world.expect.serverFile(X_OLD).toBeAbsent();
    expectConverged(world);
  },
);

scenario(
  "SP-106",
  "B's edit of old/x.md based before A's folder move lands at new/x.md",
  (world) => {
    seedOld(world);
    delayNextPush(world, "B");
    world.deviceB.edit(X_OLD, CX2);
    world.deviceA.moveFolder(OLD, NEW);
    world.settle();
    const edit = firstSent(world, "B", "edit");
    const op = firstSent(world, "A", "folder-move");

    world.expect.outcome(op ?? "O3", "committed");
    world.expect.that("B's edit was decided after A's folder move committed", (truth) => {
      const moved = revisionsOf(truth, op)[0];
      const edited = revisionsOf(truth, edit)[0];
      return moved !== undefined && edited !== undefined && moved.seq < edited.seq;
    });
    world.expect.outcome(edit ?? "O4", "committed");
    world.expect.serverFile(X_NEW).toHold(CX2);
    world.expect.serverFile(X_OLD).toBeAbsent();
    expectConverged(world);
    world.expect.deviceFile("B", X_NEW).toHold(CX2);
    world.expect.deviceFile("B", X_OLD).toBeAbsent();
  },
);

scenario(
  "SP-107",
  "a folder move skips old/x.md that B moved to other/x.md, and moves the rest",
  (world) => {
    seedOld(world);
    const x = fileAt(world, X_OLD);
    aRacesB(
      world,
      () => world.deviceA.moveFolder(OLD, NEW),
      () => world.deviceB.move(X_OLD, X_OTHER),
    );
    const op = firstSent(world, "A", "folder-move");
    const result = resultOf(world, "A", op);

    world.expect.outcome(op ?? "O3", "committed");
    world.expect.that("the result lists x as skipped", () =>
      (result?.skippedMembers ?? []).includes(x as never),
    );
    world.expect.serverFile(Y_NEW).toHold(CY);
    world.expect.serverFile(X_OTHER).toHold(CX);
    world.expect.serverFile(X_NEW).toBeAbsent();
    world.expect.that("the folder move moved only y", (truth) => {
      const made = revisionsOf(truth, op);
      return made.length === 1 && made[0]?.path === Y_NEW;
    });
    expectConverged(world);
  },
);

scenario("SP-108", "a folder move skips old/x.md that B deleted, and moves the rest", (world) => {
  seedOld(world);
  const x = fileAt(world, X_OLD);
  aRacesB(
    world,
    () => world.deviceA.moveFolder(OLD, NEW),
    () => world.deviceB.remove(X_OLD),
  );
  const op = firstSent(world, "A", "folder-move");
  const result = resultOf(world, "A", op);

  world.expect.outcome(op ?? "O3", "committed");
  world.expect.that("the result lists x as skipped", () =>
    (result?.skippedMembers ?? []).includes(x as never),
  );
  world.expect.serverFile(Y_NEW).toHold(CY);
  world.expect.that("x stays deleted", (truth) => latestOf(truth, x ?? "x")?.state === "deleted");
  world.expect.serverFile(X_NEW).toBeAbsent();
  world.expect.serverFile(X_OLD).toBeAbsent();
  expectConverged(world);
});

scenario(
  "SP-109",
  "a folder move onto a non-member at new/y.md is path-collision, and nothing moves",
  (world) => {
    const before = seedOld(world);
    const N = "content of the other file";
    aRacesB(
      world,
      () => world.deviceA.moveFolder(OLD, NEW),
      () => world.deviceB.create(Y_NEW, N),
    );
    const op = firstSent(world, "A", "folder-move");
    const result = resultOf(world, "A", op);

    world.expect.outcome(op ?? "O3", "path-collision");
    world.expect.that("the result names new/y.md", () =>
      (result?.collidingPaths ?? []).includes(Y_NEW),
    );
    world.expect.that(
      "the folder move created no revision",
      (truth) => revisionsOf(truth, op).length === 0,
    );
    // The only entry after the members' creates is B's create of the other file.
    world.expect.head().toBe(before + 1n);
    world.expect.journal().toHaveLength(Number(before - 100n) + 2);
    world.expect.serverFile(X_OLD).toHold(CX);
    world.expect.serverFile(Y_OLD).toHold(CY);
    world.expect.serverFile(Y_NEW).toHold(N);
    world.expect.serverFile(X_NEW).toBeAbsent();
    // FR-044: A's local files stay where the user moved them, each a blocked item, and A says so.
    world.settle();
    world.expect.deviceFile("A", X_NEW).toHold(CX);
    world.expect.deviceFile("A", Y_NEW).toHold(CY);
    world.expect.deviceFile("A", X_OLD).toBeAbsent();
    world.expect.deviceFile("A", Y_OLD).toBeAbsent();
    world.expect.that("A keeps both members at new/ as blocked items", (truth) => {
      const x = liveAt(truth, X_OLD)?.file;
      const y = liveAt(truth, Y_OLD)?.file;
      return (
        x !== undefined &&
        y !== undefined &&
        blockedAt(truth, "A", x, X_NEW) &&
        blockedAt(truth, "A", y, Y_NEW)
      );
    });
    world.expect.userNotified("A", "blocked-item", "path-collision");
  },
);

scenario(
  "SP-110",
  "the same folder move as B's already committed is already-present and adds no entry",
  (world) => {
    const before = seedOld(world);
    aRacesB(
      world,
      () => world.deviceA.moveFolder(OLD, NEW),
      () => world.deviceB.moveFolder(OLD, NEW),
    );
    const op = firstSent(world, "A", "folder-move");

    world.expect.outcome(op ?? "O3", "already-present");
    world.expect.that(
      "A's folder move created no revision",
      (truth) => revisionsOf(truth, op).length === 0,
    );
    world.expect.that(
      "only B's folder move is journaled",
      (truth) => folderMoveEntries(truth).length === 1,
    );
    world.expect.head().toBe(before + 1n);
    world.expect.journal().toHaveLength(Number(before - 100n) + 2);
    world.expect.serverFile(X_NEW).toHold(CX);
    world.expect.serverFile(Y_NEW).toHold(CY);
    expectConverged(world);
  },
);

scenario(
  "SP-111",
  "a folder move whose every member B moved elsewhere is move-stale and adds no entry",
  (world) => {
    const before = seedOld(world);
    aRacesB(
      world,
      () => world.deviceA.moveFolder(OLD, NEW),
      () => {
        world.deviceB.move(X_OLD, X_OTHER);
        world.deviceB.move(Y_OLD, Y_OTHER);
      },
    );
    const op = firstSent(world, "A", "folder-move");

    world.expect.outcome(op ?? "O3", "move-stale");
    world.expect.that(
      "A's folder move created no revision",
      (truth) => revisionsOf(truth, op).length === 0,
    );
    world.expect.that(
      "no folder-move entry exists",
      (truth) => folderMoveEntries(truth).length === 0,
    );
    world.expect.head().toBe(before + 2n);
    world.expect.serverFile(X_OTHER).toHold(CX);
    world.expect.serverFile(Y_OTHER).toHold(CY);
    world.expect.serverFile(X_NEW).toBeAbsent();
    world.expect.serverFile(Y_NEW).toBeAbsent();
    expectConverged(world);
  },
);

scenario(
  "SP-112",
  "a create at old/z.md after A's folder move commits at old/z.md and is not moved",
  (world) => {
    seedOld(world);
    delayNextPush(world, "B");
    world.deviceB.create(Z_OLD, CZ);
    world.deviceA.moveFolder(OLD, NEW);
    world.settle();
    const create = firstSent(world, "B", "create");
    const op = firstSent(world, "A", "folder-move");

    world.expect.outcome(op ?? "O3", "committed");
    world.expect.outcome(create ?? "O4", "committed");
    world.expect.that("B's create was decided after A's folder move", (truth) => {
      const moved = revisionsOf(truth, op)[0];
      const made = revisionsOf(truth, create)[0];
      return moved !== undefined && made !== undefined && moved.seq < made.seq;
    });
    world.expect.serverFile(Z_OLD).toHold(CZ);
    world.expect.serverFile(Z_NEW).toBeAbsent();
    world.expect.serverFile(X_NEW).toHold(CX);
    expectConverged(world);
    world.expect.deviceFile("A", Z_OLD).toHold(CZ);
  },
);

// T148: moves applied over local work, and moves out of the synced set.

/**
 * A's pull is held on the network while B's change commits and A makes its own local change, so the
 * pull brings B's change back while A's change is still unsent. Returns once A has applied the page.
 */
function localWorkAcrossPull(world: World, bChange: () => void, aChange: () => void): void {
  world.network.fault(
    { channel: "request", from: "A", to: "server", kind: "pull" },
    { kind: "delay", byMs: HELD_MS },
  );
  world.deviceA.resumeSync();
  bChange();
  aChange();
  world.settleUntil(responseArrived("A", "pull-page"));
  // A has applied the page once it sends its next request.
  world.settleUntil(requestSent("A", "push"));
}

scenario(
  "SP-113",
  "pulling B's move over A's queued edit carries C2 to notes/b.md, and O1 lands there",
  (world) => {
    localWorkAcrossPull(
      world,
      () => world.deviceB.move(F, B_PATH),
      () => world.deviceA.edit(F, C2),
    );

    world.expect.wire("A pulled B's move of F to notes/b.md", (wire) =>
      wire.some(
        (record) =>
          record.event === "response-arrived" &&
          record.device === "A" &&
          record.response.kind === "pull-page" &&
          (record.response as PullPage).entries.some((entry) =>
            entry.revisions.some(
              (revision) => revision.file === BASELINE_FILE && revision.path === B_PATH,
            ),
          ),
      ),
    );
    world.expect.deviceFile("A", B_PATH).toHold(C2);
    world.expect.deviceFile("A", F).toBeAbsent();
    world.expect.that("O1, A's edit holding C2, is still queued", (truth) =>
      queuedHolding(truth, "A", C2, "edit"),
    );
    world.settle();
    const edit = firstSent(world, "A", "edit");

    world.expect.that(
      "O1 was pushed based on R1",
      () => sentBy(world, "A", "edit")[0]?.base === BASELINE_REVISION,
    );
    world.expect.outcome(edit ?? "O2", "committed");
    world.expect.acknowledged(edit ?? "O2");
    world.expect.serverFile(B_PATH).toHold(C2);
    world.expect.serverFile(F).toBeAbsent();
    expectConverged(world);
  },
);

scenario(
  "SP-114",
  "pulling B's move onto A's unsynced notes/b.md keeps A's file and records it as a create first",
  (world) => {
    const LOCAL = "A's own notes/b.md";
    localWorkAcrossPull(
      world,
      () => world.deviceB.move(F, B_PATH),
      () => world.deviceA.create(B_PATH, LOCAL),
    );

    world.expect.deviceFile("A", B_PATH).toHold(LOCAL);
    world.expect.that("A's file at notes/b.md is a queued create", (truth) =>
      queuedHolding(truth, "A", LOCAL, "create"),
    );
    world.expect.deviceFile("A", F).toHold(C1);
    world.expect.that("A's binding of F1 has not moved onto notes/b.md", (truth) =>
      (deviceOf(truth, "A")?.bindings ?? []).every(
        (binding) => binding.file !== BASELINE_FILE || binding.path !== B_PATH,
      ),
    );
    // A's create is what it pushes next. Its decided result settles the create, and only then is
    // notes/b.md free for F's move. A deferred result such as `content-missing` settles nothing.
    const create = firstSent(world, "A", "create");
    for (let round = 0; round < 5 && resultOf(world, "A", create) === null; round++) {
      world.settleUntil(responseArrived("A", "push-result"));
    }
    world.expect.that("A's create of its own notes/b.md has a decided result", () => {
      const result = resultOf(world, "A", create);
      return result !== null && result.outcome !== "path-collision";
    });
    world.expect.that(
      "F's move is not yet applied on A when the create's result arrives",
      (truth) =>
        (deviceOf(truth, "A")?.bindings ?? []).every(
          (binding) => binding.file !== BASELINE_FILE || binding.path === F,
        ),
    );
    world.settle();
    world.expect.that("A's content was never lost: the server holds it", (truth) =>
      truth.server.revisions.some((revision) => revision.contentHash === contentHash(LOCAL)),
    );
    world.expect.serverFile(B_PATH).toHold(C1);
    world.expect.that("A sent no delete", () => sentBy(world, "A", "delete").length === 0);
    world.expect.that("A's create made one live file elsewhere, holding A's content", (truth) => {
      const made = revisionsOf(truth, create);
      const kept = made[0];
      return (
        made.length === 1 &&
        kept !== undefined &&
        kept.state === "live" &&
        kept.path !== B_PATH &&
        kept.contentHash === contentHash(LOCAL) &&
        liveAt(truth, kept.path)?.file === kept.file
      );
    });
    world.expect.that("A holds its own content at the path the server kept it", (truth) => {
      const kept = revisionsOf(truth, create)[0];
      return (
        kept !== undefined &&
        (deviceOf(truth, "A")?.files ?? []).some(
          (file) => file.path === kept.path && file.contentHash === contentHash(LOCAL),
        )
      );
    });
    world.expect.deviceFile("A", B_PATH).toHold(C1);
    world.expect.deviceFile("A", F).toBeAbsent();
    world.expect.that("A binds F at notes/b.md", (truth) =>
      (deviceOf(truth, "A")?.bindings ?? []).some(
        (binding) => binding.file === BASELINE_FILE && binding.path === B_PATH,
      ),
    );
    expectConverged(world);
  },
);

scenario(
  "SP-115",
  "moving F into an excluded archive/ sends a delete based on R1, through the delete guard",
  (world) => {
    world.deviceA.selectiveSync(["archive"]);
    world.settle();
    world.deviceA.move(F, "archive/a.md");
    world.settle();
    const remove = firstSent(world, "A", "delete");

    world.expect.that("A sent no move", () => sentBy(world, "A", "move").length === 0);
    world.expect.that(
      "A sent a delete of F based on R1, marked moved out of the synced set",
      () => {
        const sent = operationSent(world, remove);
        return (
          sent?.kind === "delete" &&
          sent.file === BASELINE_FILE &&
          sent.base.revision === BASELINE_REVISION &&
          sent.movedOutOfSyncedSet
        );
      },
    );
    world.expect.that("the delete passed through the delete guard", () =>
      world.run
        .guardRequests()
        .some(
          (request) =>
            request.operationId === remove &&
            request.file === BASELINE_FILE &&
            request.base === BASELINE_REVISION &&
            request.movedOutOfSyncedSet,
        ),
    );
    world.expect.outcome(remove ?? "O1", "committed");
    world.expect.deviceFile("A", "archive/a.md").toHold(C1);
  },
);
