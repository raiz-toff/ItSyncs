/**
 * User Story 11, sixth part: scenarios added by the independent review. Transfer authorisation,
 * capabilities, live updates and active time (T217), bounded conflict-copy path search (T220),
 * preserved disk content, the finding lifecycle and restored old copies (T222), and the sequence
 * limit, a crash inside confirm restore and durable volume adoption (T225). To be folded into
 * `us11-independent-review.test.ts`.
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the server store's durable records,
 * the owner alerts and the messages that really crossed the wire, never what a machine says about
 * itself.
 *
 * How each state is made.
 * - A transfer naming another vault (SP-260) is A's upload request rewritten on the wire to name
 *   vault `vault-2`. A's token is scoped to the world's vault, so the server cannot authenticate it
 *   for `vault-2`. A device refused `not-authorized` stops syncing, so the scenario waits for the
 *   rejection, then restarts A, which sends the edit again.
 * - Time is the kernel's virtual time. "Flushed at T" is when the server sent the hint for the entry,
 *   which it does at the flush. "Applied" is read from the kernel's record of the device's disk.
 * - 250 waiting entries (SP-314) are seeded edits of F, as in SP-058; the server's store pages at
 *   100 when the device names no page size.
 * - A held delete is the delete guard answering "hold" for F (SP-082).
 * - E2 for SP-298 is a detected restore (`restoreServer` with the evidence kept), so E1 values still
 *   verify. A's chunks carry the E2 its begin was answered under, so they are rewritten on the wire
 *   to carry E1. "A cold-start ID whose record names a different lineage" is B's cold-start ID,
 *   from B's reconcile under E2 while A was down: its record names B's lineage, not A's L2.
 * - SP-346's free path is checked against the conflict-copy path interface every scripted run uses
 *   (`RevisionSuffixCopyPath`): the path is one of its 16 candidates for the revived revision, and
 *   every candidate before it is blocked.
 * - The crashes inside confirm restore (SP-365), volume adoption (SP-366) and before a restored
 *   old copy is put back (SP-363) are crash points at an effect boundary: before `accept-journal`
 *   is performed, after `adopt-volume` is performed, and before `apply-plain-file` is performed.
 * - The `wrong-volume` hold is not kept in the meta record, so SP-366 reads it from the server's
 *   answer to A: `sync-unavailable` naming `wrong-volume`.
 * - "Assigning the next sequence would pass the largest allowed" (SP-364) is one seeded edit of F
 *   committed at 2^63 - 2, the last sequence the server assigns (data-model N6), so the next one
 *   would reach 2^63 - 1.
 * - A restored old copy holding C0 (SP-361) is C1, R1's content, written to F's plain file on the
 *   server's disk after B committed C2 as R2; the watcher flags it and the server puts C2 back. The
 *   owner names the finding by its ID. A missing file is F's plain file removed from that disk.
 * - A held disk finding (SP-354, SP-362) is a disk-watcher change the guard script holds
 *   (`holdDiskChanges`). R2's plain-file step, blocked by H1, stays pending; "the plain-file step
 *   runs" is the server's plain-file retry, 60 s later. Content "no longer available" (SP-362) is
 *   a storage fault seeded on the store (`loseContent`), since retention never removes an open
 *   finding's content. Each part ends with the disk matching the journal, or with every
 *   difference listed for the owner.
 * - "None of the 16 candidates is free" (SP-347) is the server's conflict-copy path interface
 *   switched to occupied (`copyPathsOccupied`): every candidate it proposes is a path the live file
 *   in conflict blocks. A's create meets B's G at notes/g.md as in SP-346. The interface is
 *   switched back afterwards, so A's retry keeps its content as a conflict copy and the run settles.
 * - SP-328's "resumed" is the operating system letting Obsidian run again without the user
 *   returning (app state `resumed`, not `returned-to-app`). The periodic-pull timer counts active
 *   time only: the driver stops it on suspension and starts it again with the time it had left.
 * - How SP-297's state is made is described beside its scenario.
 */
