/**
 * User Story 6, second part: the `restore-suspected` hold, the owner's confirmations, a rebuilt
 * journal, recovery after a rollback, identifiers that a rollback cannot reuse, and a wrong volume
 * (T175: SP-163 to SP-172). To be folded into `us06-restored-server.test.ts`.
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the ghost ledger, the server store's
 * durable records and the messages that really crossed the wire, never what a machine says about
 * itself.
 *
 * How each state is made.
 * - A restore the server cannot notice at startup is `restoreOlderState(seq, false)` while the
 *   server is down: its whole state, plain files included, comes back from the copy taken at that
 *   head, and the restore evidence comes back with it. Only a device's history check can then notice
 *   (FR-079): A's edit C2 was committed at 101 and pulled by B, the server comes back at 100, and A's
 *   next pull names 101, a position from the lost history, so the server answers
 *   `cursor-outside-history` and enters the `restore-suspected` hold (FR-080).
 * - `rebuild-journal` is started and finished by the operator while the server is down
 *   (`beginRebuildJournal`, `finishRebuildJournal`), as the restore fault types do.
 * - A wrong volume is the storage check's own report at the next start (`storageProblem`).
 * - A position or base no device would send itself is made on the wire with a `rewrite` fault: a
 *   position the server never issued (SP-166), a base naming the lost R2 (SP-169), and a base the
 *   server has never heard of (SP-170).
 *
 * SP-168 is the plain case the spec describes: the restored server holds C2 in no revision at all.
 * When the rolled-back history still holds the same bytes in an older revision, the offer matches
 * history and C2 is only in history; that case waits for an owner decision and is not tested here.
 *
 * The run ends with heal and settle, which make every owner decision sync still needs
 * (confirm-restore, confirm-device-list, adopt-volume), so each run reaches quiescence and is judged
 * in full.
 */
