/**
 * User Story 1: an accepted push, lost acknowledgements and retries (T110: SP-001, SP-003 to SP-005,
 * SP-008, SP-009), a server crash at each write step of a content change, delete, move, folder move
 * and multi-operation push (T111: SP-010 to SP-024), a device crash at each step and when an edit
 * must stay queued (T112: SP-025 to SP-033), and duplicate and reordered messages, queue ordering
 * and what may never be pushed (T113: SP-034 to SP-040).
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the ghost ledger, and the messages
 * that really crossed the wire, never what a machine says about itself.
 *
 * How the device reaches the server. A device pushes an edit before uploading its content, so its
 * first push of new content is answered `content-missing` (SP-033), it uploads, and its next push
 * commits. Scenarios that need the committing push wait for the commit (`journalHeadReached`) or
 * for the upload to finish before they arm a fault on it.
 *
 * SP-002 (T183) holds back the flush of O1's journal entry with the `flush-delay` fault.
 *
 * SP-006 and SP-007 (T164) end in A's cold-start reconcile. In SP-006 the retry of O1 reaches the
 * server naming C3, rewritten on the wire as a faulty peer would send it, since a device never
 * changes an operation's content (SP-009). In SP-007 A is down while B commits at 102, so the floor
 * can advance to 102 before A retries.
 */
import type {
  ContentHash,
  DeviceId,
  Operation,
  OperationId,
  OperationResult,
  PullPage,
  PushRequest,
  Request,
  RevisionId,
} from "@obsidockd/protocol";
import {
  checkInv8,
  flushDelayFault,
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
  contentHash,
  deviceCrashed,
  journalHeadReached,
  requestSent,
  responseArrived,
  responseSent,
  serverCrashed,
  type World,
} from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const C3 = "content three";
const F_PATH: string = BASELINE_PATH;
const B_PATH = "notes/b.md";

// Reading the wire. Each reader picks out what really crossed it.

type Arrived = Extract<WireRecord, { event: "response-arrived" }>;
type Sent = Extract<WireRecord, { event: "response-sent" }>;
type Requested = Extract<WireRecord, { event: "request-sent" }>;

/** The operation results a response carries, when it is a push result. */
function pushResults(response: unknown): readonly OperationResult[] {
  const value = response as { kind?: string; results?: OperationResult[] };
  return value.kind === "push-result" ? (value.results ?? []) : [];
}

/**
 * Whether a result decided the operation. A device names content before uploading it, and a
 * `content-missing` answer records nothing: it only asks for the upload, and the operation is sent
 * again with the same ID once the content is there. Every other result is the operation's result.
 */
function decided(result: OperationResult): boolean {
  return result.outcome !== "content-missing";
}

/** The decided results for an operation that reached a device, in the order they arrived. */
function resultsArrived(
  wire: readonly WireRecord[],
  device: string,
  operation: OperationId,
): OperationResult[] {
  return wire
    .filter((record): record is Arrived => record.event === "response-arrived")
    .filter((record) => record.device === device)
    .flatMap((record) => pushResults(record.response))
    .filter((result) => result.operationId === operation && decided(result));
}

/** The decided results for an operation the server put on the wire, arrived or not. */
function resultsSent(wire: readonly WireRecord[], operation: OperationId): OperationResult[] {
  return wire
    .filter((record): record is Sent => record.event === "response-sent")
    .flatMap((record) => pushResults(record.response))
    .filter((result) => result.operationId === operation && decided(result));
}

/** Every push a device sent, with its place in the wire log. */
function pushesFrom(
  wire: readonly WireRecord[],
  device: string,
): { readonly index: number; readonly request: PushRequest }[] {
  return wire.flatMap((record, index) =>
    record.event === "request-sent" && record.device === device && record.request.kind === "push"
      ? [{ index, request: record.request }]
      : [],
  );
}

function carries(request: PushRequest, operation: OperationId): Operation | undefined {
  return request.operations.find((candidate) => candidate.operationId === operation);
}

function contentOf(operation: Operation | undefined): ContentHash | null {
  if (operation === undefined || !("content" in operation)) return null;
  return operation.content.hash;
}

/** A result is the commit of `revision` at `seq`. */
function isCommitOf(result: OperationResult, revision: RevisionId, seq: bigint): boolean {
  return (
    result.outcome === "committed" &&
    result.revision?.revision === revision &&
    result.position?.seq === seq
  );
}

// Reading true state.

/** The revisions an operation's commit created, in the true store. */
function revisionsOf(truth: TrueState, operation: OperationId): TrueRevision[] {
  return truth.server.revisions.filter((revision) => revision.operationId === operation);
}

/** A file's latest revision in the true store. */
function latestOf(truth: TrueState, file: string): TrueRevision | undefined {
  return truth.server.revisions
    .filter((revision) => revision.file === file)
    .reduce<TrueRevision | undefined>(
      (latest, revision) =>
        latest === undefined || revision.ordinal > latest.ordinal ? revision : latest,
      undefined,
    );
}

/** The only revision an operation created, or null when it created none or several. */
function soleRevisionOf(world: World, operation: OperationId): TrueRevision | null {
  const created = revisionsOf(world.truth(), operation);
  return created.length === 1 ? (created[0] as TrueRevision) : null;
}

function entriesOf(truth: TrueState, operation: OperationId): readonly unknown[] {
  return truth.server.journal.filter((entry) => entry.operationId === operation);
}

/**
 * The result of an operation that a device received after a retry is the original one: every
 * result the server sent for it names the same outcome, revision and sequence as the first, and
 * at least one of them reached the device.
 */
function expectOriginalResult(world: World, device: string, label: string): void {
  const operation = world.operation(label);
  world.expect.wire(`every result sent for ${label} to be the original one`, (wire) => {
    const sent = resultsSent(wire, operation);
    const first = sent[0];
    return (
      first !== undefined &&
      first.outcome === "committed" &&
      sent.every(
        (result) =>
          result.outcome === first.outcome &&
          result.revision?.revision === first.revision?.revision &&
          result.position?.seq === first.position?.seq,
      )
    );
  });
  world.expect.wire(`device ${device} to receive the original result of ${label}`, (wire) => {
    const first = resultsSent(wire, operation)[0];
    const arrived = resultsArrived(wire, device, operation);
    return (
      first !== undefined &&
      arrived.length > 0 &&
      arrived.every(
        (result) =>
          result.outcome === first.outcome &&
          result.revision?.revision === first.revision?.revision &&
          result.position?.seq === first.position?.seq,
      )
    );
  });
}

/**
 * The next push result on its way to the device is lost. Called once O1 has committed, it is the
 * result of O1.
 */
function loseNextPushResult(world: World, device = "A"): void {
  world.network.fault(
    { channel: "response", from: "server", to: device, kind: "push-result" },
    { kind: "drop" },
  );
}

// T110: an accepted push, lost acknowledgements and retries.

scenario("SP-001", "an accepted edit commits as R2 at 101 and leaves A's queue", (world) => {
  world.deviceA.edit(F_PATH, C2);
  world.settle();
  const o1 = world.operation("O1");
  world.expect.that("A sent O1 as an edit of F with base R1", (_truth, ledger) =>
    ledger.log.sent.some(
      (sent) =>
        sent.operationId === o1 &&
        sent.kind === "edit" &&
        sent.file === BASELINE_FILE &&
        sent.base === BASELINE_REVISION &&
        sent.contentHash === contentHash(C2),
    ),
  );
  world.expect.outcome("O1", "committed");
  const r2 = soleRevisionOf(world, o1);
  world.expect.that(
    "O1 created exactly one revision, R2, of F at 101 holding C2",
    () =>
      r2 !== null &&
      r2.file === BASELINE_FILE &&
      r2.ordinal === 2 &&
      r2.seq === 101n &&
      r2.contentHash === contentHash(C2),
  );
  world.expect.wire("A's result to be committed, naming R2 at sequence 101", (wire) => {
    const arrived = resultsArrived(wire, "A", o1);
    return (
      r2 !== null &&
      arrived.length === 1 &&
      isCommitOf(arrived[0] as OperationResult, r2.revisionId, 101n)
    );
  });
  world.expect.that("F's current revision to be R2", (truth) => {
    const latest = latestOf(truth, BASELINE_FILE);
    return r2 !== null && latest?.revisionId === r2.revisionId && latest.state === "live";
  });
  world.expect.serverFile(F_PATH).toHold(C2);
  world.expect.journal().toHaveLength(2);
  world.expect.head().toBe(101n);
  world.expect.queue("A").toHaveLength(0);
  world.expect.acknowledged("O1");
});