import type {
  DeviceId,
  EpochId,
  OperationId,
  PullPage,
  PullRequest,
  Response,
  RevisionId,
  Seq,
  SequencedRequest,
} from "@obsidockd/protocol";
import {
  type HoldId,
  holdIdFromBytes,
  operationIdFromBytes,
  revisionIdFromBytes,
  toByteSize,
  toSafeCount,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { RevisionSuffixCopyPath } from "@obsidockd/protocol/testing";
import type { OperationRecord } from "@obsidockd/server-core";
import {
  buildEntry,
  buildRevision,
  nextCheck,
  positionRecord,
  presentable,
} from "@obsidockd/server-core/journal";
import { type FieldRewrite, SCRIPTED_VAULT, type WireRecord } from "@obsidockd/sim-kernel";
import {
  BASELINE_CONTENT,
  BASELINE_EPOCH,
  BASELINE_FILE,
  BASELINE_PATH,
  buildBaselineRevision,
} from "#src/baseline.js";
import { seedEditsOfF } from "#src/journal-seed.js";
import { scenario } from "#src/scenario.js";
import {
  contentHash,
  journalHeadReached,
  requestSent,
  responseArrived,
  responseSent,
  serverCrashed,
  type World,
} from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const F: VaultPath = BASELINE_PATH;
const OTHER_VAULT = "vault-2";
const E1 = BASELINE_EPOCH;

/** Long enough for a device to act on a response that has reached it. */
const REACT_MS = 1_000;
/** FR-122: the device has applied a flushed change within this much simulated time. */
const LIVE_MS = 5_000;
/** FR-123: a check within 5 minutes of active time. */
const FIVE_MINUTES_MS = 300_000;
/** The shortest device timer (FR-145's retry wait): a request sent sooner was no timer's doing. */
const RETRY_DELAY_MS = 30_000;

type Sent = Extract<WireRecord, { event: "request-sent" }>;
type Arrived = Extract<WireRecord, { event: "response-arrived" }>;
type Served = Extract<WireRecord, { event: "response-sent" }>;

// Reading the wire.

function requestsOf(wire: readonly WireRecord[], device: DeviceId): Sent[] {
  return wire.filter(
    (record): record is Sent => record.event === "request-sent" && record.device === device,
  );
}

function pullsOf(wire: readonly WireRecord[], device: DeviceId): Sent[] {
  return requestsOf(wire, device).filter((record) => record.request.kind === "pull");
}

function servedTo(wire: readonly WireRecord[], device: DeviceId): Served[] {
  return wire.filter(
    (record): record is Served => record.event === "response-sent" && record.device === device,
  );
}

function pagesArrived(wire: readonly WireRecord[], device: DeviceId): Arrived[] {
  return wire.filter(
    (record): record is Arrived =>
      record.event === "response-arrived" &&
      record.device === device &&
      record.response.kind === "pull-page",
  );
}

function rejectionCode(response: Response | undefined): string | null {
  return response?.kind === "rejection" ? response.code : null;
}

function now(world: World): number {
  return world.run.driver.now;
}

function holds(world: World, device: DeviceId, path: VaultPath, content: string): boolean {
  const bytes = world.run.localBytes(device, path);
  return bytes !== null && contentHash(bytes) === contentHash(content);
}

/** When the server flushed the entry at this sequence: when it hinted it to the device. */
function flushedAt(world: World, device: DeviceId, seq: bigint): number | undefined {
  return world.run.hints.find((record) => record.device === device && record.hint.head === seq)?.at;
}

/**
 * Runs until the entry at this sequence is committed and the server has hinted it to the device,
 * a little at a time, and returns when it did.
 */
function untilHinted(world: World, device: DeviceId, seq: bigint): number | undefined {
  world.settleUntil(journalHeadReached(seq));
  for (let step = 0; step < 100 && flushedAt(world, device, seq) === undefined; step++) {
    world.advance(5);
  }
  return flushedAt(world, device, seq);
}

/** Lets time pass until `ms` after `from`. */
function advanceTo(world: World, from: number, ms: number): void {
  const left = from + ms - now(world);
  if (left > 0) world.advance(left);
}

function blobHeld(world: World, vault: string, content: string): boolean {
  return world.run.serverTables().blobs.has(`${vault}\u0000${contentHash(content)}`);
}

// T217: transfer authorisation, capabilities, live updates and active time.

/** Content of three chunks of 64 bytes, so A must upload it. */
const LARGE = "a large edit of F that the server does not hold; ".repeat(4);

scenario(
  "SP-260",
  "a transfer request for vault W with a token scoped to V is not-authorized and reads or stores nothing",
  (world) => {
    world.network.fault(
      { channel: "transfer-request", from: "A", to: "server", kind: "upload-status" },
      { kind: "rewrite", set: [{ path: ["vault"], value: OTHER_VAULT }] },
    );
    const from = world.run.wire.length;
    world.deviceA.edit(F, LARGE);
    world.settleUntil(responseSent("A", "rejection"));
    world.advance(REACT_MS);
    const wire = world.run.wire.slice(from);
    const answers = servedTo(wire, "A").map((record) => record.response);

    world.expect.that("A's token is scoped to vault V", () => {
      const token = world.run.tokenOf("A");
      return token?.includes(SCRIPTED_VAULT) === true && !token.includes(OTHER_VAULT);
    });
    world.expect.wire("A's upload request for vault W is rejected with not-authorized", () =>
      answers.some((response) => rejectionCode(response) === "not-authorized"),
    );
    world.expect.wire("no transfer answer carries content state: nothing was read", () =>
      answers.every(
        (response) => response.kind !== "upload-status" && response.kind !== "upload-chunk",
      ),
    );
    world.expect.that(
      "neither vault holds A's content, and no upload session is open",
      () =>
        !blobHeld(world, OTHER_VAULT, LARGE) &&
        !blobHeld(world, SCRIPTED_VAULT, LARGE) &&
        world.run.serverTables().uploads.size === 0,
    );
    world.expect.revisionsHolding(LARGE).toHaveLength(0);
    world.expect.serverFile(F).toHold(C1);
    // A stopped syncing; the app starts again and A sends its edit to its own vault.
    world.deviceA.crash();
    world.deviceA.restart();
    world.settle();
    world.expect.serverFile(F).toHold(LARGE);
  },
);

scenario(
  "SP-299",
  "with B's live-update connection up, B has applied R2 within 5,000 ms of its flush",
  (world) => {
    world.deviceA.edit(F, C2);
    const flushed = untilHinted(world, "B", 101n);
    world.expect.that("B has not applied R2 when it is flushed", () => holds(world, "B", F, C1));
    if (flushed !== undefined) advanceTo(world, flushed, LIVE_MS);
    const at = now(world);
    const applied = holds(world, "B", F, C2);

    world.expect.that("the server flushed R2 and hinted B", () => flushed !== undefined);
    world.expect.that(
      "B has applied R2 by T plus 5,000 ms",
      () => flushed !== undefined && at <= flushed + LIVE_MS && applied,
    );
    world.settle();
    world.expect.deviceFile("B", F).toHold(C2);
    world.expect.cursor("B").toBe(101n);
  },
);

scenario(
  "SP-300",
  "with B's live-update connection down, B's check starts within 5 minutes and delivers R2",
  (world) => {
    world.deviceB.hintChannel("down");
    const from = world.run.wire.length;
    world.deviceA.edit(F, C2);
    world.settle();
    const wire = world.run.wire.slice(from);
    const committed = flushedAt(world, "B", 101n);
    const pulls = pullsOf(wire, "B").filter(
      (record) => committed !== undefined && record.at >= committed,
    );
    const check = pulls[0];
    const page = servedTo(wire, "B").find(
      (record) =>
        record.response.kind === "pull-page" &&
        check?.request.kind === "pull" &&
        record.response.requestCounter === check.request.nonce.counter,
    )?.response as PullPage | undefined;

    world.expect.that(
      "R2 was committed, and B's hint for it was lost",
      () => committed !== undefined,
    );
    world.expect.wire(
      "B's check started within 5 minutes of the commit",
      () =>
        check !== undefined && committed !== undefined && check.at - committed <= FIVE_MINUTES_MS,
    );
    world.expect.wire("that check delivered R2", () =>
      (page?.entries ?? []).some((entry) =>
        entry.revisions.some((revision) => revision.hash === contentHash(C2)),
      ),
    );
    world.expect.deviceFile("B", F).toHold(C2);
    world.expect.cursor("B").toBe(101n);
  },
);

const HOLD: HoldId = holdIdFromBytes(new Uint8Array(16).fill(0x6f));
const WAITING = 250;

scenario(
  "SP-314",
  "a check sends each continuation at once and delivers 250 entries; an accepted held delete reaches B within 5,000 ms",
  (world) => {
    world.part("a check of 250 entries paged at 100", (part) => {
      part.deviceB.hintChannel("down");
      const baseline = part.baseline;
      if (baseline === null) throw new Error("SP-314 starts from the baseline");
      const seeded = seedEditsOfF(part.run, baseline, WAITING);
      const from = part.run.wire.length;
      part.deviceB.resumeSync();
      part.settle();
      const wire = part.run.wire.slice(from);
      // The check: B's first three pulls and their pages. B's periodic pull follows much later.
      const pages = pagesArrived(wire, "B").slice(0, 3);
      const pulls = pullsOf(wire, "B").slice(0, 3);

      part.expect.head().toBe(100n + BigInt(WAITING));
      part.expect.wire(
        "the check took three pages of 100, 100 and 50 entries, the last stating no more",
        () =>
          pages.map((record) => (record.response as PullPage).entries.length).join() ===
            "100,100,50" &&
          pages.slice(0, 2).every((record) => (record.response as PullPage).more) &&
          !(pages[2]?.response as PullPage | undefined)?.more,
      );
      part.expect.wire(
        "each continuation went out as soon as B processed the previous page, before any timer",
        () =>
          pulls.length === 3 &&
          pages.slice(0, 2).every((page, index) => {
            const next = pulls[index + 1];
            const request = next?.request as PullRequest | undefined;
            const previous = page.response as PullPage;
            return (
              next !== undefined &&
              next.at >= page.at &&
              next.at - page.at < RETRY_DELAY_MS &&
              request?.cursor?.seq === previous.end.seq &&
              requestsOf(wire, "B").filter((record) => record.at > page.at && record.at < next.at)
                .length === 0
            );
          }),
      );
      part.expect.cursor("B").toBe(seeded.head);
      part.expect.deviceFile("B", F).toHold(C1);
    });
    world.part("an accepted held delete", (part) => {
      part.server.holdDeletesOf(BASELINE_FILE, HOLD);
      part.deviceA.remove(F);
      part.settle();
      const head = part.run.head();
      part.owner.decide("accept-hold", HOLD);
      const flushed = untilHinted(part, "B", head + 1n);
      if (flushed !== undefined) advanceTo(part, flushed, LIVE_MS);
      const at = now(part);
      const applied = part.run.localBytes("B", F) === null;

      part.expect.that("the owner's Accept committed the delete of F", (truth) =>
        truth.server.revisions.some(
          (revision) => revision.file === BASELINE_FILE && revision.state === "deleted",
        ),
      );
      part.expect.that("B received a hint for the delete", () => flushed !== undefined);
      part.expect.that(
        "B applied the delete within 5,000 ms",
        () => flushed !== undefined && at <= flushed + LIVE_MS && applied,
      );
      part.settle();
      part.expect.deviceFile("B", F).toBeAbsent();
    });
  },
);

scenario(
  "SP-327",
  "R2 committed while B was suspended for 20 minutes: returning to the app starts a check at once",
  (world) => {
    world.deviceB.hintChannel("down");
    world.deviceB.appState("suspended");
    world.deviceA.edit(F, C2);
    world.settleUntil(journalHeadReached(101n));
    const suspendedAt = now(world);
    world.advance(20 * 60_000 - REACT_MS * 5);
    const before = world.run.wire.length;
    const returned = now(world);
    const notYet =
      holds(world, "B", F, C1) && pullsOf(world.run.wire, "B").every((r) => r.at < suspendedAt);
    world.deviceB.appState("returned-to-app");
    world.settleUntil(requestSent("B", "pull"));
    const pulled = now(world);
    world.settle();
    const wire = world.run.wire.slice(before);
    const check = pullsOf(wire, "B")[0];
    const page = servedTo(wire, "B").find(
      (record) =>
        record.response.kind === "pull-page" &&
        check?.request.kind === "pull" &&
        record.response.requestCounter === check.request.nonce.counter,
    )?.response as PullPage | undefined;

    world.expect.that("B was suspended for 20 minutes", () => returned - suspendedAt > 19 * 60_000);
    world.expect.that("B had sent no pull and still held C1 when the user returned", () => notYet);
    world.expect.wire(
      "B started a check immediately on the user's return",
      () => check !== undefined && pulled - returned < REACT_MS,
    );
    world.expect.wire("that check delivered R2", () =>
      (page?.entries ?? []).some((entry) =>
        entry.revisions.some((revision) => revision.hash === contentHash(C2)),
      ),
    );
    world.expect.deviceFile("B", F).toHold(C2);
  },
);

/** B's periodic pull fires after this much active time (machine-interface, `schedule-timer`). */
const PULL_INTERVAL_MS = 270_000;
const TWO_MINUTES_MS = 120_000;
const ONE_HOUR_MS = 3_600_000;

scenario(
  "SP-328",
  "B's pull timer had counted 2 minutes when Obsidian was suspended for 1 hour: on resume B pulls after a further 2 minutes 30 seconds of active time",
  (world) => {
    world.settle();
    const last = pullsOf(world.run.wire, "B").at(-1);
    const sentAt = last?.at ?? 0;
    // The timer restarted when B sent that pull; it has counted 2 minutes when Obsidian is suspended.
    advanceTo(world, sentAt, TWO_MINUTES_MS);
    const suspendedAt = now(world);
    world.deviceB.appState("suspended");
    world.advance(ONE_HOUR_MS);
    const resumedAt = now(world);
    world.deviceB.appState("resumed");
    // Active time passes again: a little more than the 2 minutes 30 seconds the timer had left.
    const remaining = PULL_INTERVAL_MS - TWO_MINUTES_MS;
    world.advance(remaining + REACT_MS);
    const next = pullsOf(world.run.wire, "B").find((record) => record.at > sentAt);

    world.expect.that(
      "B's pull timer had counted 2 minutes when Obsidian was suspended",
      () => last !== undefined && suspendedAt - sentAt === TWO_MINUTES_MS,
    );
    world.expect.that(
      "Obsidian was suspended for 1 hour",
      () => resumedAt - suspendedAt === ONE_HOUR_MS,
    );
    world.expect.wire(
      "B sent no pull while suspended, nor at once on resume",
      () => next !== undefined && next.at >= resumedAt + remaining,
    );
    world.expect.wire(
      "B sent its next periodic pull after a further 2 minutes 30 seconds of active time",
      () => next !== undefined && next.at - resumedAt - remaining < REACT_MS,
    );
    world.settle();
    world.expect.cursor("B").toBe(100n);
  },
);

const G = "notes/g.md" as VaultPath;
const NEW = "notes/new.md" as VaultPath;
const G_CONTENT = "content of g";

/** B creates G, committed at 101, so a restore to 100 loses a state the server served. */
function serveG(world: World): void {
  world.deviceB.create(G, G_CONTENT);
  world.settle();
}

function epochNow(world: World): EpochId {
  return world.run.serverStore.snapshotDurable().tables.meta.currentEpoch;
}

function sequencedOf(wire: readonly WireRecord[], device: DeviceId): SequencedRequest[] {
  return requestsOf(wire, device)
    .map((record) => record.request)
    .filter((request): request is SequencedRequest => "nonce" in request);
}

function answerTo(
  wire: readonly WireRecord[],
  device: DeviceId,
  counter: bigint | undefined,
): Response | undefined {
  return servedTo(wire, device)
    .map((record) => record.response)
    .find((response) => response.requestCounter === counter);
}

scenario(
  "SP-298",
  "under E2 an upload chunk carrying E1 and A's cold-start ID is accepted, and one whose cold-start ID names another lineage is epoch-mismatch",
  (world) => {
    serveG(world);
    const held = world.run.syncStateOf("A")?.epoch ?? null;
    // A is down while the server comes back under E2 and B reconciles, so B's cold-start ID, whose
    // record names B's lineage, is known before A begins.
    world.deviceA.crash();
    world.restoreServer(100n as Seq, "kept");
    world.server.restart();
    world.deviceB.resumeSync();
    world.settleUntil(responseArrived("B", "rejection"));
    world.advance(REACT_MS);
    world.owner.decide("confirm-device-list");
    world.deviceB.resumeSync();
    world.settle();
    const bBegin = sequencedOf(world.run.wire, "B").find(
      (request) => request.kind === "cold-start-begin",
    );
    const otherId = bBegin?.kind === "cold-start-begin" ? bBegin.coldStartId : "";
    const bBegun = answerTo(world.run.wire, "B", bBegin?.nonce.counter);
    const heldEpoch: FieldRewrite[] = [
      { path: ["epoch", "epoch"], value: held?.epoch ?? "" },
      { path: ["epoch", "tag"], value: held?.tag ?? "" },
    ];
    // A's own chunks carry the E2 its begin was answered under, so each is rewritten on the wire
    // to carry the E1 A held; the second also carries B's cold-start ID. The run checks that both
    // rewrites fired.
    world.network.fault(
      { channel: "transfer-request", from: "A", to: "server", kind: "upload-chunk", nth: 1 },
      { kind: "rewrite", set: heldEpoch },
    );
    world.network.fault(
      { channel: "transfer-request", from: "A", to: "server", kind: "upload-chunk", nth: 2 },
      {
        kind: "rewrite",
        set: [...heldEpoch, { path: ["coldStartId"], value: otherId }],
      },
    );
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.deviceA.create(NEW, LARGE);
    world.settleUntil(responseSent("A", "upload-chunk", 2));
    world.advance(REACT_MS);
    const wire = world.run.wire.slice(from);
    const e2 = epochNow(world);
    const begin = sequencedOf(wire, "A").find((request) => request.kind === "cold-start-begin");
    const begun = answerTo(wire, "A", begin?.nonce.counter);
    // The answers to A's chunks: a transfer is not sequenced, so its rejection answers no counter.
    const transfers = servedTo(wire, "A")
      .map((record) => record.response)
      .filter(
        (response) =>
          response.kind === "upload-chunk" ||
          (response.kind === "rejection" && response.requestCounter === null),
      );

    world.expect.that("the server is at E2 and A held E1", () => e2 !== E1 && held?.epoch === E1);
    world.expect.wire(
      "A began a reconcile under E2 with K1 and L2, and B's cold-start ID names another lineage",
      () =>
        begin?.kind === "cold-start-begin" &&
        begun?.kind === "cold-start-begun" &&
        begun.epoch === e2 &&
        begin.coldStartId !== otherId &&
        bBegun?.kind === "cold-start-begun" &&
        bBegun.lineage.lineage !== begun.lineage.lineage,
    );
    world.expect.wire("the chunk carrying E1 and K1 is accepted", () => {
      const first = transfers[0];
      return first?.kind === "upload-chunk" && first.accepted;
    });
    world.expect.wire(
      "the chunk carrying E1 and B's cold-start ID is rejected with epoch-mismatch",
      () => rejectionCode(transfers[1]) === "epoch-mismatch",
    );
    world.settle();
    world.expect.serverFile(NEW).toHold(LARGE);
  },
);

// T220: bounded conflict-copy path search.

/** FR-133: the server searches at most this many candidates. */
const COPY_CANDIDATES = 16;
/** The conflict-copy path interface every scripted run uses. */
const COPY_PATHS = new RevisionSuffixCopyPath();
const NOTES = "notes" as VaultPath;

/** A live file holds the path, or a path that is its ancestor or descendant (FR-133). */
function occupied(live: readonly string[], path: string): boolean {
  return live.some(
    (other) => other === path || other.startsWith(`${path}/`) || path.startsWith(`${other}/`),
  );
}

scenario(
  "SP-346",
  "an edit of F, deleted at notes/a.md while a file G now lives at notes, is revived at a free path outside notes",
  (world) => {
    // A's hints are off and its push is held while B deletes F and creates G at `notes`.
    world.deviceA.hintChannel("down");
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "push" },
      { kind: "delay", byMs: 3_000 },
    );
    world.deviceA.edit(F, C2);
    world.deviceB.remove(F);
    world.deviceB.create(NOTES, G_CONTENT);
    world.settle();
    const edit = world.run.ledger.log.sent.find(
      (sent) => sent.device === "A" && sent.kind === "edit",
    )?.operationId;
    const truth = world.truth();
    const history = truth.server.revisions
      .filter((revision) => revision.file === BASELINE_FILE)
      .sort((a, b) => a.ordinal - b.ordinal);
    const deleted = history.find((revision) => revision.state === "deleted");
    const revived = history.find((revision) => revision.operationId === edit);
    const g = truth.server.revisions.find((revision) => revision.path === NOTES);
    const live = truth.server.revisions
      .filter((revision) => revision.state === "live" && revision.file !== BASELINE_FILE)
      .map((revision) => revision.path as string);
    const attempt =
      revived === undefined
        ? -1
        : (Array.from({ length: COPY_CANDIDATES }, (_, index) => index).find(
            (index) => COPY_PATHS.candidate(F, revived.revisionId, index) === revived.path,
          ) ?? -1);

    world.expect.that(
      "F was deleted with last path notes/a.md before A's edit, and G was then created at notes",
      () =>
        deleted !== undefined &&
        deleted.path === F &&
        g !== undefined &&
        g.seq > deleted.seq &&
        revived !== undefined &&
        revived.seq > g.seq,
    );
    world.expect.outcome(edit ?? "O1", "revived");
    world.expect.that(
      "F is live with C2 at a free path outside notes",
      () =>
        revived !== undefined &&
        revived.state === "live" &&
        revived.contentHash === contentHash(C2) &&
        !revived.path.startsWith(`${NOTES}/`) &&
        revived.path !== NOTES &&
        !occupied(live, revived.path),
    );
    world.expect.that(
      "the path is one of the 16 candidates, and every candidate before it was not free",
      () =>
        revived !== undefined &&
        attempt >= 0 &&
        attempt < COPY_CANDIDATES &&
        Array.from({ length: attempt }, (_, index) => index).every((index) =>
          occupied(live, COPY_PATHS.candidate(F, revived.revisionId, index)),
        ),
    );
    world.expect.serverFile(NOTES).toHold(G_CONTENT);
    world.expect.that(
      "G is unchanged",
      (now) => now.server.revisions.filter((revision) => revision.path === NOTES).length === 1,
    );
  },
);