import type {
  DeviceId,
  EpochId,
  OperationResult,
  ReconcileOffer,
  Rejection,
  Request,
  Response,
  RevisionId,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import type { ServerMeta } from "@obsidockd/server-core";
import {
  SERVER_NODE,
  type TrueRevision,
  type TrueState,
  type WireRecord,
} from "@obsidockd/sim-kernel";
import { BASELINE_CONTENT, BASELINE_EPOCH, BASELINE_PATH } from "#src/baseline.js";
import { scenario } from "#src/scenario.js";
import { type Content, contentHash, responseArrived, type World } from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const C3 = "content three";
const C4 = "content four";
const F: VaultPath = BASELINE_PATH;

/** The head the baseline starts at, and the copy every restore here puts back. */
const BASELINE_HEAD = 100n as Seq;

/** The smallest restart gap the server applies at each start (data-model N5, FR-115). */
const RESTART_GAP_MIN = 1n << 32n;

/** Long enough for a device to act on a response that has reached it. */
const REACT_MS = 1_000;

/** Long enough for a held device to retry, and be refused again, more than once. */
const HELD_MS = 30_000;

type Sent = Extract<WireRecord, { event: "request-sent" }>;
type Arrived = Extract<WireRecord, { event: "response-arrived" }>;

interface At<T> {
  readonly index: number;
  readonly record: T;
}

// Reading the wire.

function sentBy(wire: readonly WireRecord[], device: DeviceId, kind?: string): At<Sent>[] {
  return wire.flatMap((record, index) =>
    record.event === "request-sent" &&
    record.device === device &&
    (kind === undefined || record.request.kind === kind)
      ? [{ index, record }]
      : [],
  );
}

function arrivalsAt(wire: readonly WireRecord[], device: DeviceId, kind?: string): At<Arrived>[] {
  return wire.flatMap((record, index) =>
    record.event === "response-arrived" &&
    record.device === device &&
    (kind === undefined || record.response.kind === kind)
      ? [{ index, record }]
      : [],
  );
}

function rejectionsOf(wire: readonly WireRecord[], device: DeviceId, code: string): Rejection[] {
  return arrivalsAt(wire, device, "rejection")
    .map(({ record }) => record.response as Rejection)
    .filter((rejection) => rejection.code === code);
}

/** The sequenced request of the device that carried this counter. */
function requestWithCounter(
  wire: readonly WireRecord[],
  device: DeviceId,
  counter: bigint,
): Request | undefined {
  return sentBy(wire, device)
    .map(({ record }) => record.request)
    .find((request) => "nonce" in request && request.nonce.counter === counter);
}

/** The request each rejection of this code answered, paired with it. */
function rejectedRequests(
  wire: readonly WireRecord[],
  device: DeviceId,
  code: string,
): { readonly request: Request | undefined; readonly rejection: Rejection }[] {
  return rejectionsOf(wire, device, code).map((rejection) => ({
    rejection,
    request: requestWithCounter(wire, device, rejection.requestCounter as bigint),
  }));
}

/** Every reconcile offer the device put on the wire, each once. */
function offersSent(wire: readonly WireRecord[], device: DeviceId): ReconcileOffer[] {
  const seen = new Set<string>();
  const out: ReconcileOffer[] = [];
  for (const { record } of sentBy(wire, device, "offer")) {
    if (record.request.kind !== "offer") continue;
    for (const offer of record.request.offers) {
      if (seen.has(offer.operationId)) continue;
      seen.add(offer.operationId);
      out.push(offer);
    }
  }
  return out;
}

function pushResults(wire: readonly WireRecord[], device: DeviceId): OperationResult[] {
  return arrivalsAt(wire, device, "push-result").flatMap(({ record }) =>
    record.response.kind === "push-result" ? record.response.results : [],
  );
}

function epochOf(response: Response): EpochId {
  return response.epoch;
}

// Reading true state and the server's durable records.

function meta(world: World): ServerMeta {
  return world.run.serverStore.snapshotDurable().tables.meta;
}

function epochCause(world: World, epoch: EpochId): string | undefined {
  return world.run.serverStore.snapshotDurable().tables.epochs.get(epoch)?.cause;
}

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

/** The content is some live file's current content on the server: F itself, or a copy of it. */
function liveSomewhere(truth: TrueState, content: Content): boolean {
  const hash = contentHash(content);
  return liveFiles(truth).some((revision) => revision.contentHash === hash);
}

function deletesIn(truth: TrueState): number {
  return truth.server.journal.filter((entry) => entry.kind === "delete").length;
}

function deviceOf(truth: TrueState, device: DeviceId): TrueState["devices"][number] | undefined {
  return truth.devices.find((candidate) => candidate.device === device);
}

function queueHolds(truth: TrueState, device: DeviceId, content: Content): boolean {
  const hash = contentHash(content);
  return deviceOf(truth, device)?.queue.some((item) => item.contentHash === hash) ?? false;
}

// Making the states.

/**
 * A's edit C2 is committed at 101 and pulled by B. The server then goes down and comes back from its
 * copy at 100, with the evidence restored too, so startup sees nothing wrong.
 */
function restoreBeforeC2(world: World): void {
  world.deviceA.edit(F, C2);
  world.settle();
  world.server.crash();
  world.server.restoreOlderState(BASELINE_HEAD, false);
  world.server.restart();
}

/**
 * The restored server enters the hold: A's next pull names 101, a position of the lost history, and
 * is answered `cursor-outside-history` (FR-079, FR-080). Returns where the hold began on the wire.
 */
function enterRestoreHold(world: World): number {
  restoreBeforeC2(world);
  world.deviceA.resumeSync();
  world.settleUntil(responseArrived("A", "rejection"));
  return world.run.wire.length;
}

function holdReason(world: World): string | null {
  return meta(world).syncHold?.reason ?? null;
}

// T175: the hold, confirmations, rebuild, rollback recovery, identifiers and wrong volume.

scenario(
  "SP-163",
  "while restore-suspected holds, a push or a cold-start begin is refused and assigns nothing",
  (world) => {
    world.part("push", (part) => {
      const from = enterRestoreHold(part);
      const head = part.run.head();
      const entries = part.truth().server.journal.length;
      part.deviceB.edit(F, C3);
      part.advance(HELD_MS);

      part.expect.that(
        "the restore-suspected hold is in force",
        () => holdReason(part) === "restore-suspected",
      );
      part.expect.wire(
        "every push B sent is rejected with sync-unavailable naming restore-suspected",
        (wire) => {
          const refused = rejectedRequests(wire.slice(from), "B", "sync-unavailable");
          const pushes = sentBy(wire.slice(from), "B", "push");
          return (
            pushes.length > 0 &&
            refused.filter(({ request }) => request?.kind === "push").length === pushes.length &&
            refused.every(({ rejection }) => rejection.reason === "restore-suspected")
          );
        },
      );
      part.expect.wire(
        "no push of B's is answered with a result",
        (wire) => pushResults(wire.slice(from), "B").length === 0,
      );
      part.expect.head().toBe(head);
      part.expect.journal().toHaveLength(entries);
      part.expect.noOutcome(firstPushOf(part, "B", from));
      part.expect.queue("B").toHaveLength(1);
      part.expect.that("B's queued edit still holds C3", (truth) => queueHolds(truth, "B", C3));
      part.expect.deviceFile("B", F).toHold(C3);
    });

    world.part("cold-start", (part) => {
      // B edits C3 while the server is down. Its first request to the restored server names 101,
      // so B itself is answered `cursor-outside-history` and begins a cold-start reconcile.
      part.deviceA.edit(F, C2);
      part.settle();
      part.server.crash();
      part.deviceB.edit(F, C3);
      part.server.restoreOlderState(BASELINE_HEAD, false);
      part.server.restart();
      const from = part.run.wire.length;
      part.deviceB.resumeSync();
      part.settleUntil(responseArrived("B", "rejection"));
      const head = part.run.head();
      const entries = part.truth().server.journal.length;
      part.advance(HELD_MS);

      part.expect.wire("B's request naming 101 began the hold", (wire) =>
        rejectedRequests(wire.slice(from), "B", "cursor-outside-history").some(
          ({ request }) =>
            request !== undefined && "cursor" in request && request.cursor?.seq === 101n,
        ),
      );
      part.expect.wire(
        "every cold-start begin B sent is rejected with sync-unavailable naming restore-suspected",
        (wire) => {
          const begins = sentBy(wire.slice(from), "B", "cold-start-begin");
          const refused = rejectedRequests(wire.slice(from), "B", "sync-unavailable").filter(
            ({ request }) => request?.kind === "cold-start-begin",
          );
          return (
            begins.length > 0 &&
            refused.length === begins.length &&
            refused.every(({ rejection }) => rejection.reason === "restore-suspected") &&
            arrivalsAt(wire.slice(from), "B", "cold-start-begun").length === 0
          );
        },
      );
      part.expect.head().toBe(head);
      part.expect.journal().toHaveLength(entries);
      part.expect.queue("B").toHaveLength(1);
      part.expect.that("B's queued edit still holds C3", (truth) => queueHolds(truth, "B", C3));
      part.expect.deviceFile("B", F).toHold(C3);
    });
  },
);

/** The operation of the device's first push after this index, or a label no operation has. */
function firstPushOf(world: World, device: DeviceId, from: number): string {
  const push = sentBy(world.run.wire.slice(from), device, "push")[0]?.record.request;
  return push?.kind === "push" ? (push.operations[0]?.operationId ?? "none") : "none";
}

scenario("SP-164", "the restore-suspected hold survives a server restart", (world) => {
  enterRestoreHold(world);
  const epoch = meta(world).currentEpoch;
  world.server.crash();
  world.server.restart();
  const from = world.run.wire.length;
  world.deviceB.edit(F, C3);
  world.advance(HELD_MS);

  world.expect.that(
    "the restore-suspected hold is still on record after the restart",
    () => holdReason(world) === "restore-suspected",
  );
  world.expect.that("the restart assigned no new epoch", () => meta(world).currentEpoch === epoch);
  world.expect.wire("B's push after the restart is refused, naming restore-suspected", (wire) => {
    const refused = rejectedRequests(wire.slice(from), "B", "sync-unavailable");
    return (
      refused.some(({ request }) => request?.kind === "push") &&
      refused.every(({ rejection }) => rejection.reason === "restore-suspected") &&
      pushResults(wire.slice(from), "B").length === 0
    );
  });
  world.expect.head().toBe(BASELINE_HEAD);
});

scenario(
  "SP-165",
  "confirming the restore assigns E2, ends the hold and suspends earlier tokens until the device list is confirmed",
  (world) => {
    enterRestoreHold(world);
    world.owner.decide("confirm-restore");
    world.advance(REACT_MS);
    const confirmed = world.run.wire.length;
    const epoch = meta(world).currentEpoch;
    world.deviceA.resumeSync();
    world.deviceB.resumeSync();
    world.advance(HELD_MS);
    const suspended = meta(world).devicesSuspendedSince;

    world.expect.that("a new epoch E2 is current, caused by the confirmed restore", () => {
      return epoch !== BASELINE_EPOCH && epochCause(world, epoch) === "restore-confirmed";
    });
    world.expect.that("the hold has ended", () => holdReason(world) === null);
    world.expect.that("devices are suspended since E2", () => suspended === epoch);
    world.expect.wire(
      "every request A and B sent before the device list was confirmed is refused with device-suspended",
      (wire) =>
        (["A", "B"] as const).every((device) => {
          const sent = sentBy(wire.slice(confirmed), device).filter(
            ({ record }) => "nonce" in record.request,
          );
          const arrived = arrivalsAt(wire.slice(confirmed), device);
          return (
            sent.length > 0 &&
            arrived.length > 0 &&
            arrived.every(
              ({ record }) =>
                record.response.kind === "rejection" && record.response.code === "device-suspended",
            )
          );
        }),
    );

    const listed = world.run.wire.length;
    world.owner.decide("confirm-device-list");
    world.settle();

    world.expect.that("the device list is confirmed, so no device is suspended", () => {
      return meta(world).devicesSuspendedSince === null;
    });
    world.expect.wire(
      "once the device list is confirmed, A and B each begin a reconcile in E2",
      (wire) =>
        (["A", "B"] as const).every((device) =>
          arrivalsAt(wire.slice(listed), device, "cold-start-begun").some(
            ({ record }) => epochOf(record.response) === epoch,
          ),
        ),
    );
    world.expect.wire("no device is refused with device-suspended after the confirmation", (wire) =>
      (["A", "B"] as const).every(
        (device) => rejectionsOf(wire.slice(listed), device, "device-suspended").length === 0,
      ),
    );
  },
);

scenario(
  "SP-166",
  "a position the server never issued is identity-conflict for A alone, and B still commits",
  (world) => {
    // A position at 150, which the server never issued: no entry is at 150, and its tag is not one
    // the server's secret makes.
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "pull" },
      {
        kind: "rewrite",
        set: [
          { path: ["cursor", "seq"], value: "150" },
          { path: ["cursor", "tag"], value: "A".repeat(43) },
        ],
      },
    );
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    world.advance(REACT_MS);
    world.deviceB.edit(F, C3);
    world.settle();

    // The wire records the pull as A sent it; the rewrite changed it on the way to the server.
    world.expect.wire(
      "A's pull, carrying the forged position, is rejected with identity-conflict, reason unverified-value",
      (wire) => {
        const first = arrivalsAt(wire.slice(from), "A", "rejection")[0]?.record.response;
        return (
          first?.kind === "rejection" &&
          first.code === "identity-conflict" &&
          first.reason === "unverified-value" &&
          requestWithCounter(wire, "A", first.requestCounter as bigint)?.kind === "pull"
        );
      },
    );
    world.expect.that("no sync hold began", () => holdReason(world) === null);
    world.expect.that("the owner was not alerted to a suspected restore", () =>
      world.run.ownerAlerts().every((alert) => alert.kind !== "restore-suspected"),
    );
    // B's first push asks for the bytes (`content-missing`), which is not a decision; once they are
    // uploaded, the same edit is decided `committed`.
    world.expect.wire("B's next push is answered committed", (wire) => {
      const decided = pushResults(wire.slice(from), "B").filter(
        (result) => result.outcome !== "content-missing",
      );
      return decided.length === 1 && decided[0]?.outcome === "committed";
    });
    world.expect.outcome(firstPushOf(world, "B", from), "committed");
    world.expect.serverFile(F).toHold(C3);
  },
);