/** How long the simulated storage holds back the flush of O1's journal entry (SP-002). */
const ENTRY_FLUSH_HOLD_MS = 5_000;

/** Pull pages the server sent to a device, each with when it was sent. */
function pagesSent(
  wire: readonly WireRecord[],
  device: string,
): { readonly at: number; readonly page: PullPage }[] {
  return wire.flatMap((record) =>
    record.event === "response-sent" &&
    record.device === device &&
    record.response.kind === "pull-page"
      ? [{ at: record.at, page: record.response as PullPage }]
      : [],
  );
}

function pageShows(page: PullPage, seq: bigint): boolean {
  return page.head.seq >= seq || page.entries.some((entry) => entry.seq === seq);
}

scenario(
  "SP-002",
  "while O1's journal entry waits for its flush, no result is sent and no pull returns 101",
  (world) => {
    world.deviceA.edit(F_PATH, C2);
    // Long enough for A's push to reach the server and for the commit of O1's entry to be held.
    world.advance(ENTRY_FLUSH_HOLD_MS / 2);
    world.deviceB.resumeSync();
    world.settleUntil(requestSent("B", "pull"));
    world.advance(ENTRY_FLUSH_HOLD_MS / 4);
    world.expect.head().toBe(100n);
    world.settleUntil(journalHeadReached(101n));
    const flushedAt = world.run.driver.now;
    world.settle();

    const o1 = world.operation("O1");
    world.expect.wire("B to pull while O1's entry waited for its flush", (wire) =>
      wire.some(
        (record) =>
          record.event === "request-sent" &&
          record.device === "B" &&
          record.request.kind === "pull" &&
          record.at < flushedAt,
      ),
    );
    world.expect.wire("no result for O1 to be sent before its entry was flushed", (wire) =>
      wire.every(
        (record) =>
          record.event !== "response-sent" ||
          record.at >= flushedAt ||
          !pushResults(record.response).some(
            (result) => result.operationId === o1 && decided(result),
          ),
      ),
    );
    world.expect.wire("no pull to return sequence 101 before the flush", (wire) =>
      [...pagesSent(wire, "A"), ...pagesSent(wire, "B")].every(
        ({ at, page }) => at >= flushedAt || !pageShows(page, 101n),
      ),
    );
    world.expect.wire("committed for O1 to be sent once the flush completed", (wire) =>
      wire.some(
        (record) =>
          record.event === "response-sent" &&
          record.at >= flushedAt &&
          pushResults(record.response).some(
            (result) => result.operationId === o1 && result.outcome === "committed",
          ),
      ),
    );
    world.expect.wire("B's pull to return sequence 101 once the flush completed", (wire) =>
      pagesSent(wire, "B").some(
        ({ at, page }) => at >= flushedAt && page.entries.some((entry) => entry.seq === 101n),
      ),
    );
    world.expect.outcome("O1", "committed");
    world.expect.head().toBe(101n);
    world.expect.acknowledged("O1");
  },
  {
    world: {
      faults: {
        registrations: [
          flushDelayFault({
            odds: { numerator: 1, denominator: 1 },
            minMs: ENTRY_FLUSH_HOLD_MS,
            maxMs: ENTRY_FLUSH_HOLD_MS,
            nodes: "server",
            kinds: ["commit"],
            // Only a commit that adds a journal entry: here, O1's.
            where: ({ subject }) =>
              (subject as { transaction?: { entry?: unknown } }).transaction?.entry !== undefined,
          }),
        ],
        enabled: ["flush-delay"],
      },
    },
  },
);

scenario(
  "SP-003",
  "a failed plain-file step still sends committed, stays pending, and alerts",
  (world) => {
    world.server.failPlainFile();
    world.deviceA.edit(F_PATH, C2);
    world.settle();
    const o1 = world.operation("O1");
    world.expect.outcome("O1", "committed");
    world.expect.wire("A to receive committed for O1", (wire) =>
      resultsArrived(wire, "A", o1).some((result) => result.outcome === "committed"),
    );
    world.expect.wire("committed to be sent while the plain-file change was pending", (wire) =>
      wire.some(
        (record) =>
          record.event === "response-sent" &&
          record.pendingPlainChanges > 0 &&
          pushResults(record.response).some(
            (result) => result.operationId === o1 && result.outcome === "committed",
          ),
      ),
    );
    world.expect.that("O1's plain-file change to stay pending", (truth) =>
      truth.server.plainChanges.some(
        (change) => change.seq === 101n && change.toPath === F_PATH && change.state === "pending",
      ),
    );
    world.expect.plainFile(F_PATH).toHold(C1);
    world.expect.ownerAlerted("plain-file-failure");
  },
);

scenario("SP-004", "a retry after a lost result returns the original result", (world) => {
  world.deviceA.edit(F_PATH, C2);
  world.settleUntil(journalHeadReached(101n));
  loseNextPushResult(world);
  world.settle();
  const o1 = world.operation("O1");
  const r2 = soleRevisionOf(world, o1);
  world.expect.outcome("O1", "committed");
  world.expect.wire(
    "O1's first result to be lost and the server to answer the retry",
    (wire) => resultsSent(wire, o1).length >= 2,
  );
  expectOriginalResult(world, "A", "O1");
  world.expect.wire("A's result to name R2 at sequence 101", (wire) =>
    resultsArrived(wire, "A", o1).every(
      (result) => r2 !== null && isCommitOf(result, r2.revisionId, 101n),
    ),
  );
  world.expect.journal().toHaveLength(2);
  world.expect.that(
    "no revision, conflict copy or delete beyond R2",
    (truth) =>
      truth.server.revisions.length === 2 &&
      truth.server.revisions.every((revision) => revision.state === "live"),
  );
  world.expect.revisionsHolding(C2).toHaveLength(1);
  world.expect.queue("A").toHaveLength(0);
});

scenario(
  "SP-005",
  "a retry after B committed R3 on top of R2 returns R2 and adds nothing",
  (world) => {
    world.deviceA.edit(F_PATH, C2);
    world.settleUntil(journalHeadReached(101n));
    // A goes down with O1 committed and its result on the way, so the result is lost and A cannot
    // retry until B has committed on top of R2.
    world.deviceA.crash();
    world.settle();
    world.expect.nodeDown("A");
    world.expect.deviceFile("B", F_PATH).toHold(C2);
    world.deviceB.edit(F_PATH, C3);
    world.settle();
    world.expect.outcome("O2", "committed");
    world.expect.journal().toHaveLength(3);
    const o1 = world.operation("O1");
    world.expect.wire(
      "A to have received no result for O1 yet",
      (wire) => resultsArrived(wire, "A", o1).length === 0,
    );

    world.deviceA.restart();
    world.settle();
    const r2 = soleRevisionOf(world, o1);
    const r3 = soleRevisionOf(world, world.operation("O2"));
    world.expect.wire("A's retry to return the original committed with R2 at 101", (wire) => {
      const arrived = resultsArrived(wire, "A", o1);
      return (
        r2 !== null &&
        arrived.length > 0 &&
        arrived.every((result) => isCommitOf(result, r2.revisionId, 101n))
      );
    });
    world.expect.that("F's current revision to stay R3", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return r3 !== null && r3.ordinal === 3 && latest?.revisionId === r3.revisionId;
    });
    world.expect.serverFile(F_PATH).toHold(C3);
    world.expect.journal().toHaveLength(3);
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.queue("A").toHaveLength(0);
  },
);

/** The operation record the server holds for an operation, as true state has it. */
function recordOf(truth: TrueState, operation: OperationId) {
  return truth.server.operationRecords.find((record) => record.operationId === operation);
}