const A_CONTENT = "A's own file at notes/g.md";

/** The results the server sent A for this operation, in order. */
function resultsFor(wire: readonly WireRecord[], device: DeviceId, operation: string | undefined) {
  return servedTo(wire, device).flatMap((record) =>
    record.response.kind === "push-result"
      ? record.response.results.filter((result) => result.operationId === operation)
      : [],
  );
}

scenario(
  "SP-347",
  "with none of the 16 conflict-copy candidates free, A's create decided as conflict-copy is retry-later and B's next push is committed",
  (world) => {
    world.server.copyPathsOccupied(true);
    // A's hints are off and its push is held while B creates G at the same path, so the server
    // decides A's create by Table C at an occupied path: a conflict copy.
    world.deviceA.hintChannel("down");
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "push" },
      { kind: "delay", byMs: 3_000 },
    );
    const from = world.run.wire.length;
    world.deviceA.create(G, A_CONTENT);
    world.deviceB.create(G, G_CONTENT);
    world.settleUntil(responseSent("A", "push-result"));
    world.advance(REACT_MS);
    const create = world.run.ledger.log.sent.find(
      (sent) => sent.device === "A" && sent.kind === "create",
    )?.operationId;
    const answered = resultsFor(world.run.wire.slice(from), "A", create);

    world.expect.that("G was created at notes/g.md first", (truth) =>
      truth.server.revisions.some(
        (revision) => revision.path === G && revision.contentHash === contentHash(G_CONTENT),
      ),
    );
    world.expect.wire(
      "the outcome is retry-later",
      () => answered.length > 0 && answered.every((result) => result.outcome === "retry-later"),
    );
    world.expect.noOutcome(create ?? "O1");
    world.expect.revisionsHolding(A_CONTENT).toHaveLength(0);
    world.expect.that("A keeps its content queued", (truth) =>
      (truth.devices.find((device) => device.device === "A")?.queue ?? []).some(
        (item) => item.operationId === create,
      ),
    );
    world.expect.ownerAlerted("conflict-copy-paths-exhausted");
    // B's next push, while every candidate is still occupied.
    const before = world.run.wire.length;
    world.deviceB.edit(F, C2);
    // The server first asks B for C2's content, then answers B's push again once it holds it.
    world.settleUntil(responseSent("B", "push-result", 2));
    const edit = world.run.ledger.log.sent.find(
      (sent) => sent.device === "B" && sent.kind === "edit",
    )?.operationId;
    world.expect.wire("B's next push is committed", () => {
      const results = resultsFor(world.run.wire.slice(before), "B", edit);
      return (
        results.at(-1)?.outcome === "committed" &&
        results.every((result) => result.outcome !== "retry-later")
      );
    });
    world.expect.that("no revision holds A's content yet", (truth) =>
      truth.server.revisions.every((revision) => revision.contentHash !== contentHash(A_CONTENT)),
    );
    // Free candidates again, so A's retry keeps its content as a conflict copy and the run settles.
    world.server.copyPathsOccupied(false);
    world.settle();
    world.expect.outcome(create ?? "O1", "conflict-copy");
    world.expect.serverFile(G).toHold(G_CONTENT);
    world.expect.serverFile(F).toHold(C2);
  },
);

