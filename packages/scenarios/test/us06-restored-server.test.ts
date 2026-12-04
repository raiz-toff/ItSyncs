/**
 * User Story 6: a restored server is noticed before it can do harm. The epoch on every message,
 * startup detection and suspension (T174: SP-152 to SP-159), and the history checks that catch a
 * restore no evidence revealed (first part of T175: SP-160 to SP-162).
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the server store's durable records,
 * the owner alerts and the messages that really crossed the wire, never what a machine says about
 * itself.
 *
 * How each state is made.
 * - A restore is `restoreServer`: the server goes down and the operator puts back its state, plain
 *   files included, at an older head. With the evidence kept, startup finds the journal behind what
 *   was served and assigns E2 (FR-082). With it lost, the epoch stays E1 and only a device's
 *   history check can notice (FR-079). The restore needs a state served after it, so B first
 *   creates G, committed at 101, and the server comes back at 100.
 * - A restart with the journal intact is a plain crash and restart (SP-156).
 * - A value a device would never send itself is made on the wire with a `rewrite` fault, which
 *   leaves the counter alone so the device still matches the answer: an earlier cursor (SP-152), an
 *   E1 base reference (SP-154), and E1 on a reconcile's manifest and offer (SP-155).
 *
 * The baseline's journal has one entry, at 100, and no copy of the store exists below it, so the
 * history scenarios use the nearest numbers the harness can build, with the same relations as the
 * spec's. SP-160: head 100 and A's cursor at 101, for head 80 and cursor 100: the cursor is ahead of
 * the head. SP-161: rolled back to 100, A's cursor at 101 from the lost history, and the next entry
 * past the restart gap, for 80, 100 and above 100. SP-162: A's cursor 100, A acknowledged at 102 and
 * the server rolled back to 101, for 100, 110 and 105: the cursor is in the history and the seen
 * position is beyond the head.
 *
 * A device whose token is suspended keeps trying and never settles, so those scenarios wait for the
 * rejection itself and then let time pass, rather than settle. The run's end heals: the owner
 * confirms the device list or the restore, so every scenario still ends converged and judged.
 */
import type {
  DeviceId,
  EpochId,
  Hint,
  Operation,
  Request,
  Response,
  Seq,
  SequencedRequest,
  SignedEpoch,
  VaultPath,
} from "@obsidockd/protocol";
import type { EpochRecord, ServerMeta } from "@obsidockd/server-core";
import { genesis, signPosition } from "@obsidockd/server-core/journal";
import { SCRIPTED_VAULT, type WireRecord } from "@obsidockd/sim-kernel";
import {
  BASELINE_CONTENT,
  BASELINE_EPOCH,
  BASELINE_PATH,
  BASELINE_REVISION,
} from "#src/baseline.js";
import { scenario } from "#src/scenario.js";
import { contentHash, requestSent, responseArrived, type World } from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const E1 = BASELINE_EPOCH;
const F: VaultPath = BASELINE_PATH;
const G = "notes/g.md" as VaultPath;
const G_CONTENT = "content of g";
const NEW = "notes/new.md" as VaultPath;
const NEW_CONTENT = "new content";

/** Long enough for a device to act on a response that has reached it. */
const REACT_MS = 1_000;

/** Longer than any retry or poll timer, so a device still syncing would have sent something. */
const STOPPED_MS = 600_000;

/** Long enough for everything else to happen before a held message arrives. */
const HELD_MS = 5_000;

type Sent = Extract<WireRecord, { event: "request-sent" }>;
type Arrived = Extract<WireRecord, { event: "response-arrived" }>;
type Served = Extract<WireRecord, { event: "response-sent" }>;

// Reading the wire.

function requestsOf(wire: readonly WireRecord[], device: DeviceId): Request[] {
  return wire
    .filter((record): record is Sent => record.event === "request-sent" && record.device === device)
    .map((record) => record.request);
}

function sequencedOf(wire: readonly WireRecord[], device: DeviceId): SequencedRequest[] {
  return requestsOf(wire, device).filter(
    (request): request is SequencedRequest => "nonce" in request,
  );
}

function servedRecords(wire: readonly WireRecord[]): Served[] {
  return wire.filter((record): record is Served => record.event === "response-sent");
}