scenario(
  "SP-006",
  "O1 sent again with content C3 is operation-id-reused and its record still names R2",
  (world) => {
    world.deviceA.edit(F_PATH, C2);
    world.settleUntil(journalHeadReached(101n));
    // O1 is committed with C2 and its result is lost, so A sends O1 again. That push reaches the
    // server naming C3 in place of C2, as a faulty peer would send it.
    loseNextPushResult(world);
    world.network.fault(
      { channel: "request", from: "A", kind: "push" },
      {
        kind: "rewrite",
        set: [{ path: ["operations", 0, "content", "hash"], value: contentHash(C3) }],
      },
    );
    world.settle();
    const o1 = world.operation("O1");
    const r2 = soleRevisionOf(world, o1);
    world.expect.that(
      "O1 committed C2 as R2",
      () => r2 !== null && r2.ordinal === 2 && r2.contentHash === contentHash(C2),
    );
    world.expect.wire("the server to answer O1 sent again with operation-id-reused", (wire) =>
      wire.some(
        (record) =>
          record.event === "response-sent" &&
          record.device === "A" &&
          pushResults(record.response).some(
            (result) => result.operationId === o1 && result.outcome === "operation-id-reused",
          ),
      ),
    );
    world.expect.wire("A to receive operation-id-reused for O1", (wire) =>
      resultsArrived(wire, "A", o1).some((result) => result.outcome === "operation-id-reused"),
    );
    world.expect.journal().toHaveLength(2);
    world.expect.that("no entry beyond O1's at 101", (truth) => entriesOf(truth, o1).length === 1);
    world.expect.revisionsHolding(C3).toHaveLength(0);
    world.expect.outcome("O1", "committed");
    world.expect.that("the operation record for O1 still names R2", (truth) => {
      const record = recordOf(truth, o1);
      return r2 !== null && record?.revision === r2.revisionId;
    });
  },
);

scenario(
  "SP-007",
  "a retry of O1 below the retention floor is cursor-expired, and the reconcile finds C2",
  (world) => {
    world.deviceA.edit(F_PATH, C2);
    world.settleUntil(journalHeadReached(101n));
    // A goes down with O1 committed at 101 and its result on the way, so the result is lost.
    world.deviceA.crash();
    world.settle();
    world.expect.nodeDown("A");
    const o1 = world.operation("O1");
    world.expect.wire(
      "A to have received no result for O1",
      (wire) => resultsArrived(wire, "A", o1).length === 0,
    );
    // B commits at 102 so the floor can advance to 102.
    world.deviceB.create(B_PATH, C3);
    world.settle();
    world.expect.head().toBe(102n);
    world.server.runRetention(102n);
    world.expect.that("the retention floor is 102", (_truth, ledger) =>
      ledger.log.retentionFloors.some((floor) => floor.floor === 102n),
    );
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settle();

    // A's retry of O1 and what answered it.
    const retryOf = (wire: readonly WireRecord[]) =>
      wire.findIndex(
        (record, index) =>
          index >= from &&
          record.event === "request-sent" &&
          record.device === "A" &&
          record.request.kind === "push" &&
          carries(record.request, o1) !== undefined,
      );
    world.expect.wire("A to retry O1 with its cursor at 100", (wire) => {
      const retry = wire[retryOf(wire)];
      return (
        retry?.event === "request-sent" &&
        retry.request.kind === "push" &&
        retry.request.cursor?.seq === 100n
      );
    });
    world.expect.wire("the retry to be rejected with cursor-expired", (wire) => {
      const retry = retryOf(wire);
      const retried = wire[retry];
      if (retried?.event !== "request-sent" || retried.request.kind !== "push") return false;
      const counter = retried.request.nonce.counter;
      return wire.some(
        (record, index) =>
          index > retry &&
          record.event === "response-arrived" &&
          record.device === "A" &&
          record.response.kind === "rejection" &&
          (record.response as { code?: string }).code === "cursor-expired" &&
          (record.response as { requestCounter?: unknown }).requestCounter === counter,
      );
    });
    world.expect.wire(
      "O1 not to be decided a second time",
      (wire) =>
        resultsSent(wire, o1).length === 1 &&
        resultsArrived(wire, "A", o1).every((result) => result.outcome !== "committed"),
    );
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.that("O1 has one entry, at 101", (truth) => entriesOf(truth, o1).length === 1);
    world.expect.wire("A's cold-start reconcile to find C2 already present at F", (wire) => {
      const begun = wire.findIndex(
        (record, index) =>
          index >= from &&
          record.event === "request-sent" &&
          record.device === "A" &&
          record.request.kind === "cold-start-begin",
      );
      return (
        begun > retryOf(wire) &&
        wire.some(
          (record, index) =>
            index > begun &&
            record.event === "response-arrived" &&
            record.device === "A" &&
            record.response.kind === "offer-result" &&
            (record.response as { results: readonly OperationResult[] }).results.some(
              (result) =>
                result.outcome === "already-present" &&
                result.file === BASELINE_FILE &&
                result.contentHash === contentHash(C2),
            ),
        )
      );
    });
    world.expect.journal().toHaveLength(3);
    world.expect.serverFile(F_PATH).toHold(C2);
    world.expect.deviceFile("A", F_PATH).toHold(C2);
    world.expect.queue("A").toHaveLength(0);
  },
);

/** The push of an operation whose response was lost: the last one sent before its first result. */
function lostPush(
  wire: readonly WireRecord[],
  device: string,
  operation: OperationId,
): { readonly index: number; readonly request: PushRequest } | undefined {
  const answered = wire.findIndex(
    (record) =>
      record.event === "response-sent" &&
      pushResults(record.response).some(
        (result) => result.operationId === operation && decided(result),
      ),
  );
  return pushesFrom(wire, device)
    .filter((push) => push.index < answered && carries(push.request, operation) !== undefined)
    .at(-1);
}

scenario("SP-008", "after no response, A's first request is the retry of O1", (world) => {
  world.deviceA.edit(F_PATH, C2);
  world.settleUntil(journalHeadReached(101n));
  loseNextPushResult(world);
  world.settle();
  const o1 = world.operation("O1");
  world.expect.wire("A's push of O1 to have had no response", (wire) => {
    const lost = lostPush(wire, "A", o1);
    return (
      lost !== undefined &&
      !wire.some(
        (record, index) =>
          index > lost.index &&
          record.event === "response-arrived" &&
          record.device === "A" &&
          (record.response as { requestCounter?: unknown }).requestCounter ===
            lost.request.nonce.counter,
      )
    );
  });
  world.expect.wire(
    "A's first sequenced request after that to retry O1, same ID, higher counter",
    (wire) => {
      const lost = lostPush(wire, "A", o1);
      if (lost === undefined) return false;
      const next = wire.find(
        (record, index): record is Requested =>
          index > lost.index && record.event === "request-sent" && record.device === "A",
      );
      return (
        next?.request.kind === "push" &&
        carries(next.request, o1) !== undefined &&
        next.request.nonce.counter > lost.request.nonce.counter
      );
    },
  );
  world.expect.wire("no pull from A before the retry of O1 has a response", (wire) => {
    const lost = lostPush(wire, "A", o1);
    if (lost === undefined) return false;
    const answered = wire.findIndex(
      (record, index) =>
        index > lost.index &&
        record.event === "response-arrived" &&
        record.device === "A" &&
        pushResults(record.response).some((result) => result.operationId === o1 && decided(result)),
    );
    return (
      answered > lost.index &&
      wire
        .slice(lost.index, answered)
        .every(
          (record) =>
            record.event !== "request-sent" ||
            record.device !== "A" ||
            record.request.kind !== "pull",
        )
    );
  });
  world.expect.outcome("O1", "committed");
  world.expect.journal().toHaveLength(2);
  world.expect.queue("A").toHaveLength(0);
});