scenario(
  "SP-167",
  "after rebuild-journal, A's unacknowledged edit survives its reconcile in the new epoch, and nothing is deleted",
  (world) => {
    // A holds a cursor at 100 and base R1. Its edit C2 is made while the server is down, so it
    // stays unacknowledged in A's queue while the journal is rebuilt.
    world.server.crash();
    world.deviceA.edit(F, C2);
    world.server.beginRebuildJournal();
    world.server.restart();
    const running = world.run.wire.length;
    world.deviceA.resumeSync();
    world.advance(HELD_MS);
    const heldDuringRebuild = holdReason(world);
    world.server.crash();
    world.server.finishRebuildJournal();
    world.server.restart();
    const rebuilt = world.run.wire.length;
    const epoch = meta(world).currentEpoch;
    world.deviceA.resumeSync();
    world.advance(HELD_MS);
    const listed = world.run.wire.length;
    world.owner.decide("confirm-device-list");
    world.settle();

    world.expect.that("sync was held with rebuild-running while the rebuild ran", () => {
      return heldDuringRebuild === "rebuild-running";
    });
    world.expect.wire(
      "A's requests while the rebuild ran were refused with sync-unavailable",
      (wire) =>
        rejectionsOf(wire.slice(running, rebuilt), "A", "sync-unavailable").some(
          (rejection) => rejection.reason === "rebuild-running",
        ),
    );
    world.expect.that("the rebuild ended in a new epoch", () => {
      return epoch !== BASELINE_EPOCH && epochCause(world, epoch) === "rebuild-journal";
    });
    world.expect.wire(
      "before the device list was confirmed, A was refused with device-suspended",
      (wire) => rejectionsOf(wire.slice(rebuilt, listed), "A", "device-suspended").length > 0,
    );
    world.expect.wire(
      "once the owner confirmed the device list, A's request in E1 was rejected and A reconciled",
      (wire) => {
        const after = wire.slice(listed);
        const rejected = rejectionsOf(after, "A", "epoch-mismatch").length > 0;
        const begun = arrivalsAt(after, "A", "cold-start-begun").some(
          ({ record }) => epochOf(record.response) === epoch,
        );
        return rejected && begun;
      },
    );
    world.expect.wire("A's reconcile offered C2 as coming from its queued edit", (wire) =>
      offersSent(wire.slice(listed), "A").some(
        (offer) => offer.content.hash === contentHash(C2) && offer.fromQueuedOperation,
      ),
    );
    world.expect.that("C2 is a live file's current content on the server", (truth) =>
      liveSomewhere(truth, C2),
    );
    world.expect.that("no delete was created", (truth) => deletesIn(truth) === 0);
    world.expect.that(
      "A removed no file of its own",
      (truth) => (deviceOf(truth, "A")?.removals.length ?? -1) === 0,
    );
  },
);