// T225: the sequence limit, a crash inside confirm restore and durable volume adoption.

/** The largest sequence the server assigns: 2^63 - 2, since it refuses 2^63 - 1 (data-model N6). */
const LAST_ASSIGNABLE = 2n ** 63n - 2n;

/**
 * Commits one edit of the baseline's F at `seq`, through the server store's seeding step, as the
 * journal seed helper does for consecutive edits. The content stays C1, so the plain file already
 * holds it. Sequences may have gaps (FR-007), and the ledger accepts the seed (G8).
 */
function seedEditOfFAt(world: World, seq: bigint): void {
  const baseline = world.baseline;
  if (baseline === null) throw new Error("the scenario starts from the baseline");
  const { vault, epoch, file, path, contentHash: hash, head, headCheck } = baseline;
  const size = toByteSize(utf8Encode(baseline.content).length);
  const created = buildBaselineRevision(world.run);
  const at = toSeq(seq);
  const operationId = operationIdFromBytes(new Uint8Array(16).fill(0xe7));
  const { revision, file: record } = buildRevision({
    vault,
    before: created.file,
    latest: created.revision,
    revisionId: revisionIdFromBytes(new Uint8Array(16).fill(0xe8)),
    fileId: file,
    path,
    canonicalKey: world.run.paths.canonicalKey(path),
    contentHash: hash,
    size,
    state: "live",
    changes: ["content"],
    origin: "device",
    operationId,
    seq: at,
    base: created.revision.revisionId,
  });
  const entry = buildEntry({
    vault,
    seq: at,
    kind: "edit",
    fileId: file,
    operationId,
    revisions: [revision],
  });
  const check = nextCheck(headCheck, presentable(entry, [revision], epoch));
  const operation: OperationRecord = {
    vaultId: vault,
    operationId,
    kind: "edit",
    target: { kind: "file", file },
    base: created.revision.revisionId,
    contentHash: hash,
    outcome: "committed",
    result: {
      file,
      currentPath: path,
      contentHash: hash,
      revision: revision.revisionId,
      position: { seq: at, check },
    },
    decidedAtHead: head,
  };
  world.run.seedServerCommit({
    vault,
    expect: { head, files: [{ file, latestRevision: created.revision.revisionId }] },
    vaultUpdate: {
      nextSeq: toSeq(seq + 1n),
      head: at,
      headCheck: check,
      entryCount: toSafeCount(2),
    },
    entry,
    revisions: [revision],
    files: [record],
    position: positionRecord(vault, at, check),
    operation,
  });
}