scenario("SP-009", "a retry keeps C2, and C3 follows as O2 based on O1's revision", (world) => {
  world.deviceA.edit(F_PATH, C2);
  world.settleUntil(journalHeadReached(101n));
  // O1 is committed and its result is lost. The user then saves C3.
  loseNextPushResult(world);
  world.deviceA.edit(F_PATH, C3);
  world.settle();
  const o1 = world.operation("O1");
  const r2 = soleRevisionOf(world, o1);
  world.expect.wire("every push of O1 to carry C2", (wire) => {
    const pushes = pushesFrom(wire, "A").filter((push) => carries(push.request, o1));
    return (
      pushes.length >= 2 &&
      pushes.every((push) => contentOf(carries(push.request, o1)) === contentHash(C2))
    );
  });
  world.expect.wire("C3 to go only as a new operation, after O1's outcome, based on R2", (wire) => {
    const sentC3 = pushesFrom(wire, "A").flatMap((push) =>
      push.request.operations
        .filter((operation) => contentOf(operation) === contentHash(C3))
        .map((operation) => ({ index: push.index, operation })),
    );
    const outcomeKnown = wire.findIndex(
      (record) =>
        record.event === "response-arrived" &&
        record.device === "A" &&
        pushResults(record.response).some((result) => result.operationId === o1 && decided(result)),
    );
    return (
      r2 !== null &&
      sentC3.length > 0 &&
      outcomeKnown >= 0 &&
      sentC3.every(
        ({ index, operation }) =>
          operation.operationId !== o1 &&
          index > outcomeKnown &&
          operation.kind === "edit" &&
          operation.base.revision === r2.revisionId,
      )
    );
  });
  world.expect.outcome("O1", "committed");
  world.expect.outcome("O2", "committed");
  world.expect.serverFile(F_PATH).toHold(C3);
  world.expect.revisionsHolding(C2).toHaveLength(1);
  world.expect.queue("A").toHaveLength(0);
});

// T111: a server crash at each write step.

/** The server restarts and A, back in touch, retries what it has not had a result for. */
function restartAndRetry(world: World): void {
  world.server.restart();
  world.deviceA.resumeSync();
  world.settle();
}

/**
 * Every response the restarted server sent was sent with no plain-file change still pending, so
 * every committed change was finished at startup before sync resumed.
 */
function expectPlainFilesFinishedBeforeSync(world: World): void {
  world.expect.wire(
    "the restarted server to answer only once no plain-file change is pending",
    (wire) => {
      const after = wire.filter(
        (record): record is Sent =>
          record.event === "response-sent" && record.serverIncarnation > 1,
      );
      return after.length > 0 && after.every((record) => record.pendingPlainChanges === 0);
    },
  );
}

scenario("SP-010", "a crash after receiving O1, before its content is stored", (world) => {
  // A pushes O1 before uploading C2, so the first request the server receives is that push.
  world.server.crashAt("S1-received");
  world.deviceA.edit(F_PATH, C2);
  world.settleUntil(serverCrashed());
  world.expect.crashReached("S1-received");
  world.expect.that(
    "nothing of O1 to be stored when the server crashed",
    (truth) =>
      truth.server.blobs.every((blob) => blob.contentHash !== contentHash(C2)) &&
      truth.server.journal.length === 1,
  );
  restartAndRetry(world);
  world.expect.outcome("O1", "committed");
  world.expect.wire("A to receive committed for O1", (wire) =>
    resultsArrived(wire, "A", world.operation("O1")).some(
      (result) => result.outcome === "committed",
    ),
  );
  world.expect.revisionsHolding(C2).toHaveLength(1);
  world.expect.journal().toHaveLength(2);
});

scenario("SP-011", "a crash after O1's content is stored, before its entry commits", (world) => {
  // A device's content reaches the store through an upload session, never in the push itself, so
  // C2 is durable once its one chunk is stored. The push that commits O1 comes after that.
  world.server.crashAt("S2-content-stored", {
    at: { phase: "effect-performed", kind: "put-chunk" },
  });
  world.deviceA.edit(F_PATH, C2);
  world.settleUntil(serverCrashed());
  world.expect.crashReached("S2-content-stored");
  world.expect.that(
    "C2 to be durable and the journal to show no entry for O1",
    (truth) =>
      truth.server.blobs.some((blob) => blob.contentHash === contentHash(C2) && blob.readable) &&
      truth.server.journal.length === 1,
  );
  restartAndRetry(world);
  world.expect.outcome("O1", "committed");
  world.expect.wire("A to receive committed for O1", (wire) =>
    resultsArrived(wire, "A", world.operation("O1")).some(
      (result) => result.outcome === "committed",
    ),
  );
  world.expect.revisionsHolding(C2).toHaveLength(1);
  world.expect.journal().toHaveLength(2);
});

scenario("SP-012", "a crash after O1 commits, before its plain file is applied", (world) => {
  world.deviceA.edit(F_PATH, C2);
  // The commit at 101 is flushed, and the server goes down before its plain-file step runs.
  world.settleUntil(journalHeadReached(101n));
  world.server.crash();
  const o1 = world.operation("O1");
  world.expect.that(
    "O1's entry to be committed and its plain-file change pending",
    (truth) =>
      entriesOf(truth, o1).length === 1 &&
      truth.server.plainChanges.some((change) => change.seq === 101n && change.state === "pending"),
  );
  world.expect.plainFile(F_PATH).toHold(C1);
  restartAndRetry(world);
  world.expect.plainFile(F_PATH).toHold(C2);
  expectPlainFilesFinishedBeforeSync(world);
  expectOriginalResult(world, "A", "O1");
  world.expect.journal().toHaveLength(2);
  world.expect.revisionsHolding(C2).toHaveLength(1);
});

scenario(
  "SP-013",
  "a crash after O1's plain file is applied, before the result is sent",
  (world) => {
    world.server.crashAt("S6-plain-applied");
    world.deviceA.edit(F_PATH, C2);
    world.settleUntil(serverCrashed());
    world.expect.crashReached("S6-plain-applied");
    world.expect.plainFile(F_PATH).toHold(C2);
    restartAndRetry(world);
    world.expect.outcome("O1", "committed");
    expectOriginalResult(world, "A", "O1");
    world.expect.journal().toHaveLength(2);
    world.expect.revisionsHolding(C2).toHaveLength(1);
  },
);

scenario("SP-014", "a crash just after O1's result is sent, and the result is lost", (world) => {
  world.deviceA.edit(F_PATH, C2);
  // Armed once O1 has committed, so the next result the server sends is O1's.
  world.settleUntil(journalHeadReached(101n));
  world.server.crashAt("S7-sent");
  world.settleUntil(serverCrashed());
  world.expect.crashReached("S7-sent");
  restartAndRetry(world);
  world.expect.outcome("O1", "committed");
  expectOriginalResult(world, "A", "O1");
  world.expect.wire(
    "the result sent before the crash to be lost",
    (wire) => resultsSent(wire, world.operation("O1")).length >= 2,
  );
  world.expect.journal().toHaveLength(2);
  world.expect.revisionsHolding(C2).toHaveLength(1);
});

/** Every delete revision in the true store. */
function deleteRevisions(truth: TrueState): TrueRevision[] {
  return truth.server.revisions.filter((revision) => revision.entryKind === "delete");
}

scenario("SP-015", "a crash after receiving a delete of F, before it commits", (world) => {
  world.server.crashAt("S1-received");
  world.deviceA.remove(F_PATH);
  world.settleUntil(serverCrashed());
  world.expect.crashReached("S1-received");
  world.expect.journal().toHaveLength(1);
  restartAndRetry(world);
  world.expect.outcome("O1", "committed");
  world.expect.that("exactly one delete revision, based on R1", (truth, ledger) => {
    const deletes = deleteRevisions(truth);
    return (
      deletes.length === 1 &&
      ledger.log.sent.some(
        (sent) =>
          sent.operationId === deletes[0]?.operationId &&
          sent.kind === "delete" &&
          sent.base === BASELINE_REVISION,
      )
    );
  });
  world.expect.serverFile(F_PATH).toBeAbsent();
  world.expect.journal().toHaveLength(2);
});

scenario(
  "SP-016",
  "a crash after the delete commits, before the plain file is removed",
  (world) => {
    world.deviceA.remove(F_PATH);
    world.settleUntil(journalHeadReached(101n));
    world.server.crash();
    world.expect.that(
      "the delete to be committed and its plain-file removal pending",
      (truth) =>
        deleteRevisions(truth).length === 1 &&
        truth.server.plainChanges.some(
          (change) =>
            change.seq === 101n && change.action === "remove" && change.state === "pending",
        ),
    );
    world.expect.plainFile(F_PATH).toHold(C1);
    restartAndRetry(world);
    world.expect.plainFile(F_PATH).toBeAbsent();
    expectPlainFilesFinishedBeforeSync(world);
    expectOriginalResult(world, "A", "O1");
    world.expect.that("no second delete revision", (truth) => deleteRevisions(truth).length === 1);
    world.expect.journal().toHaveLength(2);
  },
);