scenario(
  "SP-168",
  "an acknowledged edit a rollback removed comes back through A's reconcile in the new epoch",
  (world) => {
    world.deviceA.edit(F, C2);
    world.settle();
    world.expect.acknowledged("O1");
    world.server.crash();
    world.server.restoreOlderState(BASELINE_HEAD, false);
    world.server.restart();

    world.expect.that("the restored server no longer holds C2", (truth) =>
      truth.server.revisions.every((revision) => revision.contentHash !== contentHash(C2)),
    );
    world.expect.deviceFile("A", F).toHold(C2);

    // A's next pull names 101, the server holds, and the owner confirms the restore and then the
    // device list, so A reconciles under the new epoch.
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    world.owner.decide("confirm-restore");
    world.advance(REACT_MS);
    world.owner.decide("confirm-device-list");
    world.settle();
    const epoch = meta(world).currentEpoch;

    world.expect.wire("A's pull naming 101 was rejected with cursor-outside-history", (wire) =>
      rejectedRequests(wire.slice(from), "A", "cursor-outside-history").some(
        ({ request }) => request?.kind === "pull",
      ),
    );
    world.expect.wire("A began a cold-start reconcile under the new epoch", (wire) =>
      arrivalsAt(wire.slice(from), "A", "cold-start-begun").some(
        ({ record }) => epoch !== BASELINE_EPOCH && epochOf(record.response) === epoch,
      ),
    );
    world.expect.that("A completed its reconcile and now holds the new epoch", () => {
      const state = world.run.syncStateOf("A");
      return state !== null && state.coldStart === null && state.epoch?.epoch === epoch;
    });
    world.expect.that(
      "C2 is reachable on the server as a current file or a conflict copy",
      (truth) => liveSomewhere(truth, C2),
    );
  },
);