function servedTo(wire: readonly WireRecord[], device: DeviceId): Response[] {
  return servedRecords(wire)
    .filter((record) => record.device === device)
    .map((record) => record.response);
}

function arrivedAt(wire: readonly WireRecord[], device: DeviceId): Response[] {
  return wire
    .filter(
      (record): record is Arrived =>
        record.event === "response-arrived" && record.device === device,
    )
    .map((record) => record.response);
}

/** The server's answer to the device's request with this counter, as the server sent it. */
function answerTo(
  wire: readonly WireRecord[],
  device: DeviceId,
  counter: bigint | undefined,
): Response | undefined {
  return servedTo(wire, device).find((response) => response.requestCounter === counter);
}

function rejectionCode(response: Response | undefined): string | null {
  return response?.kind === "rejection" ? response.code : null;
}

function firstOf<K extends SequencedRequest["kind"]>(
  wire: readonly WireRecord[],
  device: DeviceId,
  kind: K,
): Extract<SequencedRequest, { kind: K }> | undefined {
  return sequencedOf(wire, device).find(
    (request): request is Extract<SequencedRequest, { kind: K }> => request.kind === kind,
  );
}

function coldStartsBegun(wire: readonly WireRecord[], device: DeviceId): number {
  return sequencedOf(wire, device).filter((request) => request.kind === "cold-start-begin").length;
}

const TRANSFER_KINDS: readonly string[] = [
  "upload-status",
  "upload-chunk",
  "download",
  "download-not-held",
];
const SUCCESS_KINDS: readonly string[] = [
  "push-result",
  "offer-result",
  "report-result",
  "confirm-held-result",
  "pull-page",
  "manifest-page",
  "cold-start-begun",
];

// Reading the server's records.

function meta(world: World): ServerMeta {
  return world.run.serverStore.snapshotDurable().tables.meta;
}

function epochRecords(world: World): EpochRecord[] {
  return [...world.run.serverStore.snapshotDurable().tables.epochs.values()];
}

function entrySeqs(world: World): bigint[] {
  return [...world.run.serverStore.snapshotDurable().tables.entries.values()]
    .filter((entry) => entry.vaultId === SCRIPTED_VAULT)
    .map((entry) => entry.seq as bigint);
}

function holdReason(world: World): string | null {
  return meta(world).syncHold?.reason ?? null;
}

function hintsFrom(world: World, incarnation: number): Hint[] {
  return world.run.hints
    .filter((record) => record.serverIncarnation === incarnation)
    .map((record) => record.hint);
}

// Making the states.

/** B creates G, committed at 101, so a restore to 100 loses a state the server served. */
function serveG(world: World): void {
  world.deviceB.create(G, G_CONTENT);
  world.settle();
}

/** The server comes back from its state at 100, with the restore evidence kept or lost. */
function restoreTo100(world: World, evidence: "kept" | "lost"): void {
  world.restoreServer(100n as Seq, evidence);
  world.server.restart();
}

/** Runs until the device's request is rejected and the device has acted on it. */
function untilRejected(world: World, device: DeviceId): void {
  world.settleUntil(responseArrived(device, "rejection"));
  world.advance(REACT_MS);
}

/** The epoch A signed into its last request before now. */
function lastSignedEpoch(world: World, device: DeviceId): SignedEpoch | null {
  return sequencedOf(world.run.wire, device).at(-1)?.epoch ?? null;
}

/** A's position at sequence 0, as the server would issue it: authentic, and in the history. */
function genesisCursorOf(world: World, device: DeviceId) {
  return signPosition(
    world.run.cryptoPort,
    { vault: SCRIPTED_VAULT, device },
    E1,
    0n as Seq,
    genesis(SCRIPTED_VAULT),
  );
}

function pushOperations(request: SequencedRequest | undefined): readonly Operation[] {
  return request?.kind === "push" ? request.operations : [];
}

function everyCarries(
  responses: readonly Response[],
  hints: readonly Hint[],
  epoch: EpochId | undefined,
): boolean {
  return (
    epoch !== undefined &&
    responses.every((response) => response.epoch === epoch) &&
    hints.every((hint) => hint.epoch === epoch)
  );
}