scenario(
  "SP-017",
  "a crash after F's plain file is removed, before the result is sent",
  (world) => {
    world.server.crashAt("S6-plain-applied");
    world.deviceA.remove(F_PATH);
    world.settleUntil(serverCrashed());
    world.expect.crashReached("S6-plain-applied");
    world.expect.plainFile(F_PATH).toBeAbsent();
    restartAndRetry(world);
    world.expect.outcome("O1", "committed");
    expectOriginalResult(world, "A", "O1");
    world.expect.that(
      "exactly one delete revision",
      (truth) => deleteRevisions(truth).length === 1,
    );
    world.expect.journal().toHaveLength(2);
  },
);

/** Every move revision in the true store. */
function moveRevisions(truth: TrueState): TrueRevision[] {
  return truth.server.revisions.filter((revision) => revision.entryKind === "move");
}

scenario("SP-018", "a crash after receiving a move of F, before it commits", (world) => {
  world.server.crashAt("S1-received");
  world.deviceA.move(F_PATH, B_PATH);
  world.settleUntil(serverCrashed());
  world.expect.crashReached("S1-received");
  world.expect.journal().toHaveLength(1);
  restartAndRetry(world);
  world.expect.outcome("O1", "committed");
  world.expect.that("exactly one move revision, taking F to notes/b.md", (truth) => {
    const moves = moveRevisions(truth);
    return moves.length === 1 && moves[0]?.file === BASELINE_FILE && moves[0].path === B_PATH;
  });
  world.expect.serverFile(B_PATH).toHold(C1);
  world.expect.serverFile(F_PATH).toBeAbsent();
  world.expect.journal().toHaveLength(2);
});

scenario("SP-019", "a crash after the move commits, before the plain file moves", (world) => {
  world.deviceA.move(F_PATH, B_PATH);
  world.settleUntil(journalHeadReached(101n));
  world.server.crash();
  world.expect.that(
    "the move to be committed and its plain-file move pending",
    (truth) =>
      moveRevisions(truth).length === 1 &&
      truth.server.plainChanges.some((change) => change.seq === 101n && change.state === "pending"),
  );
  world.expect.plainFile(F_PATH).toHold(C1);
  restartAndRetry(world);
  world.expect.plainFile(B_PATH).toHold(C1);
  world.expect.plainFile(F_PATH).toBeAbsent();
  expectPlainFilesFinishedBeforeSync(world);
  expectOriginalResult(world, "A", "O1");
  world.expect.that("exactly one move revision", (truth) => moveRevisions(truth).length === 1);
  world.expect.journal().toHaveLength(2);
});

scenario("SP-020", "a crash after the plain file moves, before the result is sent", (world) => {
  world.server.crashAt("S6-plain-applied");
  world.deviceA.move(F_PATH, B_PATH);
  world.settleUntil(serverCrashed());
  world.expect.crashReached("S6-plain-applied");
  world.expect.plainFile(B_PATH).toHold(C1);
  restartAndRetry(world);
  world.expect.outcome("O1", "committed");
  expectOriginalResult(world, "A", "O1");
  world.expect.that("exactly one move revision", (truth) => moveRevisions(truth).length === 1);
  world.expect.journal().toHaveLength(2);
});

// Folder moves: three files in one folder, moved together.

const FOLDER = "projects";
const MOVED_FOLDER = "archive";
const MEMBERS = ["one.md", "three.md", "two.md"] as const;
const memberContent = (name: string) => `member ${name}`;
const oldPath = (name: string) => `${FOLDER}/${name}`;
const newPath = (name: string) => `${MOVED_FOLDER}/${name}`;

/** A creates three files in one folder, at 101 to 103, and every node syncs them. */
function seedFolder(world: World): bigint {
  for (const name of MEMBERS) world.deviceA.create(oldPath(name), memberContent(name));
  world.settle();
  for (const name of MEMBERS) {
    world.expect.plainFile(oldPath(name)).toHold(memberContent(name));
    world.expect.deviceFile("B", oldPath(name)).toHold(memberContent(name));
  }
  world.expect.head().toBe(103n);
  return 103n;
}

/** The folder move's revisions in the true store: one per member, all at one sequence. */
function folderMoveRevisions(truth: TrueState): TrueRevision[] {
  return truth.server.revisions.filter((revision) => revision.entryKind === "folder-move");
}

function expectFolderMovedOnce(world: World): void {
  world.expect.that("one folder-move entry moving all 3 files at one sequence", (truth) => {
    const revisions = folderMoveRevisions(truth);
    const seqs = new Set(revisions.map((revision) => revision.seq));
    const entries = truth.server.journal.filter((entry) => entry.kind === "folder-move");
    return revisions.length === 3 && seqs.size === 1 && entries.length === 1;
  });
  for (const name of MEMBERS) {
    world.expect.serverFile(newPath(name)).toHold(memberContent(name));
    world.expect.serverFile(oldPath(name)).toBeAbsent();
  }
}

scenario(
  "SP-021",
  "a crash after receiving a folder move of 3 files, before it commits",
  (world) => {
    const head = seedFolder(world);
    world.server.crashAt("S1-received");
    world.deviceA.moveFolder(FOLDER, MOVED_FOLDER);
    world.settleUntil(serverCrashed());
    world.expect.crashReached("S1-received");
    world.expect.head().toBe(head);
    for (const name of MEMBERS) {
      world.expect.serverFile(oldPath(name)).toHold(memberContent(name));
      world.expect.plainFile(oldPath(name)).toHold(memberContent(name));
    }
    restartAndRetry(world);
    const move = world.operation("O4");
    world.expect.outcome("O4", "committed");
    world.expect.that("O4 to be the folder move", (_truth, ledger) =>
      ledger.log.sent.some((sent) => sent.operationId === move && sent.kind === "folder-move"),
    );
    expectFolderMovedOnce(world);
  },
);

scenario("SP-022", "a crash after a folder move commits and 1 of 3 plain files moved", (world) => {
  const head = seedFolder(world);
  world.deviceA.moveFolder(FOLDER, MOVED_FOLDER);
  world.settleUntil(journalHeadReached(head + 1n));
  // The commit is flushed. The server goes down once the first member's plain file has moved.
  world.server.crashAt("S5-plain-partial", {
    at: { phase: "effect-performed", kind: "apply-plain-file" },
  });
  world.settleUntil(serverCrashed());
  world.expect.crashReached("S5-plain-partial");
  world.expect.that("exactly 1 of the 3 plain files to have moved", (truth) => {
    const moved = MEMBERS.filter((name) =>
      truth.server.plainFiles.some((file) => file.path === newPath(name)),
    );
    return moved.length === 1;
  });
  restartAndRetry(world);
  for (const name of MEMBERS) {
    world.expect.plainFile(newPath(name)).toHold(memberContent(name));
    world.expect.plainFile(oldPath(name)).toBeAbsent();
  }
  expectPlainFilesFinishedBeforeSync(world);
  expectOriginalResult(world, "A", "O4");
  expectFolderMovedOnce(world);
});

scenario("SP-023", "a crash after all 3 plain files moved, before the result is sent", (world) => {
  const head = seedFolder(world);
  world.deviceA.moveFolder(FOLDER, MOVED_FOLDER);
  world.settleUntil(journalHeadReached(head + 1n));
  // The third member's plain-file step is the last before the result.
  world.server.crashAt("S6-plain-applied", {
    at: { phase: "effect-performed", kind: "apply-plain-file", occurrence: 3 },
  });
  world.settleUntil(serverCrashed());
  world.expect.crashReached("S6-plain-applied");
  for (const name of MEMBERS) world.expect.plainFile(newPath(name)).toHold(memberContent(name));
  restartAndRetry(world);
  world.expect.outcome("O4", "committed");
  expectOriginalResult(world, "A", "O4");
  expectFolderMovedOnce(world);
  world.expect.head().toBe(head + 1n);
});

// A push of three operations.