scenario(
  "SP-364",
  "with the next sequence past the largest allowed, A's push assigns none, sync-exhausted holds and O1 stays queued",
  (world) => {
    seedEditOfFAt(world, LAST_ASSIGNABLE);
    world.settle();
    const head = world.run.head();
    world.deviceA.edit(F, C2);
    world.settleUntil(responseArrived("A", "rejection"));
    world.advance(REACT_MS);
    const o1 = world.run.ledger.log.sent.find(
      (sent) => sent.device === "A" && sent.kind === "edit",
    )?.operationId;

    world.expect.that("the head is the largest allowed sequence", () => head === LAST_ASSIGNABLE);
    world.expect.head().toBe(LAST_ASSIGNABLE);
    world.expect.noOutcome(o1 ?? "O1");
    world.expect.that(
      "sync hold sequence-exhausted is in force",
      () =>
        world.run.serverStore.snapshotDurable().tables.meta.syncHold?.reason ===
        "sequence-exhausted",
    );
    world.expect.ownerAlerted("sequence-exhausted");
    world.expect.that("O1 stays queued on A", (truth) =>
      (truth.devices.find((device) => device.device === "A")?.queue ?? []).some(
        (item) => item.operationId === o1,
      ),
    );
    world.expect.serverFile(F).toHold(C1);
    world.expect.revisionsHolding(C1).toHaveLength(2);
  },
);