function kindsCovered(responses: readonly Response[], hints: readonly Hint[]): boolean {
  return (
    responses.some((response) => SUCCESS_KINDS.includes(response.kind)) &&
    responses.some((response) => response.kind === "rejection") &&
    responses.some((response) => TRANSFER_KINDS.includes(response.kind)) &&
    hints.length > 0
  );
}

// T174: the epoch on every message, startup detection and suspension.

scenario(
  "SP-152",
  "every success, rejection, transfer response and hint carries the current server epoch",
  (world) => {
    world.part("under E1", (part) => {
      // A's edit brings a push result, its content's upload and a hint to B, who downloads it.
      part.deviceA.edit(F, C2);
      part.settle();
      // A's next pull carries a valid earlier cursor, which is rejected, and A reconciles.
      const earlier = genesisCursorOf(part, "A");
      part.network.fault(
        { channel: "request", from: "A", to: "server", kind: "pull" },
        {
          kind: "rewrite",
          set: [
            { path: ["cursor", "seq"], value: earlier.seq.toString() },
            { path: ["cursor", "check"], value: earlier.check },
            { path: ["cursor", "tag"], value: earlier.tag },
          ],
        },
      );
      part.deviceA.resumeSync();
      part.settle();
      const served = servedRecords(part.run.wire).map((record) => record.response);
      const hints = hintsFrom(part, 1);

      part.expect.that("the server's epoch is still E1", () => meta(part).currentEpoch === E1);
      part.expect.wire(
        "the server sent a success, a rejection, a transfer response and a hint",
        () => kindsCovered(served, hints),
      );
      part.expect.wire("every response and every hint the server sent carries E1", () =>
        everyCarries(served, hints, E1),
      );
      part.expect.serverFile(F).toHold(C2);
    });

    world.part("under E2", (part) => {
      serveG(part);
      restoreTo100(part, "kept");
      part.deviceA.resumeSync();
      untilRejected(part, "A");
      part.owner.decide("confirm-device-list");
      part.settle();
      // Under E2, A's new file brings its upload and a hint to B, who downloads it.
      part.deviceA.create(NEW, NEW_CONTENT);
      part.settle();
      const e2 = meta(part).currentEpoch;
      const served = servedRecords(part.run.wire)
        .filter((record) => record.serverIncarnation === 2)
        .map((record) => record.response);
      const hints = hintsFrom(part, 2);

      part.expect.that("the server's epoch is now E2, not E1", () => e2 !== E1);
      part.expect.wire(
        "the restored server sent a success, a rejection, a transfer response and a hint",
        () => kindsCovered(served, hints),
      );
      part.expect.wire("every response and every hint the restored server sent carries E2", () =>
        everyCarries(served, hints, e2),
      );
      part.expect.serverFile(G).toHold(G_CONTENT);
      part.expect.deviceFile("B", NEW).toHold(NEW_CONTENT);
    });
  },
);

scenario(
  "SP-153",
  "a push of three operations carrying E1 under E2 is epoch-mismatch, applies none, and A reconciles",
  (world) => {
    serveG(world);
    world.server.crash();
    // The user's three changes wait in A's queue while the server is down.
    world.deviceA.edit(F, C2);
    world.deviceA.create("notes/x.md", "content x");
    world.deviceA.create("notes/y.md", "content y");
    world.advance(REACT_MS);
    restoreTo100(world, "kept");
    untilRejected(world, "A");
    world.owner.decide("confirm-device-list");
    world.advance(REACT_MS);
    const journal = entrySeqs(world).length;
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    const push = firstOf(world.run.wire.slice(from), "A", "push");
    const operations = pushOperations(push);
    const e2 = meta(world).currentEpoch;

    world.expect.that("the server's epoch is E2", () => e2 !== E1);
    world.expect.wire(
      "A's push carries E1 and three operations",
      () => push?.epoch?.epoch === E1 && operations.length === 3,
    );
    world.expect.wire(
      "the push is rejected with epoch-mismatch",
      () =>
        rejectionCode(answerTo(world.run.wire.slice(from), "A", push?.nonce.counter)) ===
        "epoch-mismatch",
    );
    world.expect.that(
      "none of the three is applied: no outcome and no entry",
      (truth) =>
        entrySeqs(world).length === journal &&
        operations.every(
          (operation) =>
            !truth.server.operationRecords.some(
              (record) => record.operationId === operation.operationId,
            ),
        ),
    );
    world.settle();
    world.expect.wire(
      "A's next request starts a cold-start reconcile",
      () =>
        sequencedOf(world.run.wire.slice(from), "A")[1]?.kind === "cold-start-begin" &&
        coldStartsBegun(world.run.wire.slice(from), "A") === 1,
    );
    world.expect.that(
      "none of the three is ever applied as an operation",
      (truth) =>
        operations.length === 3 &&
        operations.every(
          (operation) =>
            !truth.server.operationRecords.some(
              (record) => record.operationId === operation.operationId,
            ),
        ),
    );
    world.expect.that("A keeps the content of all three changes in its vault", (truth) => {
      const files = truth.devices.find((device) => device.device === "A")?.files ?? [];
      return [C2, "content x", "content y"].every((content) =>
        files.some((file) => file.contentHash === contentHash(content)),
      );
    });
  },
);