const THREE = ["notes/x.md", "notes/y.md", "notes/z.md"] as const;

scenario("SP-024", "a crash after O2 of a 3-operation push commits", (world) => {
  for (const path of THREE) world.deviceA.create(path, `new ${path}`);
  // O1 and O2 are committed, at 101 and 102, and the server goes down before deciding O3.
  world.settleUntil(journalHeadReached(102n));
  world.server.crash();
  world.expect.queue("A").toHaveLength(3);
  world.expect.wire("one push to carry O1, O2 and O3", (wire) => {
    const ids = ["O1", "O2", "O3"].map((label) => world.operation(label));
    return pushesFrom(wire, "A").some((push) => ids.every((id) => carries(push.request, id)));
  });
  world.expect.journal().toHaveLength(3);
  world.expect.noOutcome("O3");
  restartAndRetry(world);
  expectOriginalResult(world, "A", "O1");
  expectOriginalResult(world, "A", "O2");
  for (const [label, seq] of [
    ["O1", 101n],
    ["O2", 102n],
  ] as const) {
    const operation = world.operation(label);
    const committed = soleRevisionOf(world, operation);
    world.expect.wire(`A's result for ${label} to be its commit at ${seq}`, (wire) =>
      resultsArrived(wire, "A", operation).every(
        (result) => committed !== null && isCommitOf(result, committed.revisionId, seq),
      ),
    );
  }
  world.expect.outcome("O3", "committed");
  world.expect.that(
    "O3 to be committed once",
    (truth) => entriesOf(truth, world.operation("O3")).length === 1,
  );
  world.expect.journal().toHaveLength(4);
  for (const path of THREE) world.expect.serverFile(path).toHold(`new ${path}`);
  world.expect.queue("A").toHaveLength(0);
});

// Part B: device crashes, queued edits, duplicates, ordering and what is never pushed.

const F = BASELINE_PATH;

// Reading the wire.

type SentRecord = Extract<WireRecord, { event: "request-sent" }>;
type ArrivedRecord = Extract<WireRecord, { event: "response-arrived" }>;

function operationsOf(request: Request): readonly Operation[] {
  return request.kind === "push" ? request.operations : [];
}

function resultsOf(record: WireRecord): readonly OperationResult[] {
  if (record.event === "request-sent") return [];
  return record.response.kind === "push-result" ? record.response.results : [];
}

/** The device's pushes, in the order sent, with their index in the whole wire record. */
function pushesBy(
  wire: readonly WireRecord[],
  device: DeviceId,
): { at: number; push: SentRecord }[] {
  return wire.flatMap((record, at) =>
    record.event === "request-sent" && record.device === device && record.request.kind === "push"
      ? [{ at, push: record }]
      : [],
  );
}

/** Where on the wire the first push carrying this operation was sent, or -1. */
function firstSent(wire: readonly WireRecord[], operationId: string): number {
  return wire.findIndex(
    (record) =>
      record.event === "request-sent" &&
      operationsOf(record.request).some((operation) => operation.operationId === operationId),
  );
}

/** Where on the wire the first result of this outcome for this operation reached a device, or -1. */
function firstResult(wire: readonly WireRecord[], operationId: string, outcome: string): number {
  return wire.findIndex(
    (record) =>
      record.event === "response-arrived" &&
      resultsOf(record).some(
        (result) => result.operationId === operationId && result.outcome === outcome,
      ),
  );
}

/** The first operation a push carried. */
function firstOperation(entry: { push: SentRecord } | undefined): Operation | undefined {
  return entry === undefined ? undefined : operationsOf(entry.push.request)[0];
}

/** The last response that reached the device. */
function lastArrived(wire: readonly WireRecord[], device: DeviceId): ArrivedRecord | undefined {
  return wire
    .filter(
      (record): record is ArrivedRecord =>
        record.event === "response-arrived" && record.device === device,
    )
    .at(-1);
}

/** The results of committed push results the server sent, in order. */
function committedResultsSent(wire: readonly WireRecord[]): OperationResult[] {
  return wire.flatMap((record) =>
    record.event === "response-sent" && record.response.kind === "push-result"
      ? record.response.results.filter((result) => result.outcome === "committed")
      : [],
  );
}

// SP-025 to SP-027: device crash at each step.

scenario(
  "SP-025",
  "a device that crashed before sending a queued edit sends it on restart",
  (world) => {
    world.settle();
    world.deviceA.crashAt("D3-counter");
    world.deviceA.edit(F, C2);
    world.settleUntil(deviceCrashed("A"));
    world.expect.crashReached("D3-counter");
    world.expect.queue("A").toHaveLength(1);
    world.expect.wire(
      "A sent no push before it crashed",
      (wire) => pushesBy(wire, "A").length === 0,
    );
    const queued = world.truth().devices.find((device) => device.device === "A")?.queue[0];

    world.deviceA.restart();
    world.settle();
    world.expect.wire(
      "A's first push after restart carries the queued O1 with content C2",
      (wire) => {
        const operation = firstOperation(pushesBy(wire, "A")[0]);
        return (
          queued !== undefined &&
          queued.contentHash === contentHash(C2) &&
          operation?.operationId === queued.operationId &&
          contentOf(operation) === contentHash(C2)
        );
      },
    );
    world.expect.outcome("O1", "committed");
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.queue("A").toHaveLength(0);
  },
);

scenario(
  "SP-026",
  "a device that crashed after the server committed retries and clears once",
  (world) => {
    world.deviceA.edit(F, C2);
    world.settleUntil(journalHeadReached(101n));
    world.deviceA.crash();
    world.expect.nodeDown("A");
    world.expect.outcome("O1", "committed");
    world.expect.queue("A").toHaveLength(1);
    world.expect.wire("no result of O1's commit reached A", (wire) =>
      pushesBy(wire, "A").every(({ push }) =>
        operationsOf(push.request).every(
          (op) => firstResult(wire, op.operationId, "committed") < 0,
        ),
      ),
    );

    world.deviceA.restart();
    world.settle();
    world.expect.wire(
      "A retried O1 after restart and received the original committed result",
      (wire) => {
        const o1 = firstOperation(pushesBy(wire, "A")[0]);
        // The first push of O1 asked for C2's upload, the second committed, the third is the retry.
        const retry = pushesBy(wire, "A").filter(({ push }) =>
          operationsOf(push.request).some((op) => op.operationId === o1?.operationId),
        )[2];
        return (
          o1 !== undefined &&
          retry !== undefined &&
          firstResult(wire, o1.operationId, "committed") > retry.at
        );
      },
    );
    world.expect.acknowledged("O1");
    world.expect.that(
      "A cleared O1 exactly once: one valid acknowledgement, one queued record",
      (_truth, ledger) => {
        const o1 = ledger.log.sent[0]?.operationId;
        return (
          ledger.log.acknowledgements.filter((ack) => ack.operationId === o1).length === 1 &&
          ledger.log.editsRecorded.filter((edit) => edit.operationId === o1).length === 1
        );
      },
    );
    world.expect.queue("A").toHaveLength(0);
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.journal().toHaveLength(2);
  },
);

scenario(
  "SP-027",
  "a result received but not recorded before a crash is fetched again",
  (world) => {
    world.deviceA.edit(F, C2);
    world.settleUntil(journalHeadReached(101n));
    world.deviceA.crashAt("D5-received");
    world.settleUntil(deviceCrashed("A"));
    world.expect.crashReached("D5-received");
    world.expect.queue("A").toHaveLength(1);

    world.deviceA.restart();
    world.settle();
    world.expect.wire(
      "the committed result of O1 reached A twice: before the crash, and again",
      (wire) => {
        const o1 = firstOperation(pushesBy(wire, "A")[0]);
        const results = wire.filter(
          (record) =>
            record.event === "response-arrived" &&
            resultsOf(record).some(
              (result) => result.operationId === o1?.operationId && result.outcome === "committed",
            ),
        );
        return o1 !== undefined && results.length === 2;
      },
    );
    world.expect.outcome("O1", "committed");
    world.expect.acknowledged("O1");
    world.expect.queue("A").toHaveLength(0);
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.journal().toHaveLength(2);
  },
);

// SP-028 to SP-033: when an edit must stay queued.