function epochRecordsOf(world: World) {
  return [...world.run.serverStore.snapshotDurable().tables.epochs.values()];
}

/** The code and reason of the last rejection the server sent the device, as "code:reason". */
function lastRejection(wire: readonly WireRecord[], device: DeviceId): string | null {
  const last = servedTo(wire, device)
    .map((record) => record.response)
    .findLast((response) => response.kind === "rejection");
  return last?.kind === "rejection" ? `${last.code}:${last.reason ?? ""}` : null;
}

function holdOf(world: World): string | null {
  return world.run.serverStore.snapshotDurable().tables.meta.syncHold?.reason ?? null;
}

scenario(
  "SP-365",
  "a crash inside confirm restore, after E2 is committed and before the journal is accepted, keeps E2 and assigns no further epoch",
  (world) => {
    // A holds a cursor from history the restore lost, and the restore left no evidence, so A's
    // pull is rejected cursor-outside-history and the hold restore-suspected begins.
    world.deviceB.crash();
    world.deviceA.edit(F, C2);
    world.settle();
    world.deviceA.crash();
    world.server.crash();
    world.server.restoreOlderState(100n as Seq, false);
    world.server.restart();
    world.deviceA.restart();
    world.settleUntil(responseArrived("A", "rejection"));
    world.advance(REACT_MS);
    world.expect.that(
      "sync hold restore-suspected is in force",
      () => holdOf(world) === "restore-suspected",
    );
    world.server.crashAt("S11-owner-committed", {
      at: { phase: "effect-emitted", kind: "accept-journal" },
    });
    world.owner.decide("confirm-restore");
    world.settleUntil(serverCrashed());
    const e2 = epochNow(world);
    const epochsAtCrash = epochRecordsOf(world).length;
    world.expect.crashReached("S11-owner-committed");
    world.expect.that(
      "the confirmation committed a new epoch E2 before the crash",
      () =>
        e2 !== E1 &&
        epochRecordsOf(world).some(
          (record) => record.epoch === e2 && record.cause === "restore-confirmed",
        ),
    );
    world.server.restart();
    world.settleUntil({ kind: "node-up", node: "server" });
    world.advance(REACT_MS);

    world.expect.that("after the restart the epoch stays E2", () => epochNow(world) === e2);
    world.expect.that(
      "no further epoch is assigned",
      () => epochRecordsOf(world).length === epochsAtCrash,
    );
    world.expect.that("the hold has ended", () => holdOf(world) === null);
    world.owner.decide("confirm-device-list");
    world.deviceA.resumeSync();
    world.deviceB.restart();
    world.settle();
    world.expect.that(
      "still E2, with no further epoch",
      () => epochNow(world) === e2 && epochRecordsOf(world).length === epochsAtCrash,
    );
  },
);

scenario(
  "SP-366",
  "a crash after the adoption is recorded and before serving: wrong-volume does not return, the restore check runs and one new epoch is assigned",
  (world) => {
    serveG(world);
    // The server comes back from its state at 100 with the restore evidence kept, on a volume the
    // storage check reports as the wrong one.
    world.restoreServer(100n as Seq, "kept");
    world.server.storageProblem("wrong-volume");
    world.server.restart();
    world.settleUntil({ kind: "node-up", node: "server" });
    world.advance(REACT_MS);
    const epochsBefore = epochRecordsOf(world).length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    world.advance(REACT_MS);
    world.expect.wire(
      "sync hold wrong-volume is in force: the server answers sync-unavailable naming it",
      (wire) => lastRejection(wire, "A") === "sync-unavailable:wrong-volume",
    );
    world.expect.that("no new epoch yet", () => epochNow(world) === E1);
    world.server.crashAt("S11-owner-committed", {
      at: { phase: "effect-performed", kind: "adopt-volume" },
    });
    world.owner.decide("adopt-volume");
    world.settleUntil(serverCrashed());
    world.expect.crashReached("S11-owner-committed");
    world.server.restart();
    world.settleUntil({ kind: "node-up", node: "server" });
    world.advance(REACT_MS);
    const restarted = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    world.advance(REACT_MS);
    const answer = lastRejection(world.run.wire.slice(restarted), "A");
    const e2 = epochNow(world);
    const added = epochRecordsOf(world).filter((record) => record.epoch !== E1);

    world.expect.that(
      "hold wrong-volume does not return: A is refused only because its token predates the restore",
      () => holdOf(world) === null && answer === "device-suspended:",
    );
    world.expect.that(
      "the restore check ran: the journal behind the evidence got a new epoch",
      () =>
        e2 !== E1 &&
        added.some((record) => record.epoch === e2 && record.cause === "restore-detected"),
    );
    world.expect.that(
      "at most one new epoch is assigned",
      () => epochRecordsOf(world).length - epochsBefore <= 1 && added.length === 1,
    );
    world.owner.decide("confirm-device-list");
    world.deviceA.resumeSync();
    world.deviceB.resumeSync();
    world.settle();
    world.expect.that(
      "still one new epoch",
      () => epochRecordsOf(world).length - epochsBefore === 1,
    );
  },
);

// T222: preserved disk content, the finding lifecycle and restored old copies.

const C3 = "content three";

function findings(world: World) {
  return world.run.serverStore.findingRecords(SCRIPTED_VAULT);
}

function blobs(world: World): readonly string[] {
  return world.truth().server.blobs.map((blob) => blob.contentHash as string);
}

/** The owner's actions the server refused, with the reason it stated. */
function refusals(world: World): { readonly reason?: unknown }[] {
  return world.run.driver.initiatorAnswers
    .map((answer) => answer.result as { kind?: unknown; reason?: unknown } | null)
    .filter((result): result is { kind: unknown; reason?: unknown } => result?.kind === "refused");
}

/**
 * B commits C2 as R2, then F's plain file on the server's disk receives C1 again, R1's content: a
 * restored old copy, which the watcher flags and the server puts back. Returns the finding.
 */
function restoredOldCopy(world: World) {
  world.deviceB.edit(F, C2);
  world.settle();
  world.server.writePlainFile(F, C1);
  world.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
  world.settle();
  return findings(world).find(
    (record) => record.path === F && record.category === "restored-old-copy",
  );
}