scenario(
  "SP-169",
  "after an undetected rollback, a new revision has an ID other than R2's, and a base naming R2 is base-unknown",
  (world) => {
    // B is down while A's edit is committed as R2, so B's positions stay at 100, which the restored
    // server still holds. A is then down, so its positions from the lost history are never sent.
    world.deviceB.crash();
    world.deviceA.edit(F, C2);
    world.settle();
    const r2 = currentRevisionOf(world.truth(), F);
    world.deviceA.crash();
    world.server.crash();
    world.server.restoreOlderState(BASELINE_HEAD, false);
    world.server.restart();
    world.deviceB.restart();
    world.settle();
    const restoredEpoch = meta(world).currentEpoch;

    const from = world.run.wire.length;
    world.deviceB.edit(F, C3);
    world.settle();
    const fresh = currentRevisionOf(world.truth(), F);

    // B's next edit names R2 as its base, as a device holding R2 would.
    world.network.fault(
      { channel: "request", from: "B", to: "server", kind: "push" },
      {
        kind: "rewrite",
        set: [{ path: ["operations", 0, "base", "revision"], value: r2?.revisionId ?? null }],
      },
    );
    const named = world.run.wire.length;
    world.deviceB.edit(F, C4);
    world.settleUntil(responseArrived("B", "push-result"));

    world.expect.that(
      "the rollback left the epoch unchanged",
      () => restoredEpoch === BASELINE_EPOCH,
    );
    world.expect.that(
      "the new revision was committed in the unchanged epoch",
      () =>
        fresh !== undefined &&
        fresh.epoch === BASELINE_EPOCH &&
        fresh.contentHash === contentHash(C3) &&
        pushResults(world.run.wire.slice(from, named), "B").at(-1)?.outcome === "committed",
    );
    world.expect.that(
      "the new revision's identifier differs from R2",
      () => r2 !== undefined && fresh !== undefined && fresh.revisionId !== r2.revisionId,
    );
    // The wire records the push as B sent it; the rewrite named R2 on the way to the server. The
    // push passed every Table R check, so its positions were valid ones the server had issued.
    world.expect.wire("B's push naming R2 passed the checks on its positions", (wire) => {
      const after = wire.slice(named);
      const push = sentBy(after, "B", "push")[0]?.record.request;
      const answer = arrivalsAt(after, "B")[0]?.record.response;
      return (
        push?.kind === "push" &&
        push.cursor !== null &&
        answer?.kind === "push-result" &&
        answer.requestCounter === push.nonce.counter
      );
    });
    world.expect.wire(
      "the push naming R2 as its base receives base-unknown",
      (wire) => pushResults(wire.slice(named), "B")[0]?.outcome === "base-unknown",
    );
  },
);