scenario("SP-028", "an edit whose connection closed without a result stays queued", (world) => {
  world.deviceA.edit(F, C2);
  world.settleUntil(journalHeadReached(101n));
  world.network.fault({ channel: "response", to: "A", kind: "push-result" }, { kind: "drop" });
  world.settleUntil(requestSent("A", "push"));
  world.expect.queue("A").toHaveLength(1);
  world.expect.that("A holds O1 with content C2", (truth) =>
    truth.devices.some(
      (device) =>
        device.device === "A" &&
        device.queue.length === 1 &&
        device.queue[0]?.contentHash === contentHash(C2),
    ),
  );
  world.settle();
  world.expect.queue("A").toHaveLength(0);
  world.expect.revisionsHolding(C2).toHaveLength(1);
});

scenario(
  "SP-029",
  "an edit rejected with sync-unavailable stays queued with the same ID",
  (world) => {
    // The vault stays closed while a plain-file change left unfinished at startup cannot be applied.
    world.deviceB.create("notes/b.md", "a note from B");
    world.settleUntil(responseSent("B", "upload-chunk"));
    world.server.crashAt("S4-committed", {
      at: { phase: "effect-performed", kind: "commit", occurrence: 2 },
    });
    world.settleUntil(serverCrashed());
    world.server.restart();
    world.server.failPlainFile(1);

    world.deviceA.edit(F, C2);
    world.settleUntil(responseArrived("A", "rejection"));
    world.expect.wire("A's push was rejected with sync-unavailable", (wire) => {
      const last = lastArrived(wire, "A");
      return last?.response.kind === "rejection" && last.response.code === "sync-unavailable";
    });
    world.settleUntil(requestSent("A", "push"));
    world.expect.queue("A").toHaveLength(1);
    world.expect.wire(
      "A's next push carries the rejected push's operation, with the same ID",
      (wire) => {
        const rejection = wire.findIndex(
          (record) =>
            record.event === "response-arrived" &&
            record.device === "A" &&
            record.response.kind === "rejection",
        );
        const pushes = pushesBy(wire, "A");
        const rejected = firstOperation(pushes.filter(({ at }) => at < rejection).at(-1));
        const retry = firstOperation(pushes.find(({ at }) => at > rejection));
        return rejected !== undefined && rejected.operationId === retry?.operationId;
      },
    );
    world.expect.that("A's queue holds that same operation", (truth, ledger) =>
      truth.devices.some(
        (device) =>
          device.device === "A" && device.queue[0]?.operationId === ledger.log.sent[1]?.operationId,
      ),
    );
    world.settle();
    world.expect.outcome("O2", "committed");
    world.expect.serverFile(F).toHold(C2);
  },
);

scenario("SP-030", "a committed result naming other content keeps the edit queued", (world) => {
  world.deviceA.edit(F, C2);
  world.settleUntil(journalHeadReached(101n));
  world.network.fault(
    { channel: "response", to: "A", kind: "push-result" },
    { kind: "rewrite", set: [{ path: ["results", 0, "contentHash"], value: contentHash(C3) }] },
  );
  world.settleUntil(responseArrived("A", "push-result"));
  world.settleUntil(requestSent("A", "push"));
  world.expect.queue("A").toHaveLength(1);
  world.expect.deviceFile("A", F).toHold(C2);
  world.expect.userNotified("A", "protocol-error", "content-hash-differs");
  world.settle();
  world.expect.queue("A").toHaveLength(0);
  world.expect.revisionsHolding(C2).toHaveLength(1);
});

scenario(
  "SP-031",
  "a committed result carrying another epoch is neither cleared nor applied",
  (world) => {
    world.deviceA.edit(F, C2);
    world.settleUntil(journalHeadReached(101n));
    world.network.fault(
      { channel: "response", to: "A", kind: "push-result" },
      {
        kind: "rewrite",
        set: [{ path: ["epoch"], value: "22222222-2222-4222-8222-222222222222" }],
      },
    );
    world.settleUntil(responseArrived("A", "push-result"));
    world.settleUntil(requestSent("A", "push"));
    world.expect.queue("A").toHaveLength(1);
    world.expect.that("A has not applied the result: its binding of F still has base C1", (truth) =>
      truth.devices.some(
        (device) =>
          device.device === "A" &&
          device.bindings.some(
            (binding) => binding.path === F && binding.baseHash === contentHash(C1),
          ),
      ),
    );
    world.expect.cursor("A").toBe(100n);
    world.settle();
    world.expect.queue("A").toHaveLength(0);
    world.expect.revisionsHolding(C2).toHaveLength(1);
  },
);

scenario(
  "SP-032",
  "a push at the vault's quota is retried later and commits once space is freed",
  (world) => {
    world.server.setQuota(1);
    world.deviceA.edit(F, C2);
    // The first result asks for C2's upload, the second decides the push.
    world.settleUntil(responseArrived("A", "push-result", 2));
    world.expect.wire("O1's outcome is retry-later", (wire) => {
      const last = lastArrived(wire, "A");
      return (
        last !== undefined && resultsOf(last).some((result) => result.outcome === "retry-later")
      );
    });
    // Long enough for A to act on the result, and well short of its 30-second retry.
    world.advance(1_000);
    world.expect.revisionsHolding(C2).toHaveLength(0);
    world.expect.queue("A").toHaveLength(1);
    world.expect.userNotified("A", "retry-later", "quota");
    world.expect.ownerAlerted("quota");

    world.server.setQuota(null);
    world.settle();
    world.expect.outcome("O1", "committed");
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.queue("A").toHaveLength(0);
  },
);

scenario(
  "SP-033",
  "a push before its content is uploaded is content-missing, then commits",
  (world) => {
    world.deviceA.edit(F, C2);
    world.settleUntil(responseArrived("A", "push-result"));
    world.expect.wire("O1's first outcome is content-missing naming C2", (wire) => {
      const last = lastArrived(wire, "A");
      return (
        last !== undefined &&
        resultsOf(last).some(
          (result) =>
            result.outcome === "content-missing" &&
            (result.missingContent ?? []).includes(contentHash(C2)),
        )
      );
    });
    world.expect.that("the server did not hold C2", (truth) =>
      truth.server.blobs.every((blob) => blob.contentHash !== contentHash(C2)),
    );
    world.expect.revisionsHolding(C2).toHaveLength(0);
    world.expect.journal().toHaveLength(1);

    world.settle();
    world.expect.outcome("O1", "committed");
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.journal().toHaveLength(2);
  },
);

// SP-034 to SP-036: duplicate and reordered messages.

scenario("SP-034", "a delayed copy of a committed push is rejected nonce-regressed", (world) => {
  world.deviceA.edit(F, C2);
  world.settleUntil(responseSent("A", "upload-chunk"));
  // The committing push is delayed. A crashes once it is sent, so its retry goes out first.
  world.network.fault(
    { channel: "request", from: "A", kind: "push" },
    { kind: "delay", byMs: 5_000 },
  );
  world.deviceA.crashAt("D4-sent", { outbound: "deliver" });
  world.settleUntil(deviceCrashed("A"));
  world.deviceA.restart();
  world.settle();

  world.expect.wire(
    "A's retry committed O1 before the delayed copy was rejected nonce-regressed",
    (wire) => {
      const committed = wire.findIndex(
        (record) =>
          record.event === "response-sent" &&
          record.response.kind === "push-result" &&
          record.response.results.some((result) => result.outcome === "committed"),
      );
      const rejected = wire.findIndex(
        (record) =>
          record.event === "response-sent" &&
          record.device === "A" &&
          record.response.kind === "rejection" &&
          record.response.code === "nonce-regressed",
      );
      return committed >= 0 && rejected > committed;
    },
  );
  world.expect.that("the nonce-regressed rejection changed no server record", (truth, ledger) => {
    const rejections = ledger.log.rejections.filter((r) => r.code === "nonce-regressed");
    return rejections.length === 1 && checkInv8(truth, ledger).length === 0;
  });
  world.expect.that("A started no cold-start reconcile", (_truth, ledger) =>
    ledger.log.reconcileStarts.every((start) => start.device !== "A"),
  );
  world.expect.outcome("O1", "committed");
  world.expect.revisionsHolding(C2).toHaveLength(1);
  world.expect.journal().toHaveLength(2);
});