scenario(
  "SP-363",
  "a restored old copy whose content the server no longer holds survives a crash before the plain file is written",
  (world) => {
    world.deviceB.edit(F, C2);
    world.settle();
    // Retention removes C1, R1's content, once the floor passes R1 at 100.
    world.server.retainAsBase(C1, 100n);
    world.server.runRetention(101n);
    world.expect.that(
      "the server no longer holds C1",
      () => !blobs(world).includes(contentHash(C1)),
    );
    // F's plain file receives C1 again. The server records the finding, and crashes before it
    // writes the plain file back.
    world.server.writePlainFile(F, C1);
    world.server.crashAt("S4-committed", {
      at: { phase: "effect-emitted", kind: "apply-plain-file" },
    });
    world.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
    world.settleUntil(serverCrashed());
    world.expect.crashReached("S4-committed");
    world.expect.that(
      "the finding was recorded before the crash",
      () => findings(world).filter((record) => record.path === F).length === 1,
    );
    world.expect.plainFile(F).toHold(C1);
    world.server.restart();
    world.settleUntil({ kind: "node-up", node: "server" });
    world.settle();
    const listed = findings(world).filter(
      (record) => record.path === F && record.contentHash === contentHash(C1),
    );

    world.expect.that("after the restart C1 is retained", () =>
      blobs(world).includes(contentHash(C1)),
    );
    world.expect.that(
      "the finding is listed once, as a restored old copy",
      () =>
        listed.length === 1 &&
        listed[0]?.category === "restored-old-copy" &&
        findings(world).filter((record) => record.path === F).length === 1,
    );
    world.expect.plainFile(F).toHold(C2);
    world.expect.serverFile(F).toHold(C2);
  },
);

// SP-297: the capabilities response when no earlier protocol version has shipped (FR-087, FR-094).
// The server keeps the shipped registry, which holds the current version alone. Only a device that
// supports more than one version asks for the server's capabilities, once per run of its machine,
// so A supports the current version and a later one no server has shipped, and restarts to ask.

import { PROTOCOL_VERSION_CURRENT, PROTOCOL_VERSION_PREVIOUS } from "@obsidockd/protocol";
import type { CapabilitiesWireRecord } from "@obsidockd/sim-kernel";
import { versionZero } from "#src/versions.js";

scenario(
  "SP-297",
  "with no earlier version shipped, the capabilities response states the current version and no previous one",
  (world) => {
    world.deviceA.crash();
    const from = world.run.capabilitiesWire.length;
    world.deviceA.restart();
    world.settle();
    world.expect.that(
      "no earlier protocol version to have shipped",
      () => PROTOCOL_VERSION_PREVIOUS === null,
    );
    const exchange = (records: readonly CapabilitiesWireRecord[]) =>
      records.slice(from).filter((record) => record.device === "A");
    world.expect.capabilities("A to request the server's capabilities", (records) =>
      exchange(records).some((record) => record.event === "capabilities-request-sent"),
    );
    world.expect.capabilities(
      "the response to state the current version and that no previous version exists",
      (records) => {
        const answers = exchange(records).flatMap((record) =>
          record.event === "capabilities-sent" ? [record.capabilities] : [],
        );
        return (
          answers.length > 0 &&
          answers.every(
            (answer) =>
              answer.currentVersion === PROTOCOL_VERSION_CURRENT && answer.previousVersion === null,
          )
        );
      },
    );
  },
  {
    world: {
      protocol: versionZero(
        { A: [PROTOCOL_VERSION_CURRENT, PROTOCOL_VERSION_CURRENT + 1] },
        "current-only",
      ),
    },
  },
);

scenario(
  "SP-361",
  "Use the disk version commits a restored old copy on the base recorded when found, as a conflict copy if F changed, and is refused for a missing file",
  (world) => {
    world.part("F unchanged since C0 was found", (part) => {
      const found = restoredOldCopy(part);
      const r2 = latestRevisionOf(part);
      part.expect.that(
        "the restored old copy holding C1 was flagged with base R2, and put back",
        () =>
          found !== undefined &&
          found.state === "flagged" &&
          found.contentHash === contentHash(C1) &&
          found.baseRevision === r2?.revisionId,
      );
      part.expect.plainFile(F).toHold(C2);
      part.owner.decide("use-disk-version", found?.findingId);
      part.settle();
      part.expect.that("C1 is committed as F's new revision, based on R2", (truth) => {
        const latest = latestRevisionOf(part);
        return (
          latest !== undefined &&
          latest.contentHash === contentHash(C1) &&
          latest.ordinal === 3 &&
          parentsOf(part, latest.operationId, latest.revisionId).join() === `${r2?.revisionId}` &&
          truth.server.revisions.filter((revision) => revision.contentHash === contentHash(C1))
            .length === 2
        );
      });
      part.expect.serverFile(F).toHold(C1);
    });
    world.part("F changed since C0 was found", (part) => {
      const found = restoredOldCopy(part);
      part.deviceA.edit(F, C3);
      part.settle();
      part.owner.decide("use-disk-version", found?.findingId);
      part.settle();
      part.expect.serverFile(F).toHold(C3);
      part.expect.that("C1 is committed as a conflict copy of F", (truth) =>
        truth.server.revisions.some(
          (revision) =>
            revision.file !== BASELINE_FILE &&
            revision.state === "live" &&
            revision.path !== F &&
            revision.contentHash === contentHash(C1),
        ),
      );
    });
    world.part("a missing file", (part) => {
      part.server.removePlainFile(F);
      part.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
      part.settle();
      const found = findings(part).find(
        (record) => record.path === F && record.category === "missing",
      );
      part.expect.that("the missing file is flagged", () => found?.state === "flagged");
      const revisions = part.truth().server.revisions.length;
      const refused = refusals(part).length;
      part.owner.decide("use-disk-version", found?.findingId);
      part.settle();
      part.expect.that(
        "the action is refused with the reason",
        () =>
          refusals(part).length === refused + 1 &&
          typeof refusals(part).at(-1)?.reason === "string",
      );
      part.expect.that(
        "no revision is created",
        (truth) => truth.server.revisions.length === revisions,
      );
      // The owner puts the file back, so the run ends with the disk matching the journal.
      part.server.writePlainFile(F, C1);
      part.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
      part.settle();
    });
  },
);

function latestRevisionOf(world: World) {
  return world
    .truth()
    .server.revisions.filter((revision) => revision.file === BASELINE_FILE)
    .sort((a, b) => a.ordinal - b.ordinal)
    .at(-1);
}

/** The parents the server stored for a revision. */
function parentsOf(world: World, operationId: string, revision: string): readonly string[] {
  const facts = world.run.serverStore.readOpFacts({
    vault: SCRIPTED_VAULT,
    operationId: operationId as OperationId,
    file: null,
    revisions: [revision as RevisionId],
    paths: [],
    canonicalKeys: [],
    hashes: [],
  });
  return facts.revisions.find((stored) => stored.revisionId === revision)?.parents ?? [];
}

const H1 = "content found on disk";
const H2 = "content changed on disk again";
/** The server's plain-file retry interval (`DEFAULT_PLAIN_FILE_RETRY_MS`): a pending step runs again. */
const PLAIN_RETRY_MS = 60_000;