function currentRevisionOf(truth: TrueState, path: string): TrueRevision | undefined {
  return liveFiles(truth).find((revision) => revision.path === path);
}

scenario(
  "SP-170",
  "base-unknown leaves A's content in place and starts a reconcile that offers it",
  (world) => {
    // A's edit names a base revision this history has never had.
    const unknown = "unknownrevisionAAAAAAA" as RevisionId;
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "push" },
      {
        kind: "rewrite",
        set: [{ path: ["operations", 0, "base", "revision"], value: unknown }],
      },
    );
    const from = world.run.wire.length;
    world.deviceA.edit(F, C2);
    world.settleUntil(responseArrived("A", "push-result"));
    const decided = world.run.wire.length;
    world.expect.outcome("O1", "base-unknown");
    world.expect.that(
      "A's edit is not cleared from its queue, since it was not acknowledged",
      (truth) => queueHolds(truth, "A", C2),
    );
    world.settle();

    world.expect.wire(
      "O1's result reached A as base-unknown",
      (wire) => pushResults(wire.slice(from, decided), "A")[0]?.outcome === "base-unknown",
    );
    world.expect.wire(
      "A's next request was a cold-start begin, and O1 was never pushed again",
      (wire) => {
        const after = sentBy(wire.slice(decided), "A");
        return (
          after[0]?.record.request.kind === "cold-start-begin" &&
          after.every(({ record }) => record.request.kind !== "push")
        );
      },
    );
    world.expect.wire("A's reconcile offered C2 as coming from its queued edit", (wire) =>
      offersSent(wire.slice(decided), "A").some(
        (offer) => offer.content.hash === contentHash(C2) && offer.fromQueuedOperation,
      ),
    );
    // Table K: the server's F holds C1, so the offer of C2 at F's path becomes a conflict copy.
    world.expect.that("A still holds C2 in its vault", (truth) =>
      (deviceOf(truth, "A")?.files ?? []).some((file) => file.contentHash === contentHash(C2)),
    );
    world.expect.that("C2 is a live file's current content on the server", (truth) =>
      liveSomewhere(truth, C2),
    );
    world.expect.that(
      "A removed no file of its own",
      (truth) => (deviceOf(truth, "A")?.removals.length ?? -1) === 0,
    );
  },
);