scenario("SP-035", "a delayed push arriving before its retry commits once", (world) => {
  world.deviceA.edit(F, C2);
  world.settleUntil(responseSent("A", "upload-chunk"));
  world.network.fault(
    { channel: "request", from: "A", kind: "push" },
    { kind: "delay", byMs: 5_000 },
  );
  world.deviceA.crashAt("D4-sent", { outbound: "deliver" });
  world.settleUntil(deviceCrashed("A"));
  world.deviceA.restart();
  // The retry is delayed longer, so the earlier request arrives first.
  world.network.fault(
    { channel: "request", from: "A", kind: "push" },
    { kind: "delay", byMs: 10_000 },
  );
  world.settle();

  world.expect.that("the earlier push committed O1, and only once", (_truth, ledger) => {
    const decided = ledger.log.decisions.filter(
      (d) => d.operationId === ledger.log.sent[0]?.operationId,
    );
    return decided.length === 1 && decided[0]?.outcome === "committed";
  });
  world.expect.wire(
    "the retry returned the original result: the revision the earlier push made",
    (wire) => {
      const [original, retry] = committedResultsSent(wire);
      return (
        original?.revision !== undefined &&
        retry?.revision?.revision === original.revision.revision &&
        committedResultsSent(wire).length === 2
      );
    },
  );
  world.expect.wire("A received that result once, as the answer to its retry", (wire) => {
    const received = wire.filter(
      (record) =>
        record.event === "response-arrived" &&
        resultsOf(record).some((result) => result.outcome === "committed"),
    );
    return received.length === 1;
  });
  world.expect.outcome("O1", "committed");
  world.expect.acknowledged("O1");
  world.expect.revisionsHolding(C2).toHaveLength(1);
  world.expect.journal().toHaveLength(2);
});

scenario("SP-036", "a response to an earlier request arriving later is ignored", (world) => {
  world.deviceA.edit(F, C2);
  world.settleUntil(journalHeadReached(101n));
  // O1's result arrives, and a copy arrives again while A's next request is outstanding.
  world.network.fault(
    { channel: "response", to: "A", kind: "push-result" },
    { kind: "duplicate", gapMs: 60 },
  );
  world.settleUntil(requestSent("A", "pull"));
  const before = world.truth().devices.find((device) => device.device === "A");
  const cursor = world.run.cursorOf("A");
  world.settleUntil(responseArrived("A", "push-result"));

  world.expect.wire("the copy arrived while A's later pull was outstanding", (wire) => {
    const last = wire.at(-1);
    const pull = wire.findLastIndex(
      (record) =>
        record.event === "request-sent" && record.device === "A" && record.request.kind === "pull",
    );
    const answered = wire
      .slice(pull)
      .some(
        (record) =>
          record.event === "response-arrived" &&
          record.device === "A" &&
          record.response.kind === "pull-page",
      );
    return (
      last?.event === "response-arrived" &&
      last.response.kind === "push-result" &&
      pull >= 0 &&
      !answered
    );
  });
  world.expect.that("A's queue and files did not change", (truth) => {
    const after = truth.devices.find((device) => device.device === "A");
    return (
      before !== undefined &&
      after !== undefined &&
      JSON.stringify(after.queue) === JSON.stringify(before.queue) &&
      JSON.stringify(after.files) === JSON.stringify(before.files)
    );
  });
  world.expect.cursor("A").toBe(cursor);
  world.settle();
  world.expect.revisionsHolding(C2).toHaveLength(1);
});

// SP-037 to SP-040: queue ordering and what may never be pushed.

scenario(
  "SP-037",
  "offline create, edit and rename are sent in order, each after its predecessor",
  (world) => {
    const G = "notes/g.md";
    const H = "notes/h.md";
    const G1 = "a new note";
    const G2 = "a new note, edited";
    // A is offline: nothing it sends reaches the server.
    world.server.crash();
    world.deviceA.create(G, G1);
    world.settle();
    world.deviceA.edit(G, G2);
    world.settle();
    world.deviceA.move(G, H);
    world.settle();
    world.expect.queue("A").toHaveLength(3);

    world.server.restart();
    world.deviceA.resumeSync();
    world.settle();
    world.expect.wire(
      "O2 went out only after O1's result named G's file, and O3 only after O2's",
      (wire) => {
        const ops = pushesBy(wire, "A").flatMap(({ push }) => operationsOf(push.request));
        const create = ops.find((op) => op.kind === "create");
        const edit = ops.find((op) => op.kind === "edit");
        const move = ops.find((op) => op.kind === "move");
        if (create === undefined || edit?.kind !== "edit" || move?.kind !== "move") return false;
        const created = wire
          .flatMap((record) => resultsOf(record))
          .find(
            (result) => result.operationId === create.operationId && result.outcome === "committed",
          );
        return (
          created?.file !== undefined &&
          edit.file === created.file &&
          move.file === created.file &&
          firstSent(wire, edit.operationId) > firstResult(wire, create.operationId, "committed") &&
          firstResult(wire, create.operationId, "committed") >= 0 &&
          firstSent(wire, move.operationId) > firstResult(wire, edit.operationId, "committed") &&
          firstResult(wire, edit.operationId, "committed") >= 0
        );
      },
    );
    world.expect.serverFile(H).toHold(G2);
    world.expect.serverFile(G).toBeAbsent();
    world.expect.that("G is one file on the server", (truth) => {
      const files = new Set(
        truth.server.revisions.filter((r) => r.path === G || r.path === H).map((r) => r.file),
      );
      return files.size === 1;
    });
    world.expect.queue("A").toHaveLength(0);
  },
);

scenario(
  "SP-038",
  "a file missing at a scan with no delete event is never sent as a delete",
  (world) => {
    world.deviceA.crash();
    world.deviceA.evict(F);
    world.deviceA.restart();
    world.deviceA.resumeSync();
    world.settle();
    world.expect.wire("A sent no operation", (wire) => pushesBy(wire, "A").length === 0);
    world.expect.that("A recorded a missing item for notes/a.md", (truth) =>
      truth.devices.some(
        (device) =>
          device.device === "A" &&
          device.items.some((item) => item.kind === "missing" && item.path === F),
      ),
    );
    world.expect.serverFile(F).toHold(C1);
    world.expect.plainFile(F).toHold(C1);
  },
);

scenario("SP-039", "excluding a file from selective sync sends no delete or move", (world) => {
  world.settle();
  world.deviceA.selectiveSync(["notes"]);
  world.deviceA.resumeSync();
  world.settle();
  world.expect.wire("A sent no delete or move", (wire) =>
    pushesBy(wire, "A").every(({ push }) =>
      operationsOf(push.request).every(
        (op) => op.kind !== "delete" && op.kind !== "move" && op.kind !== "folder-move",
      ),
    ),
  );
  world.expect.serverFile(F).toHold(C1);
  world.expect.journal().toHaveLength(1);
});

scenario("SP-040", "a too-large placeholder is never pushed as the file's content", (world) => {
  const large = "x".repeat(300);
  world.deviceA.crash();
  world.deviceA.fileLimit(100);
  world.deviceA.restart();
  world.deviceB.edit(F, large);
  world.settle();
  world.expect.that("A holds a too-large placeholder for F", (truth) =>
    truth.devices.some(
      (device) =>
        device.device === "A" &&
        device.items.some((item) => item.kind === "placeholder" && item.path === F),
    ),
  );
  world.deviceA.resumeSync();
  world.settle();
  // A restart runs the startup scan over A's vault; the placeholder's path must stay unrecorded.
  world.deviceA.crash();
  world.deviceA.restart();
  world.settle();
  world.expect.that("A still holds the placeholder for F after its restart", (truth) =>
    truth.devices.some(
      (device) =>
        device.device === "A" &&
        device.items.some((item) => item.kind === "placeholder" && item.path === F),
    ),
  );
  world.expect.queue("A").toHaveLength(0);
  world.expect.wire("A sent no operation for F", (wire) => pushesBy(wire, "A").length === 0);
  world.expect.serverFile(F).toHold(large);
  world.expect.revisionsHolding(large).toHaveLength(1);
});