scenario(
  "SP-154",
  "after a reconcile under E2, a push naming an E1 base reference is epoch-mismatch and never matches",
  (world) => {
    serveG(world);
    restoreTo100(world, "kept");
    world.deviceA.resumeSync();
    untilRejected(world, "A");
    world.owner.decide("confirm-device-list");
    world.deviceA.resumeSync();
    world.settle();
    const e2 = meta(world).currentEpoch;
    const reconciled = coldStartsBegun(world.run.wire, "A");
    const lastPull = sequencedOf(world.run.wire, "A").at(-1);
    const journal = entrySeqs(world).length;
    // A's edit names R1, F's current revision, as issued under E1, in a request carrying E2.
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "push" },
      { kind: "rewrite", set: [{ path: ["operations", 0, "base", "epoch"], value: E1 }] },
    );
    const from = world.run.wire.length;
    world.deviceA.edit(F, C2);
    world.settleUntil(responseArrived("A", "rejection"));
    const push = firstOf(world.run.wire.slice(from), "A", "push");
    const edit = pushOperations(push)[0];

    world.expect.wire(
      "A completed its reconcile under E2: one cold start, then a pull under E2 that was served",
      () =>
        e2 !== E1 &&
        reconciled === 1 &&
        lastPull?.kind === "pull" &&
        lastPull.epoch?.epoch === e2 &&
        answerTo(world.run.wire, "A", lastPull.nonce.counter)?.kind === "pull-page",
    );
    // The wire record is what A sent: R1 as issued under E2. The rewrite, which the run checks has
    // fired, changes only the reference's epoch to E1 on its way to the server.
    world.expect.wire(
      "A's push carries E2 and its edit names R1, F's current revision",
      () =>
        push?.epoch?.epoch === e2 &&
        edit?.kind === "edit" &&
        edit.base.revision === BASELINE_REVISION &&
        edit.base.epoch === e2,
    );
    world.expect.wire(
      "the push is rejected with epoch-mismatch",
      () =>
        rejectionCode(answerTo(world.run.wire.slice(from), "A", push?.nonce.counter)) ===
        "epoch-mismatch",
    );
    world.expect.that(
      "the reference matched no current base: no outcome, no entry, F still at R1",
      (truth) =>
        edit !== undefined &&
        !truth.server.operationRecords.some((record) => record.operationId === edit.operationId) &&
        entrySeqs(world).length === journal,
    );
    world.expect.serverFile(F).toHold(C1);
    world.settle();
    world.expect.that("A keeps C2 in its vault", (truth) =>
      (truth.devices.find((device) => device.device === "A")?.files ?? []).some(
        (file) => file.contentHash === contentHash(C2),
      ),
    );
  },
);