/** The live conflict copies holding this content: brand-new files at another path. */
function copiesHolding(truth: ReturnType<World["truth"]>, content: string) {
  return truth.server.revisions.filter(
    (revision) =>
      revision.entryKind === "conflict-copy" &&
      revision.file !== BASELINE_FILE &&
      revision.state === "live" &&
      revision.path !== F &&
      revision.contentHash === contentHash(content),
  );
}

/** F's unapplied plain-file changes on the server. */
function pendingAtF(world: World) {
  return world.run.serverStore
    .plainChanges(SCRIPTED_VAULT)
    .filter((change) => change.toPath === F && change.state === "pending");
}

/** How many times the server told the owner a plain-file step at F met a file changed on disk. */
function diskChangedAlerts(world: World): number {
  return world.run
    .ownerAlerts()
    .filter(
      (alert) =>
        alert.kind === "plain-file-failure" && alert.path === F && alert.cause === "disk-changed",
    ).length;
}

/**
 * F's plain file on the server's disk receives H1 and the guard holds the batch, so a held disk
 * finding records H1 at F's path; A then commits C2 as R2. Returns the finding.
 */
function heldFindingThenR2(world: World) {
  world.run.guard.holdDiskChanges();
  world.server.writePlainFile(F, H1);
  world.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
  world.settle();
  const found = findings(world).find((record) => record.path === F && record.state === "held");
  world.expect.that(
    "a held disk finding records H1 at F's path",
    () => found?.contentHash === contentHash(H1),
  );
  world.deviceA.edit(F, C2);
  world.settle();
  world.expect.that(
    "A committed C2 as R2",
    () => latestRevisionOf(world)?.contentHash === contentHash(C2),
  );
  world.expect.plainFile(F).toHold(H1);
  return found;
}

scenario(
  "SP-354",
  "applying a held finding after R2 keeps H1 as a conflict copy and writes C2; a disk changed again to H2 is not overwritten",
  (world) => {
    world.part("the owner applies the held finding", (part) => {
      const found = heldFindingThenR2(part);
      const r2 = latestRevisionOf(part);
      part.owner.decide("use-disk-version", found?.findingId);
      part.settle();
      // R2's plain-file step stayed pending; the server's retry runs it again.
      part.advance(PLAIN_RETRY_MS);
      part.settle();

      part.expect.that(
        "H1 is preserved as a conflict copy",
        (truth) => copiesHolding(truth, H1).length === 1,
      );
      part.expect.that(
        "R2 stays current",
        () => r2 !== undefined && latestRevisionOf(part)?.revisionId === r2.revisionId,
      );
      part.expect.serverFile(F).toHold(C2);
      part.expect.plainFile(F).toHold(C2);
      part.expect.that(
        "no plain-file change at F is left pending",
        () => pendingAtF(part).length === 0,
      );
    });
    world.part("the disk changed to H2 after H1 was preserved", (part) => {
      const found = heldFindingThenR2(part);
      part.owner.decide("use-disk-version", found?.findingId);
      part.settle();
      part.expect.that(
        "H1 is preserved as a conflict copy",
        (truth) => copiesHolding(truth, H1).length === 1,
      );
      part.expect.that("R2's plain-file step is pending, with H1 among its preserved hashes", () =>
        pendingAtF(part).some((change) => change.preservedDiskHashes.includes(contentHash(H1))),
      );
      part.server.writePlainFile(F, H2);
      const alerted = diskChangedAlerts(part);
      part.advance(PLAIN_RETRY_MS);
      part.settle();

      part.expect.that(
        "the plain-file step ran and met a file changed on disk",
        () => diskChangedAlerts(part) > alerted,
      );
      part.expect.plainFile(F).toHold(H2);
      part.expect.that("the step stays pending", () =>
        pendingAtF(part).some((change) => change.contentHash === contentHash(C2)),
      );
      // The watcher then notices H2, and the guard holds it: the run ends with H2 listed for the owner.
      part.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
      part.settle();
      part.expect.plainFile(F).toHold(H2);
    });
  },
);

/** F's plain file on the server's disk goes missing, and the watcher notices. */
function plainFileGoesMissing(world: World): void {
  world.server.removePlainFile(F);
  world.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
  world.settle();
}

scenario(
  "SP-362",
  "a missing file that returned and goes missing again ends its first finding and is flagged anew; a held finding whose content is gone is marked unavailable",
  (world) => {
    world.part("the file goes missing again", (part) => {
      plainFileGoesMissing(part);
      const first = findings(part).find(
        (record) => record.path === F && record.category === "missing",
      );
      part.expect.that("the missing file is flagged", () => first?.state === "flagged");
      // The file returns, so the disk matches the journal.
      part.server.writePlainFile(F, C1);
      part.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
      part.settle();
      part.expect.plainFile(F).toHold(C1);
      plainFileGoesMissing(part);
      const records = findings(part).filter((record) => record.path === F);
      const again = records.find(
        (record) => record.findingId !== first?.findingId && record.state === "flagged",
      );
      part.expect.that(
        "the first finding has ended",
        () => records.find((record) => record.findingId === first?.findingId)?.state === "resolved",
      );
      part.expect.that("a new flagged finding exists", () => again?.category === "missing");
      // The owner puts the file back, so the run ends with the disk matching the journal.
      part.server.writePlainFile(F, C1);
      part.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
      part.settle();
    });
    world.part("a held finding whose content is gone", (part) => {
      part.run.guard.holdDiskChanges();
      part.server.writePlainFile(F, H1);
      part.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
      part.settle();
      const found = findings(part).find((record) => record.path === F && record.state === "held");
      part.expect.that(
        "a held finding records H1 at F's path, and the server retains H1",
        () => found?.contentHash === contentHash(H1) && blobs(part).includes(contentHash(H1)),
      );
      // A storage fault loses H1 from the server's blob store.
      part.run.apply({
        kind: "seed",
        target: { double: "server-store" },
        method: "loseContent",
        args: [SCRIPTED_VAULT, contentHash(H1)],
      });
      part.expect.that("H1 is no longer available", () => !blobs(part).includes(contentHash(H1)));
      const revisions = part.truth().server.revisions.length;
      const refused = refusals(part).length;
      part.owner.decide("use-disk-version", found?.findingId);
      part.settle();
      const after = findings(part).find((record) => record.findingId === found?.findingId);

      part.expect.that(
        "the finding is marked unavailable with the reason",
        () => typeof after?.unavailableReason === "string" && after.unavailableReason.length > 0,
      );
      part.expect.that(
        "the owner is told the reason",
        () =>
          refusals(part).length === refused + 1 &&
          typeof refusals(part).at(-1)?.reason === "string",
      );
      part.expect.that(
        "no revision is created",
        (truth) => truth.server.revisions.length === revisions,
      );
      part.expect.serverFile(F).toHold(C1);
    });
  },
);