scenario(
  "SP-171",
  "three server crashes in one run never assign a sequence twice, and sequences strictly increase",
  (world) => {
    const contents = ["first", "second", "third", "fourth"];
    contents.forEach((content, index) => {
      const device = index % 2 === 0 ? world.deviceA : world.deviceB;
      device.edit(F, content);
      world.settle();
      if (index < 3) {
        world.server.crash();
        world.server.restart();
        world.settle();
      }
    });

    world.expect.nodeUp(SERVER_NODE);
    world.expect.that(
      "each of the three restarts moved the next sequence on by a restart gap before the next entry",
      (truth) =>
        truth.server.journal.filter(
          (entry, index, all) =>
            index > 0 && entry.seq - (all[index - 1]?.seq ?? entry.seq) >= RESTART_GAP_MIN,
        ).length === 3,
    );
    world.expect.that("every sequence within the epoch was assigned at most once", (truth) => {
      const seen = new Set<string>();
      return truth.server.journal.every((entry) => {
        const key = `${entry.epoch}/${entry.seq}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    });
    world.expect.that("sequences strictly increase through the journal", (truth) =>
      truth.server.journal.every(
        (entry, index, all) => index === 0 || (all[index - 1]?.seq ?? entry.seq) < entry.seq,
      ),
    );
    world.expect.wire("no two acknowledgements named the same sequence in one epoch", (wire) => {
      const seen = new Set<string>();
      for (const record of wire) {
        if (record.event !== "response-arrived" || record.response.kind !== "push-result") continue;
        for (const result of record.response.results) {
          if (result.outcome !== "committed" || result.position === undefined) continue;
          const key = `${record.response.epoch}/${result.position.seq}`;
          if (seen.has(key)) return false;
          seen.add(key);
        }
      }
      return seen.size === contents.length;
    });
    world.expect.journal().toHaveLength(contents.length + 1);
  },
);

scenario(
  "SP-172",
  "a wrong volume refuses every sync request with sync-unavailable, and nothing changes",
  (world) => {
    // A held device retries only the request it has outstanding, so each kind of sync request is
    // its own part: a pull, and a push of A's edit C2.
    for (const kind of ["pull", "push"] as const) {
      world.part(kind, (part) => {
        // The devices' first pulls are answered before the server goes down.
        part.settle();
        part.server.crash();
        part.server.storageProblem("wrong-volume");
        part.server.restart();
        const head = part.run.head();
        const entries = part.truth().server.journal.length;
        const from = part.run.wire.length;
        if (kind === "pull") part.deviceA.resumeSync();
        else part.deviceA.edit(F, C2);
        part.advance(HELD_MS);

        part.expect.wire(
          `every ${kind} A sent is rejected with sync-unavailable naming wrong-volume`,
          (wire) => {
            const sent = sentBy(wire.slice(from), "A").filter(
              ({ record }) => "nonce" in record.request,
            );
            const arrived = arrivalsAt(wire.slice(from), "A");
            return (
              sent.length > 0 &&
              sent.every(({ record }) => record.request.kind === kind) &&
              arrived.length === sent.length &&
              arrived.every(
                ({ record }) =>
                  record.response.kind === "rejection" &&
                  record.response.code === "sync-unavailable" &&
                  record.response.reason === "wrong-volume",
              )
            );
          },
        );
        part.expect.head().toBe(head);
        part.expect.journal().toHaveLength(entries);
        part.expect.that(
          "the epoch is unchanged",
          () => meta(part).currentEpoch === BASELINE_EPOCH,
        );
        part.expect.serverFile(F).toHold(C1);
        if (kind === "push") {
          part.expect.noOutcome("O1");
          part.expect.queue("A").toHaveLength(1);
          part.expect.that("A's queued edit still holds C2", (truth) => queueHolds(truth, "A", C2));
          part.expect.deviceFile("A", F).toHold(C2);
        } else {
          part.expect.queue("A").toHaveLength(0);
          part.expect.deviceFile("A", F).toHold(C1);
        }
        part.expect.that(
          "no delete was created, and A removed no file and queued no delete",
          (truth) =>
            deletesIn(truth) === 0 &&
            (deviceOf(truth, "A")?.removals.length ?? -1) === 0 &&
            deviceOf(truth, "A")?.queue.every((item) => item.kind !== "delete") === true,
        );
      });
    }
  },
);