scenario(
  "SP-155",
  "cold-start begin, manifest and offer carrying E1 are served under E2 without an epoch match",
  (world) => {
    serveG(world);
    restoreTo100(world, "kept");
    world.deviceA.resumeSync();
    untilRejected(world, "A");
    const held = lastSignedEpoch(world, "A");
    world.owner.decide("confirm-device-list");
    // A has content to offer. A's own manifest read and offer carry the E2 its begin was answered
    // under, so each is rewritten on the wire to carry the E1 A held, signed as the server issued it.
    // The run checks that both rewrites fired.
    world.deviceA.create(NEW, NEW_CONTENT);
    for (const kind of ["manifest", "offer"]) {
      world.network.fault(
        { channel: "request", from: "A", to: "server", kind },
        {
          kind: "rewrite",
          set: [
            { path: ["epoch", "epoch"], value: held?.epoch ?? "" },
            { path: ["epoch", "tag"], value: held?.tag ?? "" },
          ],
        },
      );
    }
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settle();
    const wire = world.run.wire.slice(from);
    const e2 = meta(world).currentEpoch;
    const begin = firstOf(wire, "A", "cold-start-begin");
    const manifest = firstOf(wire, "A", "manifest");
    const offer = firstOf(wire, "A", "offer");

    world.expect.that(
      "the server's epoch is E2 and A held E1",
      () => e2 !== E1 && held?.epoch === E1,
    );
    world.expect.wire(
      "A's cold-start begin carries E1 and is answered cold-start-begun",
      () =>
        begin?.epoch?.epoch === E1 &&
        answerTo(wire, "A", begin.nonce.counter)?.kind === "cold-start-begun",
    );
    world.expect.wire(
      "A's manifest read, carrying E1, is answered with a manifest page",
      () =>
        manifest !== undefined &&
        answerTo(wire, "A", manifest.nonce.counter)?.kind === "manifest-page",
    );
    world.expect.wire(
      "A's offer, carrying E1, is answered with its results",
      () =>
        offer !== undefined && answerTo(wire, "A", offer.nonce.counter)?.kind === "offer-result",
    );
    world.expect.wire("none of A's reconcile requests is rejected", () =>
      [begin, manifest, offer].every(
        (request) => rejectionCode(answerTo(wire, "A", request?.nonce.counter)) === null,
      ),
    );
    world.expect.serverFile(NEW).toHold(NEW_CONTENT);
  },
);

scenario(
  "SP-156",
  "a restart with the journal intact keeps E1, and A's next sync succeeds with no reconcile",
  (world) => {
    world.server.crash();
    world.server.restart();
    world.settleUntil({ kind: "node-up", node: "server" });
    const from = world.run.wire.length;
    world.deviceA.edit(F, C2);
    world.settle();
    const wire = world.run.wire.slice(from);
    const push = firstOf(wire, "A", "push");

    world.expect.that(
      "the epoch stays E1, and no other epoch was ever issued",
      () =>
        meta(world).currentEpoch === E1 &&
        epochRecords(world).every((record) => record.epoch === E1),
    );
    world.expect.wire("A's push carries E1 and is answered with its result under E1", () => {
      const answer = answerTo(wire, "A", push?.nonce.counter);
      return push?.epoch?.epoch === E1 && answer?.kind === "push-result" && answer.epoch === E1;
    });
    world.expect.wire(
      "A sends no cold-start begin, and nothing A sends is rejected",
      () =>
        coldStartsBegun(wire, "A") === 0 &&
        servedTo(wire, "A").every((response) => response.kind !== "rejection"),
    );
    world.expect.outcome("O1", "committed");
    world.expect.serverFile(F).toHold(C2);
  },
);

scenario(
  "SP-157",
  "a journal behind the evidence at startup gets a new epoch E2 before any sync request is accepted",
  (world) => {
    serveG(world);
    const servedHead = world.run.head();
    world.restoreServer(100n as Seq, "kept");
    const restoredHead = world.run.head();
    // A's pull reaches the server while it is still starting.
    world.server.restart();
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    const e2 = meta(world).currentEpoch;
    const restarted = servedRecords(world.run.wire).filter(
      (record) => record.serverIncarnation === 2,
    );
    const first = restarted[0];
    const pull = sequencedOf(world.run.wire, "A").at(-1);

    world.expect.that(
      "the journal came back behind the state last served",
      () => servedHead === 101n && restoredHead === 100n,
    );
    world.expect.that("the server assigned a new epoch E2 for the detected restore", () => {
      const record = epochRecords(world).find((candidate) => candidate.epoch === e2);
      return e2 !== E1 && record?.cause === "restore-detected" && record.status === "current";
    });
    world.expect.wire(
      "A's pull, sent as the server started, is answered under E2 and not accepted",
      () =>
        pull?.kind === "pull" &&
        first?.device === "A" &&
        first.response.requestCounter === pull.nonce.counter &&
        first.response.epoch === e2 &&
        rejectionCode(first.response) === "device-suspended",
    );
    world.expect.wire("nothing the restarted server sent carries E1", () =>
      restarted.every((record) => record.response.epoch === e2),
    );
  },
);

const SUSPENDED_KINDS = ["push", "pull", "report"] as const;

scenario(
  "SP-158",
  "after a restore and before the device list is confirmed, any request is device-suspended",
  (world) => {
    for (const kind of SUSPENDED_KINDS) {
      world.part(kind, (part) => {
        serveG(part);
        restoreTo100(part, "kept");
        part.settleUntil({ kind: "node-up", node: "server" });
        part.advance(REACT_MS);
        const from = part.run.wire.length;
        if (kind === "push") {
          part.deviceA.edit(F, C2);
        } else {
          if (kind === "report") {
            part.network.fault(
              { channel: "request", from: "A", to: "server", kind: "pull" },
              { kind: "rewrite", set: [{ path: ["kind"], value: "report" }] },
            );
          }
          part.deviceA.resumeSync();
        }
        untilRejected(part, "A");
        const request = sequencedOf(part.run.wire.slice(from), "A")[0];
        part.advance(STOPPED_MS);
        const wire = part.run.wire.slice(from);

        part.expect.that(
          "the epoch changed to E2 and the device list is not confirmed",
          () => meta(part).currentEpoch !== E1 && meta(part).devicesSuspendedSince !== null,
        );
        part.expect.wire(
          `A's ${kind} is rejected with device-suspended`,
          () =>
            request !== undefined &&
            rejectionCode(answerTo(wire, "A", request.nonce.counter)) === "device-suspended",
        );
        part.expect.wire(
          "A does not start a cold-start reconcile",
          () => coldStartsBegun(wire, "A") === 0,
        );
        part.expect.deviceFile("A", G).toHold(G_CONTENT);
        if (kind === "push") {
          part.expect.that("A keeps its edit queued, holding C2", (truth) => {
            const queue = truth.devices.find((device) => device.device === "A")?.queue ?? [];
            return queue.length === 1 && queue[0]?.contentHash === contentHash(C2);
          });
          part.expect.deviceFile("A", F).toHold(C2);
        } else {
          part.expect.queue("A").toHaveLength(0);
          part.expect.deviceFile("A", F).toHold(C1);
        }
      });
    }
  },
);

scenario(
  "SP-159",
  "once the device list is confirmed after E2, a request carrying E1 is epoch-mismatch and A reconciles",
  (world) => {
    serveG(world);
    restoreTo100(world, "kept");
    world.deviceA.resumeSync();
    untilRejected(world, "A");
    world.owner.decide("confirm-device-list");
    world.advance(REACT_MS);
    const confirmed = meta(world).devicesSuspendedSince === null;
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    const request = sequencedOf(world.run.wire.slice(from), "A")[0];

    world.expect.that(
      "the owner confirmed the device list, and the epoch is E2",
      () => confirmed && meta(world).currentEpoch !== E1,
    );
    world.expect.wire(
      "A's request carries E1 and is rejected with epoch-mismatch",
      () =>
        request?.epoch?.epoch === E1 &&
        rejectionCode(answerTo(world.run.wire.slice(from), "A", request.nonce.counter)) ===
          "epoch-mismatch",
    );
    world.settle();
    world.expect.wire(
      "A's next request starts a cold-start reconcile",
      () => sequencedOf(world.run.wire.slice(from), "A")[1]?.kind === "cold-start-begin",
    );
    world.expect.deviceFile("A", F).toHold(C1);
    world.expect.deviceFile("A", G).toHold(G_CONTENT);
  },
);

// T175, first part: history checks and the restore-suspected hold.

scenario(
  "SP-160",
  "with the restore evidence gone, a cursor ahead of the head is cursor-outside-history and holds sync",
  (world) => {
    serveG(world);
    const cursor = world.run.cursorOf("A");
    restoreTo100(world, "lost");
    world.settleUntil({ kind: "node-up", node: "server" });
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    const pull = sequencedOf(world.run.wire.slice(from), "A")[0];

    world.expect.that(
      "the epoch is still E1, the head is 100 and A's cursor is 101",
      () => meta(world).currentEpoch === E1 && world.run.head() === 100n && cursor === 101n,
    );
    world.expect.wire(
      "A's pull, with its cursor at 101, is rejected with cursor-outside-history",
      () =>
        pull?.kind === "pull" &&
        pull.cursor?.seq === 101n &&
        rejectionCode(answerTo(world.run.wire.slice(from), "A", pull.nonce.counter)) ===
          "cursor-outside-history",
    );
    world.expect.ownerAlerted("restore-suspected");
    world.expect.that(
      "sync hold restore-suspected has begun",
      () => holdReason(world) === "restore-suspected",
    );
  },
);

scenario(
  "SP-161",
  "a cursor from the lost history is cursor-outside-history once new entries pass it, and A gets none",
  (world) => {
    serveG(world);
    const cursor = world.run.cursorOf("A");
    world.deviceA.crash();
    world.deviceB.crash();
    restoreTo100(world, "lost");
    world.settleUntil({ kind: "node-up", node: "server" });
    // A change made on the server is committed past the restart gap.
    world.serverOriginChange(
      {
        origin: "web",
        action: "create",
        vault: SCRIPTED_VAULT,
        path: "notes/h.md" as VaultPath,
        base: null,
      },
      { content: new TextEncoder().encode("content h") },
    );
    world.settle();
    const since = entrySeqs(world).filter((seq) => seq > 100n);
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settleUntil(responseArrived("A", "rejection"));
    const wire = world.run.wire.slice(from);
    const pull = sequencedOf(wire, "A")[0];

    world.expect.that(
      "the epoch is still E1, the journal was rolled back to 100, and every later entry is above 101",
      () =>
        meta(world).currentEpoch === E1 &&
        since.length === 1 &&
        since.every((seq) => seq > 101n) &&
        !entrySeqs(world).includes(101n),
    );
    world.expect.wire(
      "A's pull carries its cursor at 101 from the earlier history",
      () => cursor === 101n && pull?.kind === "pull" && pull.cursor?.seq === 101n,
    );
    world.expect.wire(
      "the pull is rejected with cursor-outside-history",
      () => rejectionCode(answerTo(wire, "A", pull?.nonce.counter)) === "cursor-outside-history",
    );
    world.expect.wire("A receives no entries", () =>
      arrivedAt(wire, "A").every((response) => response.kind !== "pull-page"),
    );
    world.expect.deviceFile("A", "notes/h.md").toBeAbsent();
    world.expect.ownerAlerted("restore-suspected");
  },
);

scenario(
  "SP-162",
  "a seen position beyond the head of a rolled-back server is cursor-outside-history",
  (world) => {
    // A's edit goes out with its content missing, A pulls once while it uploads the content, then
    // sends the edit again, which is held. Meanwhile B's G is committed at 101, which A, not
    // listening for hints, does not pull, so A's cursor stays at 100. A's held edit is then
    // acknowledged at 102, and the pull that follows the acknowledgement is held too.
    world.deviceA.hintChannel("down");
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "push", nth: 2 },
      { kind: "delay", byMs: HELD_MS },
    );
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "pull", nth: 2 },
      { kind: "delay", byMs: HELD_MS },
    );
    world.deviceA.edit(F, C2);
    world.settleUntil(responseArrived("A", "pull-page"));
    world.deviceB.create(G, G_CONTENT);
    world.settleUntil({ kind: "journal-head", seq: 101n });
    world.settleUntil(requestSent("A", "pull"));
    const acknowledged = world.run.head();
    const cursor = world.run.cursorOf("A");
    world.restoreServer(101n as Seq, "lost");
    world.server.restart();
    world.settleUntil(responseArrived("A", "rejection"));
    const pull = sequencedOf(world.run.wire, "A").at(-1);

    world.expect.that(
      "A's cursor is 100, A was acknowledged at 102, and the server came back at 101 under E1",
      () =>
        cursor === 100n &&
        acknowledged === 102n &&
        world.run.head() === 101n &&
        meta(world).currentEpoch === E1,
    );
    world.expect.wire(
      "A's pull carries its cursor at 100 and its seen position at 102",
      () => pull?.kind === "pull" && pull.cursor?.seq === 100n && pull.seen?.seq === 102n,
    );
    world.expect.wire(
      "the pull is rejected with cursor-outside-history",
      () =>
        rejectionCode(answerTo(world.run.wire, "A", pull?.nonce.counter)) ===
        "cursor-outside-history",
    );
  },
);
