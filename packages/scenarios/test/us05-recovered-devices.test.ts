/**
 * User Story 5: a new or recovered device can never win against the server. Detecting lost,
 * rolled-back and cloned state (T161: SP-116 to SP-125), reconciling by hash (T162: SP-126 to
 * SP-136), and queued work during recovery and interrupted recovery (T163: SP-137 to SP-151; SP-149
 * from T262).
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1, except SP-127, whose server vault starts empty, and SP-149, which
 * pairs A alone, because only A takes part. Assertions read
 * true state, the ghost ledger, the server store's durable records and the messages that really
 * crossed the wire, never what a machine says about itself.
 *
 * How each state is made.
 * - SP-149's 8,312 files are seeded synced on the server and A with `seedSyncedFiles`, each created
 *   at its own sequence by the server's journal code. Real creates of that many files would make the
 *   scenario about pushing, and cost far too long.
 * - A lost state is `wipeDevice`: the device's store is destroyed and its vault and token stay.
 *   Changes to the vault while it is down use `changeUnseen` or `evict`, so no vault event reports
 *   them and only the reconcile can find them.
 * - A newly paired device (SP-116) is a spare the baseline leaves unpaired, started for the first
 *   time. A clone (SP-122 to SP-124) is `cloneDevice` onto a spare: A's store, vault and token.
 * - A rolled-back state is a store backup put back with `restoreDeviceStore` (SP-117, SP-124).
 * - A request a device would never send itself is made on the wire with a `rewrite` fault, which
 *   leaves the counter alone so the device still matches the answer: the kind of a newly paired
 *   device's first request (SP-116), an earlier cursor (SP-118) and a forged lineage (SP-121).
 *
 * SP-117 drives A's counter to the spec's numbers with real pulls. SP-118's earlier cursor is the
 * genesis position at 0, not 90: the baseline journal has one entry, at 100, so 0 is the only
 * earlier position on record, and it is valid in the same way (authentic, in the history, and at or
 * above the floor). A device stopped by `not-authorized` or `identity-conflict` stays behind for
 * good, so those scenarios wait for the rejection itself rather than for the run to settle, and the
 * user then pairs the device again (`pairAgain`: a new identity and no store), which lets the run
 * reach quiescence and be judged in full.
 */
import {
  type DeviceId,
  type LineageId,
  lineageIdFromBytes,
  type ManifestPage,
  type OfferRequest,
  type OfferResponse,
  type OperationResult,
  type PullPage,
  type PullRequest,
  type PushRequest,
  type ReconcileOffer,
  type Rejection,
  type Request,
  type Response,
  type Seq,
  type SequencedRequest,
  type VaultPath,
} from "@obsidockd/protocol";
import type { DeviceRecord } from "@obsidockd/server-core";
import { genesis, signPosition } from "@obsidockd/server-core/journal";
import {
  type FieldRewrite,
  SCRIPTED_VAULT,
  type TrueRevision,
  type TrueState,
  type WireRecord,
} from "@obsidockd/sim-kernel";
import {
  BASELINE_CONTENT,
  BASELINE_EPOCH,
  BASELINE_FILE,
  BASELINE_PATH,
  BASELINE_REVISION,
} from "#src/baseline.js";
import { scenario } from "#src/scenario.js";
import { seedSyncedFiles } from "#src/vault-seed.js";
import {
  type Content,
  contentHash,
  deviceCrashed,
  requestSent,
  responseArrived,
  responseSent,
  type World,
} from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const C3 = "content three";
const F: VaultPath = BASELINE_PATH;
const NEW_PATH = "notes/new.md" as VaultPath;

/** Long enough for everything another device does meanwhile to reach the server first. */
const HELD_MS = 5_000;

/** Long enough for a device to act on a response that has reached it. */
const REACT_MS = 1_000;

/** Longer than any retry or poll timer, so a device still syncing would have sent something. */
const STOPPED_MS = 600_000;

type Sent = Extract<WireRecord, { event: "request-sent" }>;
type Arrived = Extract<WireRecord, { event: "response-arrived" }>;
type Served = Extract<WireRecord, { event: "response-sent" }>;

// Reading the wire.

function requestsOf(wire: readonly WireRecord[], device: DeviceId): Request[] {
  return wire
    .filter((record): record is Sent => record.event === "request-sent" && record.device === device)
    .map((record) => record.request);
}

function arrivedAt(wire: readonly WireRecord[], device: DeviceId): Response[] {
  return wire
    .filter(
      (record): record is Arrived =>
        record.event === "response-arrived" && record.device === device,
    )
    .map((record) => record.response);
}

function servedTo(wire: readonly WireRecord[], device: DeviceId): Response[] {
  return wire
    .filter(
      (record): record is Served => record.event === "response-sent" && record.device === device,
    )
    .map((record) => record.response);
}

/** Every reconcile offer the device put on the wire, in order, each once. */
function offersSent(wire: readonly WireRecord[], device: DeviceId): ReconcileOffer[] {
  const seen = new Set<string>();
  const out: ReconcileOffer[] = [];
  for (const request of requestsOf(wire, device)) {
    if (request.kind !== "offer") continue;
    for (const offer of request.offers) {
      if (seen.has(offer.operationId)) continue;
      seen.add(offer.operationId);
      out.push(offer);
    }
  }
  return out;
}

/** Every result of an offer that reached the device, in order, deferred ones included. */
function offerResults(wire: readonly WireRecord[], device: DeviceId): OperationResult[] {
  return arrivedAt(wire, device).flatMap((response) =>
    response.kind === "offer-result" ? response.results : [],
  );
}

/** The decided result of the offer of this content at this path, or undefined. */
function decidedOffer(
  wire: readonly WireRecord[],
  device: DeviceId,
  path: VaultPath,
  content: Content,
): OperationResult | undefined {
  const offer = offersSent(wire, device).find(
    (candidate) => candidate.path === path && candidate.content.hash === contentHash(content),
  );
  if (offer === undefined) return undefined;
  return offerResults(wire, device).find(
    (result) =>
      result.operationId === offer.operationId &&
      result.outcome !== "content-missing" &&
      result.outcome !== "retry-later",
  );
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

/** The latest revision of every file whose latest revision is live. */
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

function journalKinds(truth: TrueState, kind: string): number {
  return truth.server.journal.filter((entry) => entry.kind === kind).length;
}

/** The device loses its store and, while it is down, its vault changes as `meanwhile` makes it. */
function loseState(world: World, device: DeviceId, meanwhile: () => void = () => {}): number {
  world.wipeDevice(device);
  meanwhile();
  const from = world.run.wire.length;
  world.device(device).restart();
  world.settle();
  return from;
}

// Sequenced requests, counters and the server's record of a device.

function sequencedOf(wire: readonly WireRecord[], device: DeviceId): SequencedRequest[] {
  return requestsOf(wire, device).filter(
    (request): request is SequencedRequest => "nonce" in request,
  );
}

/** The counter of the last sequenced request the device sent, or 0 with none. */
function lastCounter(world: World, device: DeviceId): bigint {
  return sequencedOf(world.run.wire, device).at(-1)?.nonce.counter ?? 0n;
}

/** The device syncs again and again until its last request carried this counter. */
function driveCounterTo(world: World, device: DeviceId, target: bigint): void {
  while (lastCounter(world, device) < target) {
    world.device(device).resumeSync();
    world.settle();
  }
}

/** The server's answer to the device's request with this counter, as the server sent it. */
function answerTo(wire: readonly WireRecord[], device: DeviceId, counter: bigint | undefined) {
  return servedTo(wire, device).find((response) => response.requestCounter === counter);
}

function sameRequest(a: SequencedRequest, b: SequencedRequest): boolean {
  const text = (value: unknown) =>
    JSON.stringify(value, (_key, inner: unknown) =>
      typeof inner === "bigint" ? inner.toString() : inner,
    );
  return text(a) === text(b);
}

/**
 * Runs until the device's request is rejected and the device has acted on it. A device that stops
 * syncing is behind for good, so the run is not settled while it is.
 */
function untilStopped(world: World, device: DeviceId): void {
  world.settleUntil(responseArrived(device, "rejection"));
  world.advance(REACT_MS);
}

/** The user pairs the stopped device again, as a new device, and it syncs what its vault holds. */
function pairAgain(world: World, device: DeviceId): void {
  world.device(device).crash();
  world.pairAgain(device);
  world.device(device).restart();
  world.settle();
}

function rejectionCode(response: Response | undefined): string | null {
  return response?.kind === "rejection" ? response.code : null;
}

function deviceRecord(world: World, device: DeviceId): DeviceRecord | undefined {
  return world.run.serverStore
    .readDeviceStates(SCRIPTED_VAULT)
    .map((state) => state.device)
    .find((record) => record.deviceId === device);
}

/** Every lineage the server has on record for the device. */
function lineagesOn(world: World, device: DeviceId) {
  return [...world.run.serverStore.snapshotDurable().tables.lineages.values()].filter(
    (record) => record.deviceId === device,
  );
}

/** The lineage a cold-start begin names: its prior lineage, or its nonce lineage. */
function namedLineage(request: SequencedRequest | undefined): LineageId | null {
  if (request?.kind !== "cold-start-begin") return null;
  return (request.priorLineage ?? request.nonce.lineage)?.lineage ?? null;
}

function baselineLineage(world: World, device: DeviceId): LineageId | undefined {
  return world.baseline?.lineages.get(device);
}

/** A's position at sequence 0, as the server would issue it: authentic, and in the history. */
function genesisCursorOf(world: World, device: DeviceId) {
  return signPosition(
    world.run.cryptoPort,
    { vault: SCRIPTED_VAULT, device },
    BASELINE_EPOCH,
    0n as Seq,
    genesis(SCRIPTED_VAULT),
  );
}

/** The device's next pull carries its valid earlier cursor at 0 in place of its own. */
function regressNextCursor(world: World, device: DeviceId): void {
  const earlier = genesisCursorOf(world, device);
  world.network.fault(
    { channel: "request", from: device, to: "server", kind: "pull" },
    {
      kind: "rewrite",
      set: [
        { path: ["cursor", "seq"], value: earlier.seq.toString() },
        { path: ["cursor", "check"], value: earlier.check },
        { path: ["cursor", "tag"], value: earlier.tag },
      ],
    },
  );
}

/**
 * A, at counter 50, is cloned to A2 with identical state. A2's first request is held on the network,
 * so A's push of C2 with counter 51 is accepted first. A2's held request, with counter 51 too, then
 * reaches the server, and A2 reconciles.
 */
function cloneAfterCounter50(world: World): void {
  driveCounterTo(world, "A", 50n);
  world.network.fault(
    { channel: "request", from: "A2", to: "server" },
    { kind: "delay", byMs: HELD_MS },
  );
  world.cloneDevice("A", "A2");
  world.deviceA.edit(F, C2);
  world.settle();
}

/** The lineage the server issued to A2's cold-start begin. */
function issuedToA2(world: World): LineageId | undefined {
  const begun = servedTo(world.run.wire, "A2").find(
    (response) => response.kind === "cold-start-begun",
  );
  return begun?.kind === "cold-start-begun" ? begun.lineage.lineage : undefined;
}

// T161: detecting lost, rolled-back and cloned state.

const OTHER_KINDS = ["pull", "push", "report", "confirm-held"] as const;

scenario(
  "SP-116",
  "a newly paired device starts with cold-start begin, and any other request is epoch-mismatch",
  (world) => {
    for (const kind of OTHER_KINDS) {
      world.part(kind, (part) => {
        // N's first request reaches the server as a sequenced request of another kind.
        part.network.fault(
          {
            channel: "request",
            from: "N",
            to: "server",
            kind: "cold-start-begin",
          },
          { kind: "rewrite", set: [{ path: ["kind"], value: kind }] },
        );
        part.startDevice("N");
        part.settle();
        const sent = sequencedOf(part.run.wire, "N");
        const first = sent[0];
        const begun = arrivedAt(part.run.wire, "N").findIndex(
          (response) => response.kind === "cold-start-begun",
        );
        const answered = arrivedAt(part.run.wire, "N").slice(0, begun);

        part.expect.wire(
          "N's first request is a cold-start begin with no epoch, lineage or cursor",
          () =>
            first?.kind === "cold-start-begin" &&
            first.epoch === null &&
            first.nonce.lineage === null &&
            first.priorLineage === null &&
            first.cursor === null &&
            first.seen === null,
        );
        part.expect.wire(
          `the same request, arriving as a ${kind}, is rejected with epoch-mismatch`,
          () =>
            rejectionCode(answerTo(part.run.wire, "N", first?.nonce.counter)) === "epoch-mismatch",
        );
        part.expect.wire(
          "N sent nothing but cold-start begins until a begin was answered",
          () =>
            begun > 0 &&
            sent
              .slice(0, answered.length + 1)
              .every((request) => request.kind === "cold-start-begin"),
        );
        part.expect.journal().toHaveLength(1);
        part.expect.deviceFile("N", F).toHold(C1);
      });
    }
  },
  { world: { spares: ["N"] } },
);

scenario(
  "SP-117",
  "a counter below the last accepted is nonce-regressed, applies nothing, and A reconciles",
  (world) => {
    driveCounterTo(world, "A", 39n);
    world.saveDeviceStore("A", "backup at 39");
    driveCounterTo(world, "A", 50n);
    const before = deviceRecord(world, "A");
    const journal = world.truth().server.journal.length;
    world.deviceA.crash();
    world.restoreDeviceStore("A", "backup at 39");
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settleUntil(responseArrived("A", "rejection"));
    const request = sequencedOf(world.run.wire.slice(from), "A")[0];

    world.expect.that(
      "the server last accepted counter 50 in A's lineage",
      () => before?.lastCounter === 50n && before.currentLineage === baselineLineage(world, "A"),
    );
    world.expect.wire(
      "A's outstanding request carries counter 40 in that lineage",
      () =>
        request?.nonce.counter === 40n &&
        request.nonce.lineage?.lineage === baselineLineage(world, "A"),
    );
    world.expect.wire(
      "the request is rejected with nonce-regressed",
      () => rejectionCode(answerTo(world.run.wire.slice(from), "A", 40n)) === "nonce-regressed",
    );
    world.expect.that(
      "none of it is applied: no entry, no counter and no cursor recorded",
      (truth) => {
        const after = deviceRecord(world, "A");
        return (
          truth.server.journal.length === journal &&
          after?.lastCounter === 50n &&
          after.lastDeclaredCursor === before?.lastDeclaredCursor
        );
      },
    );
    world.settle();
    world.expect.wire(
      "A's next request starts a cold-start reconcile",
      () => sequencedOf(world.run.wire.slice(from), "A")[1]?.kind === "cold-start-begin",
    );
    world.expect.deviceFile("A", F).toHold(C1);
  },
);

scenario(
  "SP-118",
  "a higher counter with a valid earlier cursor is cursor-regressed, and A reconciles",
  (world) => {
    regressNextCursor(world, "A");
    const before = deviceRecord(world, "A");
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    const request = sequencedOf(world.run.wire.slice(from), "A")[0];

    world.expect.that("A last declared a cursor at 100", () => before?.lastDeclaredCursor === 100n);
    world.expect.wire(
      "A's request has a higher counter than the last accepted",
      () =>
        request !== undefined &&
        typeof before?.lastCounter === "bigint" &&
        request.nonce.counter > before.lastCounter,
    );
    world.expect.wire(
      "the request is rejected with cursor-regressed",
      () =>
        rejectionCode(answerTo(world.run.wire.slice(from), "A", request?.nonce.counter)) ===
        "cursor-regressed",
    );
    world.settle();
    world.expect.wire(
      "A's next request starts a cold-start reconcile",
      () => sequencedOf(world.run.wire.slice(from), "A")[1]?.kind === "cold-start-begin",
    );
    world.expect.deviceFile("A", F).toHold(C1);
  },
);

scenario(
  "SP-119",
  "a push with a token not authorised for the vault is not-authorized, and A keeps O1 queued",
  (world) => {
    world.server.revokeToken("A");
    const from = world.run.wire.length;
    world.deviceA.edit(F, C2);
    untilStopped(world, "A");
    const push = sequencedOf(world.run.wire.slice(from), "A").find(
      (request) => request.kind === "push",
    );
    const o1 = push?.kind === "push" ? push.operations[0]?.operationId : undefined;

    world.expect.wire(
      "A's push of O1 is rejected with not-authorized",
      () =>
        o1 !== undefined &&
        rejectionCode(answerTo(world.run.wire.slice(from), "A", push?.nonce.counter)) ===
          "not-authorized",
    );
    world.expect.noOutcome(o1 ?? "O1");
    world.expect.journal().toHaveLength(1);
    world.expect.serverFile(F).toHold(C1);
    world.expect.that("A keeps O1 queued, holding C2", (truth) => {
      const queue = deviceOf(truth, "A")?.queue ?? [];
      return (
        queue.length === 1 &&
        queue[0]?.operationId === o1 &&
        queue[0]?.contentHash === contentHash(C2)
      );
    });
    world.expect.deviceFile("A", F).toHold(C2);
    world.expect.userNotified("A", "stop-pair-again");
    // The owner authorises A again and the app starts again: O1 is still there to send.
    world.server.reinstateToken("A");
    world.deviceA.crash();
    world.deviceA.restart();
    world.settle();
    world.expect.outcome(o1 ?? "O1", "committed");
  },
);

scenario(
  "SP-120",
  "a lost state with the token kept starts a reconcile that sends no delete, move or base",
  (world) => {
    const token = world.run.tokenOf("A");
    world.wipeDevice("A");
    // F is missing locally too, which a device that trusted its lost state would push as a delete.
    world.deviceA.evict(F);
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settle();
    const sent = sequencedOf(world.run.wire.slice(from), "A");

    world.expect.that(
      "A's token remains",
      () => token !== null && world.run.tokenOf("A") === token,
    );
    world.expect.wire(
      "A starts with a cold-start begin",
      () => sent[0]?.kind === "cold-start-begin",
    );
    world.expect.wire("A sends no delete, no move and no base revision", () =>
      sent.every(
        (request) =>
          request.kind !== "push" ||
          request.operations.every(
            (operation) =>
              operation.kind !== "delete" &&
              operation.kind !== "move" &&
              operation.kind !== "folder-move" &&
              !("base" in operation),
          ),
      ),
    );
    world.expect.journal().toHaveLength(1);
    world.expect.serverFile(F).toHold(C1);
    world.expect.deviceFile("A", F).toHold(C1);
  },
);

scenario(
  "SP-121",
  "A's token presented with a lineage the server never issued is identity-conflict",
  (world) => {
    const forged = lineageIdFromBytes(new Uint8Array(16).fill(0x77));
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "push" },
      {
        kind: "rewrite",
        set: [{ path: ["nonce", "lineage", "lineage"], value: forged }],
      },
    );
    const before = deviceRecord(world, "A");
    const from = world.run.wire.length;
    world.deviceA.edit(F, C2);
    world.settleUntil(responseArrived("A", "rejection"));
    const push = sequencedOf(world.run.wire.slice(from), "A").find(
      (request) => request.kind === "push",
    );
    const o1 = push?.kind === "push" ? push.operations[0]?.operationId : undefined;

    world.expect.that("the server never issued the presented lineage for A", () =>
      lineagesOn(world, "A").every((record) => record.lineage !== forged),
    );
    world.expect.wire(
      "the request is rejected with identity-conflict",
      () =>
        rejectionCode(answerTo(world.run.wire.slice(from), "A", push?.nonce.counter)) ===
        "identity-conflict",
    );
    world.expect.noOutcome(o1 ?? "O1");
    world.expect.that("none of it is applied", (truth) => {
      const after = deviceRecord(world, "A");
      return (
        truth.server.journal.length === 1 &&
        after?.lastCounter === before?.lastCounter &&
        after?.currentLineage === before?.currentLineage &&
        after?.lastDeclaredCursor === before?.lastDeclaredCursor
      );
    });
    world.expect.serverFile(F).toHold(C1);
  },
);

scenario(
  "SP-122",
  "a clone sending counter 51 after A's is nonce-regressed and reconciles into lineage L2",
  (world) => {
    const from = world.run.wire.length;
    cloneAfterCounter50(world);
    const wire = world.run.wire.slice(from);
    const l1 = baselineLineage(world, "A");
    const a51 = sequencedOf(wire, "A").find((request) => request.nonce.counter === 51n);
    const sentByA2 = sequencedOf(wire, "A2");
    const a2First = sentByA2[0];
    const l2 = issuedToA2(world);

    world.expect.that(
      "A2 holds A's token",
      () => world.run.tokenOf("A2") === world.run.tokenOf("A"),
    );
    world.expect.wire(
      "A2 starts from A's state: lineage L1 at counter 50",
      () => a2First?.nonce.counter === 51n && a2First.nonce.lineage?.lineage === l1,
    );
    world.expect.wire(
      "A's counter 51 was accepted",
      () => a51 !== undefined && answerTo(wire, "A", 51n)?.kind === "push-result",
    );
    world.expect.wire(
      "A2's counter 51 is in a request that differs from A's",
      () => a2First !== undefined && a51 !== undefined && !sameRequest(a2First, a51),
    );
    world.expect.wire(
      "A2 is rejected with nonce-regressed",
      () => rejectionCode(answerTo(wire, "A2", 51n)) === "nonce-regressed",
    );
    world.expect.wire(
      "A2 then begins a cold-start reconcile naming L1",
      () => sentByA2[1]?.kind === "cold-start-begin" && namedLineage(sentByA2[1]) === l1,
    );
    world.expect.that(
      "the reconcile issued lineage L2, now A's current lineage",
      () => l2 !== undefined && l2 !== l1 && deviceRecord(world, "A")?.currentLineage === l2,
    );
  },
  { world: { spares: ["A2"] } },
);

scenario(
  "SP-123",
  "A in superseded lineage L1 is identity-conflict, stops, keeps its work and must pair again",
  (world) => {
    cloneAfterCounter50(world);
    const l1 = baselineLineage(world, "A");
    const l2 = issuedToA2(world);
    const from = world.run.wire.length;
    world.deviceA.edit(F, C3);
    untilStopped(world, "A");
    const push = sequencedOf(world.run.wire.slice(from), "A")[0];
    const answer = answerTo(world.run.wire.slice(from), "A", push?.nonce.counter);

    world.expect.that(
      "A2 holds lineage L2 after its reconcile",
      () => l2 !== undefined && l2 !== l1 && deviceRecord(world, "A")?.currentLineage === l2,
    );
    world.expect.wire(
      "A's request is in superseded lineage L1",
      () => push?.kind === "push" && push.nonce.lineage?.lineage === l1,
    );
    world.expect.wire(
      "it is rejected with identity-conflict",
      () =>
        answer?.kind === "rejection" &&
        answer.code === "identity-conflict" &&
        answer.reason === "superseded-lineage",
    );
    world.expect.ownerAlerted("superseded-lineage");
    world.expect.userNotified("A", "stop-pair-again");
    const sentSoFar = sequencedOf(world.run.wire, "A").length;
    world.deviceA.resumeSync();
    world.advance(STOPPED_MS);
    world.expect.wire(
      "A stops syncing",
      () => sequencedOf(world.run.wire, "A").length === sentSoFar,
    );
    world.expect.deviceFile("A", F).toHold(C3);
    world.expect.that("A keeps its queue: the edit holding C3", (truth) => {
      const queue = deviceOf(truth, "A")?.queue ?? [];
      return queue.length === 1 && queue[0]?.contentHash === contentHash(C3);
    });
    world.expect.serverFile(F).toHold(C2);
    // The user pairs A again, as a new device. Its reconcile offers the edit it kept.
    pairAgain(world, "A");
    world.expect.that("A's kept edit C3 reaches the server", (truth) =>
      liveFiles(truth).some((live) => live.contentHash === contentHash(C3)),
    );
  },
  { world: { spares: ["A2"] } },
);

scenario(
  "SP-124",
  "a cold-start begin naming superseded lineage L1 is identity-conflict, and L2 stays valid",
  (world) => {
    // A backup of A's store taken while A was inside a reconcile it had recorded, naming L1.
    world.saveDeviceStore("A", "synced");
    regressNextCursor(world, "A");
    world.deviceA.crashAt("C1-id-recorded", {
      at: { phase: "effect-emitted", kind: "send", occurrence: 2 },
    });
    world.deviceA.resumeSync();
    world.settleUntil(deviceCrashed("A"));
    world.saveDeviceStore("A", "reconcile recorded");
    world.restoreDeviceStore("A", "synced");
    world.deviceA.restart();
    world.settle();

    cloneAfterCounter50(world);
    const l1 = baselineLineage(world, "A");
    const l2 = issuedToA2(world);
    // A is rejected with identity-conflict.
    const rejectedFrom = world.run.wire.length;
    world.deviceA.resumeSync();
    untilStopped(world, "A");
    world.expect.wire("A was rejected with identity-conflict", () =>
      servedTo(world.run.wire.slice(rejectedFrom), "A").some(
        (response) => rejectionCode(response) === "identity-conflict",
      ),
    );
    // A comes back from the backup, and begins the reconcile it had recorded.
    world.deviceA.crash();
    world.restoreDeviceStore("A", "reconcile recorded");
    const from = world.run.wire.length;
    world.deviceA.restart();
    untilStopped(world, "A");
    const begin = sequencedOf(world.run.wire.slice(from), "A")[0];

    world.expect.wire(
      "A sends cold-start begin naming L1",
      () => begin?.kind === "cold-start-begin" && namedLineage(begin) === l1,
    );
    world.expect.wire(
      "the begin is rejected with identity-conflict",
      () =>
        rejectionCode(answerTo(world.run.wire.slice(from), "A", begin?.nonce.counter)) ===
        "identity-conflict",
    );
    world.expect.that(
      "A2's lineage L2 is still the current lineage",
      () => l2 !== undefined && l2 !== l1 && deviceRecord(world, "A")?.currentLineage === l2,
    );
    const a2From = world.run.wire.length;
    world.device("A2").edit(F, C3);
    // The server first asks for C3's content, then commits the edit.
    world.settleUntil(responseArrived("A2", "push-result", 2));
    world.expect.wire("A2 still syncs in L2: every push is accepted and its edit committed", () => {
      const wire = world.run.wire.slice(a2From);
      const pushes = sequencedOf(wire, "A2").filter((request) => request.kind === "push");
      const answers = pushes.map((push) => answerTo(wire, "A2", push.nonce.counter));
      return (
        pushes.length > 0 &&
        pushes.every((push) => push.nonce.lineage?.lineage === l2) &&
        answers.every((answer) => answer?.kind === "push-result") &&
        answers.at(-1)?.kind === "push-result" &&
        answers.at(-1)?.results.every((result) => result.outcome === "committed") === true
      );
    });
    world.expect.serverFile(F).toHold(C3);
    pairAgain(world, "A");
    world.expect.deviceFile("A", F).toHold(C3);
  },
  { world: { spares: ["A2"] } },
);

scenario(
  "SP-125",
  "a retried cold-start begin with the same ID gets the same lineage and no identity conflict",
  (world) => {
    world.network.fault(
      {
        channel: "response",
        from: "server",
        to: "A",
        kind: "cold-start-begun",
      },
      { kind: "drop" },
    );
    const l1 = baselineLineage(world, "A");
    const from = world.run.wire.length;
    world.wipeDevice("A");
    world.deviceA.restart();
    world.settle();
    const wire = world.run.wire.slice(from);
    const begins = sequencedOf(wire, "A").filter((request) => request.kind === "cold-start-begin");
    const issued = servedTo(wire, "A").flatMap((response) =>
      response.kind === "cold-start-begun" ? [response.lineage.lineage] : [],
    );
    const arrived = arrivedAt(wire, "A").filter((response) => response.kind === "cold-start-begun");

    world.expect.wire(
      "A sent begin with ID K1, and retried with K1 once the response was lost",
      () =>
        begins.length === 2 &&
        begins[0]?.kind === "cold-start-begin" &&
        begins[1]?.kind === "cold-start-begin" &&
        begins[0].coldStartId === begins[1].coldStartId &&
        arrived.length === 1,
    );
    world.expect.wire(
      "the server returned the same lineage L2 both times",
      () => issued.length === 2 && issued[0] === issued[1] && issued[0] !== l1,
    );
    world.expect.that(
      "L2 is A's current lineage, and no further lineage was issued",
      () =>
        deviceRecord(world, "A")?.currentLineage === issued[0] &&
        lineagesOn(world, "A").length === 2,
    );
    world.expect.wire(
      "no identity conflict was reported",
      () =>
        servedTo(wire, "A").every((response) => rejectionCode(response) !== "identity-conflict") &&
        world.run.ownerAlerts().every((alert) => alert.kind !== "superseded-lineage"),
    );
  },
);

// T162: reconcile by hash.

scenario(
  "SP-126",
  "an empty vault with a lost state downloads all 100 files and the journal gains no delete",
  (world) => {
    world.wipeDevice("A");
    for (let index = 1; index < 100; index += 1) {
      world.deviceB.create(`files/f${index}.md`, `file ${index}`);
    }
    world.settle();
    world.deviceA.evict(F);
    const before = world.truth().server.journal.length;
    world.deviceA.restart();
    world.settle();

    world.expect.that(
      "the server holds 100 live files",
      (truth) => liveFiles(truth).length === 100,
    );
    world.expect.that("A holds all 100 files, each with the server's content", (truth) => {
      const a = deviceOf(truth, "A");
      return (
        a !== undefined &&
        a.files.length === 100 &&
        liveFiles(truth).every((live) =>
          a.files.some((file) => file.path === live.path && file.contentHash === live.contentHash),
        )
      );
    });
    world.expect.that(
      "the journal has no delete entry",
      (truth) => journalKinds(truth, "delete") === 0,
    );
    world.expect.journal().toHaveLength(before);
  },
);

scenario(
  "SP-127",
  "an empty server vault takes all 100 of A's files as new files, and A's files are unchanged",
  (world) => {
    const files = Array.from({ length: 100 }, (_, index) => ({
      path: `files/f${index + 1}.md` as VaultPath,
      content: `file ${index + 1}`,
    }));
    // A starts with no sync state and these files in its vault, against a vault with no files.
    for (const file of files) world.deviceA.changeUnseen(file.path, file.content);
    world.expect.that(
      "the vault on the server is empty",
      (truth) => truth.server.revisions.length === 0,
    );
    world.settle();
    const offers = new Set(offersSent(world.run.wire, "A").map((offer) => offer.operationId));

    world.expect.wire(
      "A ran a cold-start reconcile",
      () => sequencedOf(world.run.wire, "A")[0]?.kind === "cold-start-begin",
    );
    world.expect.that(
      "the server holds all 100 files, each a new file made by A's offer",
      (truth) =>
        liveFiles(truth).length === 100 &&
        files.every((file) => {
          const live = liveAt(truth, file.path);
          return (
            live !== undefined &&
            live.contentHash === contentHash(file.content) &&
            historyOf(truth, live.file).length === 1 &&
            offers.has(live.operationId)
          );
        }),
    );
    world.expect.that("A's files are unchanged", (truth) => {
      const held = deviceOf(truth, "A")?.files ?? [];
      return (
        held.length === 100 &&
        files.every((file) =>
          held.some(
            (local) => local.path === file.path && local.contentHash === contentHash(file.content),
          ),
        )
      );
    });
    world.expect.that(
      "the journal has no delete entry",
      (truth) => journalKinds(truth, "delete") === 0,
    );
  },
  { world: { baseline: false } },
);

scenario(
  "SP-128",
  "a lost state binds a local file matching the manifest with no transfer",
  (world) => {
    const from = loseState(world, "A");
    const wire = world.run.wire.slice(from);

    world.expect.wire(
      "A began a cold-start reconcile",
      () => requestsOf(wire, "A")[0]?.kind === "cold-start-begin",
    );
    world.expect.that("A binds notes/a.md to F at R1's content C1", (truth) =>
      (deviceOf(truth, "A")?.bindings ?? []).some(
        (binding) =>
          binding.file === BASELINE_FILE &&
          binding.path === F &&
          binding.baseHash === contentHash(C1) &&
          binding.unheld === undefined,
      ),
    );
    world.expect.wire(
      "A offered nothing and downloaded nothing",
      () =>
        offersSent(wire, "A").length === 0 &&
        servedTo(wire, "A").every((response) => response.kind !== "download"),
    );
    world.expect.that("F has only R1, and the journal only F's create", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      return (
        truth.server.revisions.length === 1 &&
        history[0]?.revisionId === BASELINE_REVISION &&
        truth.server.journal.length === 1
      );
    });
    world.expect.deviceFile("A", F).toHold(C1);
  },
);

scenario(
  "SP-129",
  "a lost state's C2 at notes/a.md is a conflict copy, and A holds both",
  (world) => {
    const from = loseState(world, "A", () => world.deviceA.changeUnseen(F, C2));
    const wire = world.run.wire.slice(from);
    const result = decidedOffer(wire, "A", F, C2);
    const copyPath = result?.copy?.path;

    world.expect.wire(
      "A offered C2 at notes/a.md and it was answered conflict-copy",
      () => result?.outcome === "conflict-copy",
    );
    world.expect.that("F keeps C1 at notes/a.md at R1", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return latest?.revisionId === BASELINE_REVISION && latest.path === F;
    });
    world.expect.serverFile(F).toHold(C1);
    world.expect.that("C2 is a new file at the copy path", (truth) => {
      const copy = copyPath === undefined ? undefined : liveAt(truth, copyPath);
      return (
        copy !== undefined &&
        copy.file !== BASELINE_FILE &&
        copy.contentHash === contentHash(C2) &&
        historyOf(truth, copy.file).length === 1
      );
    });
    world.expect.deviceFile("A", F).toHold(C1);
    world.expect.deviceFile("A", copyPath ?? "missing copy path").toHold(C2);
  },
);

scenario(
  "SP-130",
  "a lost state's file at a path never recorded is committed as a new file",
  (world) => {
    const from = loseState(world, "A", () => world.deviceA.changeUnseen(NEW_PATH, C2));
    const wire = world.run.wire.slice(from);
    const result = decidedOffer(wire, "A", NEW_PATH, C2);

    world.expect.wire(
      "A's offer of notes/new.md is committed",
      () => result?.outcome === "committed",
    );
    world.expect.that("a new file holds C2 at notes/new.md", (truth) => {
      const made = liveAt(truth, NEW_PATH);
      return (
        made !== undefined &&
        made.file !== BASELINE_FILE &&
        made.contentHash === contentHash(C2) &&
        historyOf(truth, made.file).length === 1
      );
    });
    world.expect.serverFile(NEW_PATH).toHold(C2);
    world.expect.deviceFile("A", NEW_PATH).toHold(C2);
  },
);

scenario(
  "SP-131",
  "a lost state's C2 matching retained R2 is matched-history, and A takes C3",
  (world) => {
    world.deviceB.edit(F, C2);
    world.settle();
    world.deviceB.edit(F, C3);
    world.settle();
    const filesBefore = new Set(world.truth().server.revisions.map((revision) => revision.file));
    const from = loseState(world, "A", () => world.deviceA.changeUnseen(F, C2));
    const wire = world.run.wire.slice(from);
    const result = decidedOffer(wire, "A", F, C2);

    world.expect.that("F's current revision R3 holds C3, and retained R2 holds C2", (truth) => {
      const history = historyOf(truth, BASELINE_FILE);
      return (
        history.length === 3 &&
        history[1]?.contentHash === contentHash(C2) &&
        history[2]?.contentHash === contentHash(C3) &&
        truth.server.blobs.some((blob) => blob.contentHash === contentHash(C2) && blob.readable)
      );
    });
    world.expect.wire(
      "A's offer of C2 is matched-history",
      () => result?.outcome === "matched-history",
    );
    world.expect.that("no copy and no new file was created", (truth) =>
      truth.server.revisions.every(
        (revision) => revision.entryKind !== "conflict-copy" && filesBefore.has(revision.file),
      ),
    );
    world.expect.serverFile(F).toHold(C3);
    world.expect.deviceFile("A", F).toHold(C3);
  },
);

scenario(
  "SP-132",
  "C2 whose content retention removed is asked for, then kept as a conflict copy",
  (world) => {
    world.deviceB.edit(F, C2);
    world.settle();
    world.deviceB.edit(F, C3);
    world.settle();
    world.wipeDevice("A");
    world.deviceA.changeUnseen(F, C2);
    // Retention removes C2, R2's content, once the floor passes R2 at 101. The hash stays on R2.
    world.server.retainAsBase(C2, 101n);
    world.server.runRetention(102n);
    world.expect.that(
      "the server no longer holds C2's content, and R2 keeps its hash",
      (truth) =>
        truth.server.blobs.every((blob) => blob.contentHash !== contentHash(C2)) &&
        historyOf(truth, BASELINE_FILE)[1]?.contentHash === contentHash(C2),
    );
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settle();
    const wire = world.run.wire.slice(from);
    const offer = offersSent(wire, "A").find(
      (candidate) => candidate.path === F && candidate.content.hash === contentHash(C2),
    );
    const results = offerResults(wire, "A").filter(
      (result) => result.operationId === offer?.operationId,
    );
    const copyPath = results.at(-1)?.copy?.path;

    world.expect.wire(
      "the offer of C2 was never matched-history",
      () => results.length > 0 && results.every((result) => result.outcome !== "matched-history"),
    );
    world.expect.wire(
      "the server first asked for C2 with content-missing",
      () =>
        results[0]?.outcome === "content-missing" &&
        (results[0].missingContent ?? []).includes(contentHash(C2)),
    );
    world.expect.wire(
      "after the upload the offer is conflict-copy",
      () => results.length === 2 && results[1]?.outcome === "conflict-copy",
    );
    world.expect.that("C2 is preserved as a new file at the copy path", (truth) => {
      const copy = copyPath === undefined ? undefined : liveAt(truth, copyPath);
      return (
        copy !== undefined &&
        copy.file !== BASELINE_FILE &&
        copy.contentHash === contentHash(C2) &&
        truth.server.blobs.some((blob) => blob.contentHash === contentHash(C2) && blob.readable)
      );
    });
    world.expect.serverFile(F).toHold(C3);
  },
);

/** F is deleted on the server while A is down, and A then loses its state. */
function deletedWhileLost(world: World, local: Content): number {
  world.deviceA.crash();
  world.deviceB.remove(F);
  world.settle();
  world.wipeDevice("A");
  if (local !== C1) world.deviceA.changeUnseen(F, local);
  const from = world.run.wire.length;
  world.deviceA.restart();
  world.settle();
  return from;
}

scenario(
  "SP-133",
  "a lost state's C1 at deleted F's path is held-local, and A reports one held item",
  (world) => {
    const from = deletedWhileLost(world, C1);
    const wire = world.run.wire.slice(from);
    const result = decidedOffer(wire, "A", F, C1);

    world.expect.that(
      "F was deleted and C1 is still retained",
      (truth) =>
        latestOf(truth, BASELINE_FILE)?.state === "deleted" &&
        truth.server.blobs.some((blob) => blob.contentHash === contentHash(C1) && blob.readable),
    );
    world.expect.wire("A's offer of C1 is held-local", () => result?.outcome === "held-local");
    world.expect.that(
      "F stays deleted on the server",
      (truth) =>
        latestOf(truth, BASELINE_FILE)?.state === "deleted" && liveAt(truth, F) === undefined,
    );
    world.expect.deviceFile("A", F).toHold(C1);
    world.expect.that("A reports exactly one held item, C1 at notes/a.md", (truth) => {
      const held = (deviceOf(truth, "A")?.items ?? []).filter((item) => item.kind === "held");
      return held.length === 1 && held[0]?.path === F && held[0].contentHash === contentHash(C1);
    });
    world.expect.wire("A's last report to the server counts one held item", () => {
      const last = requestsOf(world.run.wire, "A").at(-1);
      return last !== undefined && "report" in last && last.report.heldCount === 1;
    });
  },
);

scenario("SP-134", "a lost state's C2 at deleted F's path is committed as a new file", (world) => {
  const from = deletedWhileLost(world, C2);
  const wire = world.run.wire.slice(from);
  const result = decidedOffer(wire, "A", F, C2);

  world.expect.wire("A's offer of C2 is committed", () => result?.outcome === "committed");
  world.expect.that("a new file other than F holds C2 at notes/a.md", (truth) => {
    const made = liveAt(truth, F);
    return (
      made !== undefined &&
      made.file !== BASELINE_FILE &&
      made.contentHash === contentHash(C2) &&
      latestOf(truth, BASELINE_FILE)?.state === "deleted"
    );
  });
  world.expect.serverFile(F).toHold(C2);
  world.expect.deviceFile("A", F).toHold(C2);
});

scenario(
  "SP-135",
  "changing a held item queues a create of its path and clears the held item",
  (world) => {
    deletedWhileLost(world, C1);
    world.expect.that("A holds notes/a.md as a held item", (truth) =>
      (deviceOf(truth, "A")?.items ?? []).some((item) => item.kind === "held" && item.path === F),
    );
    world.deviceA.crashAt("D3-counter");
    world.deviceA.edit(F, C2);
    world.settleUntil(deviceCrashed("A"));

    world.expect.crashReached("D3-counter");
    world.expect.that("A queued one create of notes/a.md holding C2", (truth) => {
      const queue = deviceOf(truth, "A")?.queue ?? [];
      return (
        queue.length === 1 &&
        queue[0]?.kind === "create" &&
        queue[0].path === F &&
        queue[0].contentHash === contentHash(C2)
      );
    });
    world.expect.that("the held item is cleared", (truth) =>
      (deviceOf(truth, "A")?.items ?? []).every((item) => item.kind !== "held"),
    );
    world.deviceA.restart();
    world.settle();
    world.expect.serverFile(F).toHold(C2);
  },
);

scenario(
  "SP-136",
  "two local files sharing one new canonical key: the first is committed, the second copied",
  (world) => {
    const upper = "Note.md" as VaultPath;
    const lower = "note.md" as VaultPath;
    const from = loseState(world, "A", () => {
      world.deviceA.changeUnseen(upper, C2);
      world.deviceA.changeUnseen(lower, C3);
    });
    const wire = world.run.wire.slice(from);
    const offers = offersSent(wire, "A").filter(
      (offer) => offer.path === upper || offer.path === lower,
    );
    const outcome = (offer: ReconcileOffer | undefined) =>
      offer === undefined
        ? undefined
        : decidedOffer(wire, "A", offer.path, offer.path === upper ? C2 : C3);
    const first = outcome(offers[0]);
    const second = outcome(offers[1]);

    world.expect.wire("A offered both files", () => offers.length === 2);
    world.expect.wire("the first offer is committed", () => first?.outcome === "committed");
    world.expect.wire(
      "the second offer is conflict-copy",
      () => second?.outcome === "conflict-copy",
    );
    world.expect.that(
      "both C2 and C3 are live on the server",
      (truth) =>
        liveFiles(truth).some((live) => live.contentHash === contentHash(C2)) &&
        liveFiles(truth).some((live) => live.contentHash === contentHash(C3)),
    );
    world.expect.that("A still holds both contents", (truth) => {
      const files = deviceOf(truth, "A")?.files ?? [];
      return (
        files.some((file) => file.contentHash === contentHash(C2)) &&
        files.some((file) => file.contentHash === contentHash(C3))
      );
    });
  },
);

/**
 * Queued work during recovery and interrupted recovery (T163).
 *
 * How a reconcile request names what it must not. No real device sends one, so A's first offer is
 * rewritten on the network, as a forged peer would send it (SP-141).
 *
 * How a device is rejected with `epoch-mismatch`. The server goes down, its secret is lost and
 * replaced, and it starts again: startup commits a new epoch with cause `secret-lost` (FR-116), and
 * every device still holds E1. Its next sequenced request is rejected with `epoch-mismatch`
 * (FR-076), and the device begins a cold-start reconcile. Work the user does while the server is
 * down stays queued on the device.
 *
 * How a queued delete or move is never sent. The device may have one sequenced request outstanding
 * (FR-014). After the new epoch, A's pull is put on the wire first, the user then deletes or moves
 * F, so the operation waits in A's queue, and the pull's rejection starts the reconcile before the
 * operation could be sent.
 *
 * How a device loses its state. `wipeDevice` crashes the device and destroys its store, leaving its
 * vault (`device-state-loss`). Its next start is a cold-start reconcile (FR-063).
 */

const B_PATH = "notes/b.md" as VaultPath;

/** Long enough for A to go on with everything else while an outcome is held on the network. */
const OUTCOME_HELD_MS = 3_000;

// Reading the wire.

type Answered = Extract<WireRecord, { event: "response-sent" }>;

interface At<T> {
  readonly index: number;
  readonly record: T;
}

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

function answeredTo(wire: readonly WireRecord[], device: DeviceId, kind?: string): At<Answered>[] {
  return wire.flatMap((record, index) =>
    record.event === "response-sent" &&
    record.device === device &&
    (kind === undefined || record.response.kind === kind)
      ? [{ index, record }]
      : [],
  );
}

/** The first rejection with this code that reached the device. */
function firstRejection(
  wire: readonly WireRecord[],
  device: DeviceId,
  code: string,
): At<Arrived> | undefined {
  return arrivalsAt(wire, device, "rejection").find(
    ({ record }) => (record.response as Rejection).code === code,
  );
}

/** The last request the device put on the wire before this index. */
function requestBefore(
  wire: readonly WireRecord[],
  device: DeviceId,
  index: number,
): Request | undefined {
  return sentBy(wire, device)
    .filter((sent) => sent.index < index)
    .at(-1)?.record.request;
}

function operationIdsOf(request: Request): string[] {
  if (request.kind === "push") return (request as PushRequest).operations.map((o) => o.operationId);
  if (request.kind === "offer") return (request as OfferRequest).offers.map((o) => o.operationId);
  return [];
}

function pushOperations(request: Request | undefined): PushRequest["operations"] {
  return request?.kind === "push" ? (request as PushRequest).operations : [];
}

/** Every offer the device put on the wire, with where it was sent. */
function offersSentAt(wire: readonly WireRecord[], device: DeviceId) {
  return sentBy(wire, device, "offer").flatMap(({ index, record }) =>
    (record.request as OfferRequest).offers.map((offer) => ({ index, offer })),
  );
}

function resultsOf(response: Response): readonly OperationResult[] {
  return response.kind === "offer-result" ? (response as OfferResponse).results : [];
}

/** The decided results of the device's offers, in the order they reached it. */
function decidedOffers(wire: readonly WireRecord[], device: DeviceId) {
  return arrivalsAt(wire, device, "offer-result").flatMap(({ index, record }) =>
    resultsOf(record.response)
      .filter((result) => result.outcome !== "content-missing" && result.outcome !== "retry-later")
      .map((result) => ({ index, result })),
  );
}

/** The decided result of the offer of this content at this path, as it reached the device. */
function offerOutcome(
  wire: readonly WireRecord[],
  device: DeviceId,
  path: VaultPath,
  content: Content,
): OperationResult | undefined {
  const ids = new Set(
    offersSentAt(wire, device)
      .filter(({ offer }) => offer.path === path && offer.content.hash === contentHash(content))
      .map(({ offer }) => offer.operationId as string),
  );
  return decidedOffers(wire, device).find(({ result }) => ids.has(result.operationId))?.result;
}

/** Every operation ID the device put on the wire after this index, in any request. */
function operationIdsSentAfter(wire: readonly WireRecord[], device: DeviceId, index: number) {
  return sentBy(wire, device)
    .filter((sent) => sent.index > index)
    .flatMap(({ record }) => operationIdsOf(record.request));
}

// Reading true state.

/** The live files on the server that hold this content. */
function liveHolding(truth: TrueState, content: Content): TrueRevision[] {
  const hash = contentHash(content);
  return liveFiles(truth).filter((revision) => revision.contentHash === hash);
}

function deviceIn(truth: TrueState, device: DeviceId): TrueState["devices"][number] {
  const found = truth.devices.find((candidate) => candidate.device === device);
  if (found === undefined) throw new RangeError(`no device ${device}`);
  return found;
}

function deviceHolds(truth: TrueState, device: DeviceId, path: string, content: Content): boolean {
  const hash = contentHash(content);
  return deviceIn(truth, device).files.some(
    (file) => file.path === path && file.contentHash === hash,
  );
}

/** No revision on the server records a delete. */
function noServerDelete(truth: TrueState): boolean {
  return truth.server.revisions.every((revision) => revision.state === "live");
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

// Making a new epoch.

/**
 * The server goes down, the user works meanwhile, then the server comes back with a new epoch
 * because its secret was replaced. Nothing a device does reaches the server while it is down.
 */
function newEpochAfter(world: World, meanwhile: () => void = () => {}): void {
  world.server.crash();
  meanwhile();
  world.settle();
  world.server.replaceSecret();
  world.server.restart();
}

/**
 * After a new epoch, A's pull is on the wire, so whatever the user does next waits in A's queue
 * until the pull's answer arrives (FR-014).
 */
function pullOutstanding(world: World): void {
  newEpochAfter(world);
  world.settleUntil({ kind: "node-up", node: "server" });
  world.deviceA.resumeSync();
  world.settleUntil(requestSent("A", "pull"));
}

// SP-137 to SP-143: queued work during recovery.

scenario(
  "SP-137",
  "a queued edit rejected with epoch-mismatch is never retried and its content is kept as a copy",
  (world) => {
    newEpochAfter(world, () => world.deviceA.edit(F, C2));
    world.settle();

    const wire = world.run.wire;
    const rejection = firstRejection(wire, "A", "epoch-mismatch");
    const rejected = pushOperations(
      rejection === undefined ? undefined : requestBefore(wire, "A", rejection.index),
    );
    const o1 = rejected.find(
      (operation) => operation.kind === "edit" && operation.content.hash === contentHash(C2),
    );
    world.expect.wire(
      "A's push of O1, the edit holding C2, to be rejected with epoch-mismatch",
      () => rejection !== undefined && o1 !== undefined,
    );
    world.expect.wire(
      "A never to send O1 again once the rejection arrived",
      () =>
        rejection !== undefined &&
        o1 !== undefined &&
        !operationIdsSentAfter(wire, "A", rejection.index).includes(o1.operationId),
    );
    if (o1 !== undefined) world.expect.noOutcome(o1.operationId);
    world.expect.wire("A to offer C2 at notes/a.md, marked as from a queued operation", () =>
      offersSentAt(wire, "A").some(
        ({ index, offer }) =>
          rejection !== undefined &&
          index > rejection.index &&
          offer.path === F &&
          offer.content.hash === contentHash(C2) &&
          offer.fromQueuedOperation,
      ),
    );
    world.expect.wire(
      "the offer of C2 to be decided conflict-copy, keeping both",
      () => offerOutcome(wire, "A", F, C2)?.outcome === "conflict-copy",
    );
    world.expect.serverFile(F).toHold(C1);
    world.expect.that("F keeps its ID at notes/a.md", (truth) =>
      liveFiles(truth).some((revision) => revision.file === BASELINE_FILE && revision.path === F),
    );
    world.expect.that(
      "C2 to be a live file of its own beside F",
      (truth) =>
        liveHolding(truth, C2).length === 1 &&
        liveHolding(truth, C2).every((revision) => revision.file !== BASELINE_FILE),
    );
    world.expect.that("A to hold both C1 at notes/a.md and C2 at the copy path", (truth) => {
      const copy = liveHolding(truth, C2)[0];
      return (
        copy !== undefined &&
        deviceHolds(truth, "A", F, C1) &&
        deviceHolds(truth, "A", copy.path, C2)
      );
    });
    expectConverged(world);
  },
);

scenario(
  "SP-138",
  "frozen content of an in-flight operation and the newer local content are both offered and kept",
  (world) => {
    newEpochAfter(world, () => {
      world.deviceA.edit(F, C2);
      world.settleUntil(requestSent("A", "push"));
      // Another program writes the file while the push is in flight, with no vault event.
      world.deviceA.changeUnseen(F, C3);
    });
    world.settle();

    const wire = world.run.wire;
    const rejection = firstRejection(wire, "A", "epoch-mismatch");
    world.expect.wire("O1, the edit holding C2, to be in flight when A was rejected", () =>
      sentBy(wire, "A", "push").some(
        ({ index, record }) =>
          rejection !== undefined &&
          index < rejection.index &&
          pushOperations(record.request).some(
            (o) => "content" in o && o.content.hash === contentHash(C2),
          ),
      ),
    );
    for (const content of [C2, C3]) {
      world.expect.wire(`A to offer ${content} at notes/a.md in its reconcile`, () =>
        offersSentAt(wire, "A").some(
          ({ index, offer }) =>
            rejection !== undefined &&
            index > rejection.index &&
            offer.path === F &&
            offer.content.hash === contentHash(content),
        ),
      );
      world.expect.that(
        `${content} to be reachable on the server as a live file`,
        (truth) => liveHolding(truth, content).length === 1,
      );
    }
    world.expect.serverFile(F).toHold(C1);
    expectConverged(world);
  },
);

scenario(
  "SP-139",
  "a queued delete is discarded unsent, F stays live, and A downloads F again",
  (world) => {
    pullOutstanding(world);
    world.deviceA.remove(F);
    world.settle();

    const wire = world.run.wire;
    const rejection = firstRejection(wire, "A", "epoch-mismatch");
    world.expect.wire(
      "A's pull, sent while the delete was queued, to be rejected with epoch-mismatch",
      () => rejection !== undefined && requestBefore(wire, "A", rejection.index)?.kind === "pull",
    );
    world.expect.wire("A never to send a delete", () =>
      sentBy(wire, "A", "push").every(({ record }) =>
        pushOperations(record.request).every((operation) => operation.kind !== "delete"),
      ),
    );
    world.expect.serverFile(F).toHold(C1);
    world.expect.that("no revision on the server to record a delete", noServerDelete);
    world.expect.wire("the server to send A F's content in the reconcile", () =>
      answeredTo(wire, "A", "download").some(
        ({ index }) => rejection !== undefined && index > rejection.index,
      ),
    );
    world.expect.deviceFile("A", F).toHold(C1);
    expectConverged(world);
  },
);

scenario(
  "SP-140",
  "a queued move is discarded unsent, F stays at notes/a.md, and notes/b.md becomes a new file",
  (world) => {
    pullOutstanding(world);
    world.deviceA.move(F, B_PATH);
    world.settle();

    const wire = world.run.wire;
    const rejection = firstRejection(wire, "A", "epoch-mismatch");
    world.expect.wire(
      "A's pull, sent while the move was queued, to be rejected with epoch-mismatch",
      () => rejection !== undefined && requestBefore(wire, "A", rejection.index)?.kind === "pull",
    );
    world.expect.wire("A never to send a move", () =>
      sentBy(wire, "A", "push").every(({ record }) =>
        pushOperations(record.request).every(
          (operation) => operation.kind !== "move" && operation.kind !== "folder-move",
        ),
      ),
    );
    world.expect.serverFile(F).toHold(C1);
    world.expect.that("F to stay at notes/a.md under its own ID", (truth) =>
      liveFiles(truth).some((revision) => revision.file === BASELINE_FILE && revision.path === F),
    );
    world.expect.that("a new file other than F to be live at notes/b.md", (truth) =>
      liveFiles(truth).some(
        (revision) => revision.path === B_PATH && revision.file !== BASELINE_FILE,
      ),
    );
    world.expect.serverFile(B_PATH).toHold(C1);
    world.expect.deviceFile("A", F).toHold(C1);
    world.expect.deviceFile("A", B_PATH).toHold(C1);
    expectConverged(world);
  },
);

scenario(
  "SP-141",
  "a reconcile request naming a base revision, a delete or a move is rejected and none of it applied",
  (world) => {
    const forged: readonly (readonly [string, FieldRewrite])[] = [
      ["base revision", { path: ["offers", 0, "base"], value: BASELINE_REVISION, add: true }],
      ["delete", { path: ["offers", 0, "kind"], value: "delete" }],
      ["move", { path: ["offers", 0, "kind"], value: "move" }],
    ];
    for (const [names, rewrite] of forged) {
      world.part(`an offer naming a ${names}`, (part) => {
        // A's first offer reaches the server naming what a reconcile must not.
        part.network.fault(
          { channel: "request", from: "A", to: "server", kind: "offer" },
          { kind: "rewrite", set: [rewrite] },
        );
        newEpochAfter(part, () => part.deviceA.create(NEW_PATH, C2));
        part.settleUntil(requestSent("A", "offer"));
        const head = part.run.head();
        const journal = part.truth().server.journal.length;
        const offered = offersSentAt(part.run.wire, "A")[0]?.offer.operationId;
        part.settleUntil(responseArrived("A", "rejection"));

        const wire = part.run.wire;
        part.expect.wire(
          `the offer naming a ${names} to be rejected with cold-start-violation`,
          () => {
            const rejected = arrivalsAt(wire, "A", "rejection").at(-1);
            return (
              rejected !== undefined &&
              (rejected.record.response as Rejection).code === "cold-start-violation" &&
              requestBefore(wire, "A", rejected.index)?.kind === "offer"
            );
          },
        );
        part.expect.head().toBe(head as bigint);
        part.expect.journal().toHaveLength(journal);
        if (offered !== undefined) part.expect.noOutcome(offered);
        part.expect.revisionsHolding(C2).toHaveLength(0);
        part.expect.serverFile(NEW_PATH).toBeAbsent();
        // A stops and reports (Table R). The user restarts the app, and the reconcile resumes.
        part.deviceA.crash();
        part.deviceA.restart();
        part.settle();
      });
    }
  },
);

/** A loses its state while its local `notes/a.md` holds this content, and starts again. */
function lostStateHolding(world: World, content: Content, path: VaultPath = F): void {
  world.wipeDevice("A");
  world.deviceA.changeUnseen(path, content);
  world.deviceA.restart();
}

/** The manifest page that reached the device listing this path, or undefined. */
function manifestListing(wire: readonly WireRecord[], device: DeviceId, path: VaultPath) {
  return arrivalsAt(wire, device, "manifest-page").find(({ record }) =>
    (record.response as ManifestPage).files.some((file) => file.path === path),
  );
}

scenario(
  "SP-142",
  "while A's offer of C2 waits for its outcome, the server's content for the path leaves C2 in place",
  (world) => {
    world.network.fault(
      { channel: "response", from: "server", to: "A", kind: "offer-result" },
      { kind: "delay", byMs: OUTCOME_HELD_MS },
    );
    lostStateHolding(world, C2);
    world.settleUntil(requestSent("A", "offer"));
    world.advance(OUTCOME_HELD_MS / 2);

    const wire = world.run.wire;
    const offer = offersSentAt(wire, "A")[0];
    world.expect.wire("A to have offered C2 at notes/a.md", () =>
      offer === undefined
        ? false
        : offer.offer.path === F && offer.offer.content.hash === contentHash(C2),
    );
    world.expect.wire("A to have received the server's content C1 for notes/a.md", () => {
      const page = manifestListing(wire, "A", F);
      return (
        page !== undefined &&
        (page.record.response as ManifestPage).files.some(
          (file) => file.path === F && file.hash === contentHash(C1),
        )
      );
    });
    world.expect.wire(
      "no outcome for the offer to have reached A yet",
      () =>
        offer !== undefined &&
        arrivalsAt(wire, "A", "offer-result").every((r) => r.index < offer.index),
    );
    world.expect.deviceFile("A", F).toHold(C2);
    world.settle();
    world.expect.that(
      "C2 to be preserved on the server",
      (truth) => liveHolding(truth, C2).length === 1,
    );
    expectConverged(world);
  },
);

scenario(
  "SP-143",
  "a file the user changed after its conflict-copy outcome is not replaced, and its new content is offered",
  (world) => {
    lostStateHolding(world, C2);
    // The first outcome is content-missing; the second, after the upload, is conflict-copy.
    world.settleUntil(responseArrived("A", "offer-result", 2));
    const wire = world.run.wire;
    world.expect.wire(
      "A's offer of C2 to be decided conflict-copy",
      () => offerOutcome(wire, "A", F, C2)?.outcome === "conflict-copy",
    );
    const decided = wire.length;
    world.deviceA.edit(F, C3);
    world.settleUntil(requestSent("A", "offer"));

    world.expect.wire("A's next offer to carry C3 at notes/a.md", () =>
      offersSentAt(wire, "A").some(
        ({ index, offer }) =>
          index >= decided && offer.path === F && offer.content.hash === contentHash(C3),
      ),
    );
    world.expect.deviceFile("A", F).toHold(C3);
    world.settle();
    world.expect.that(
      "C3 to be reachable on the server",
      (truth) => liveHolding(truth, C3).length === 1,
    );
    world.expect.that(
      "C2 to stay reachable on the server",
      (truth) => liveHolding(truth, C2).length === 1,
    );
    expectConverged(world);
  },
);

// SP-144 to SP-151: interrupted recovery.

const OFFERED_FILES = 100;
const DECIDED_BEFORE_CRASH = 40;

function offeredPath(n: number): VaultPath {
  return `offered/file-${String(n).padStart(3, "0")}.md` as VaultPath;
}

function offeredContent(n: number): string {
  return `offered content ${n}`;
}

/** Whether A's store has saved none, or all, of an epoch, a lineage and a cursor. */
function savedValues(world: World): readonly [boolean, boolean, boolean] {
  const state = world.run.syncStateOf("A");
  return [
    (state?.epoch ?? null) !== null,
    (state?.lineage ?? null) !== null,
    (state?.cursor ?? null) !== null,
  ];
}

scenario(
  "SP-144",
  "a reconcile interrupted after 40 of 100 decided offers completes with one copy of each content",
  (world) => {
    world.wipeDevice("A");
    for (let n = 1; n <= OFFERED_FILES; n += 1) {
      world.deviceA.changeUnseen(offeredPath(n), offeredContent(n));
    }
    world.deviceA.restart();
    // Each offer is asked for its content once, then decided: two offer requests per offer. The
    // first request of offer 41 goes out only once offer 40's outcome is recorded.
    world.settleUntil(requestSent("A", "offer", 2 * DECIDED_BEFORE_CRASH + 1));
    world.deviceA.crash();

    world.expect.wire(
      `exactly ${DECIDED_BEFORE_CRASH} of A's offers to be decided before the crash`,
      (wire) => decidedOffers(wire, "A").length === DECIDED_BEFORE_CRASH,
    );
    world.expect.that("A to have saved no epoch, lineage or cursor before the end", () =>
      savedValues(world).every((saved) => !saved),
    );

    world.deviceA.restart();
    world.settleUntil(
      responseArrived("A", "offer-result", 2 * (OFFERED_FILES - DECIDED_BEFORE_CRASH)),
    );
    world.expect.wire("every offered content to have been decided", (wire) => {
      const decided = new Set(
        decidedOffers(wire, "A").map(({ result }) => result.contentHash as string),
      );
      return Array.from({ length: OFFERED_FILES }, (_, i) => i + 1).every((n) =>
        decided.has(contentHash(offeredContent(n))),
      );
    });
    world.expect.that(
      "A still to have saved no epoch, lineage or cursor once every offer is decided",
      () => savedValues(world).every((saved) => !saved),
    );
    world.settleUntil(requestSent("A", "pull"));
    world.expect.that(
      "A to have saved its epoch, lineage and cursor together at the end",
      (truth) => {
        const state = world.run.syncStateOf("A");
        const snapshot = arrivalsAt(world.run.wire, "A", "manifest-page").at(-1);
        return (
          savedValues(world).every(Boolean) &&
          state?.coldStart === null &&
          state.epoch?.epoch === truth.server.currentEpoch &&
          snapshot !== undefined &&
          state.cursor?.seq === (snapshot.record.response as ManifestPage).snapshot.seq
        );
      },
    );
    world.settle();
    for (let n = 1; n <= OFFERED_FILES; n += 1) {
      world.expect.revisionsHolding(offeredContent(n)).toHaveLength(1);
      world.expect.serverFile(offeredPath(n)).toHold(offeredContent(n));
    }
    expectConverged(world);
  },
);

scenario(
  "SP-145",
  "an offer repeated with a new operation ID after state loss is already-present, naming the copy",
  (world) => {
    lostStateHolding(world, C2);
    world.settleUntil(responseArrived("A", "offer-result", 2));
    const first = offerOutcome(world.run.wire, "A", F, C2);
    world.expect.wire(
      "A's first offer of C2 to be decided conflict-copy",
      () => first?.outcome === "conflict-copy" && first.copy !== undefined,
    );
    // A loses all local sync state before it replaced its file.
    world.wipeDevice("A");
    world.expect.deviceFile("A", F).toHold(C2);
    world.deviceA.restart();
    world.settle();

    const wire = world.run.wire;
    const offers = offersSentAt(wire, "A").filter(
      ({ offer }) => offer.path === F && offer.content.hash === contentHash(C2),
    );
    const ids = [...new Set(offers.map(({ offer }) => offer.operationId as string))];
    const second = decidedOffers(wire, "A").find(({ result }) => result.operationId === ids[1]);
    world.expect.wire(
      "A to offer C2 at notes/a.md again under a new operation ID",
      () => ids.length === 2,
    );
    world.expect.wire(
      "the repeated offer to be already-present, naming the existing copy",
      () =>
        second?.result.outcome === "already-present" &&
        first?.copy !== undefined &&
        second.result.copy?.file === first.copy.file,
    );
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.that("one file to hold C2", (truth) => liveHolding(truth, C2).length === 1);
    expectConverged(world);
  },
);

scenario(
  "SP-146",
  "two reconciling devices offering the same new n.md: committed, then already-present, one file",
  (world) => {
    const N_PATH = "n.md" as VaultPath;
    world.wipeDevice("A");
    world.wipeDevice("B");
    world.deviceA.changeUnseen(N_PATH, C2);
    world.deviceB.changeUnseen(N_PATH, C2);
    world.deviceA.restart();
    world.deviceB.restart();
    world.settle();

    const wire = world.run.wire;
    const decided = wire.flatMap((record) =>
      record.event === "response-sent" && record.device !== null
        ? resultsOf(record.response)
            .filter((result) => result.contentHash === contentHash(C2))
            .filter((r) => r.outcome !== "content-missing" && r.outcome !== "retry-later")
            .map((result) => ({
              device: record.device,
              outcome: result.outcome,
            }))
        : [],
    );
    world.expect.wire("both A and B to offer C2 at n.md", () =>
      (["A", "B"] as const).every((device) =>
        offersSentAt(wire, device).some(
          ({ offer }) => offer.path === N_PATH && offer.content.hash === contentHash(C2),
        ),
      ),
    );
    world.expect.wire(
      "the first decided offer to be committed and the second already-present",
      () =>
        decided.length === 2 &&
        decided[0]?.outcome === "committed" &&
        decided[1]?.outcome === "already-present" &&
        decided[0].device !== decided[1].device,
    );
    world.expect.serverFile(N_PATH).toHold(C2);
    world.expect.that("one file to hold C2", (truth) => liveHolding(truth, C2).length === 1);
    world.expect.revisionsHolding(C2).toHaveLength(1);
    expectConverged(world);
  },
);

scenario(
  "SP-147",
  "a manifest page under a newer epoch makes A begin again under it, keeping every local file",
  (world) => {
    // E2: A's queued create of notes/new.md is rejected, and A begins a reconcile under E2.
    newEpochAfter(world, () => world.deviceA.create(NEW_PATH, C2));
    world.settleUntil(responseArrived("A", "cold-start-begun"));
    const begunAt = world.run.wire.length;
    // E3 arrives before A's first manifest page: the server restarts with another new secret.
    newEpochAfter(world);
    world.settle();

    const wire = world.run.wire;
    const begins = arrivalsAt(wire, "A", "cold-start-begun");
    const e2 = begins[0]?.record.response.epoch;
    const page = arrivalsAt(wire, "A", "manifest-page").find(({ index }) => index > begunAt);
    const e3 = page?.record.response.epoch;
    const beginRequests = sentBy(wire, "A", "cold-start-begin");
    world.expect.wire(
      "A's first manifest page to carry E3, an epoch other than the E2 the reconcile began under",
      () => e2 !== undefined && e3 !== undefined && e2 !== e3,
    );
    world.expect.wire("A to begin again with a new cold-start ID once that page arrived", () => {
      const again = beginRequests.find(({ index }) => page !== undefined && index > page.index);
      const firstId = (beginRequests[0]?.record.request as { coldStartId?: string } | undefined)
        ?.coldStartId;
      const againId = (again?.record.request as { coldStartId?: string } | undefined)?.coldStartId;
      return again !== undefined && againId !== undefined && againId !== firstId;
    });
    world.expect.wire("A's new reconcile to begin under E3", () =>
      begins.some(
        ({ index, record }) =>
          page !== undefined && index > page.index && record.response.epoch === e3,
      ),
    );
    world.expect.wire("A to read the manifest again from its first page", () => {
      const next = sentBy(wire, "A", "manifest").find(
        ({ index }) => page !== undefined && index > page.index,
      );
      return (
        (next?.record.request as { pageToken?: string | null } | undefined)?.pageToken === null
      );
    });
    world.expect.that(
      "A to remove no local file",
      (truth) => deviceIn(truth, "A").removals.length === 0,
    );
    world.expect.deviceFile("A", F).toHold(C1);
    world.expect.deviceFile("A", NEW_PATH).toHold(C2);
    world.expect.that("the server's epoch to be E3", (truth) => truth.server.currentEpoch === e3);
    expectConverged(world);
  },
);

scenario(
  "SP-148",
  "B's commit of 121 during A's reconcile from snapshot 120 reaches A in its first pull",
  (world) => {
    // B's 20 creates take the head from 100 to 120.
    for (let n = 1; n <= 20; n += 1) {
      world.deviceB.create(`b/file-${n}.md`, `b content ${n}`);
    }
    world.settle();
    world.expect.head().toBe(120n);

    // A loses its state while holding a new file, so its reconcile has an offer to make. That
    // offer is held on the network, so B's next commit lands while A's reconcile is open.
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "offer" },
      { kind: "delay", byMs: OUTCOME_HELD_MS },
    );
    lostStateHolding(world, C2, NEW_PATH);
    world.settleUntil(responseArrived("A", "manifest-page"));
    const page = arrivalsAt(world.run.wire, "A", "manifest-page").at(-1);
    world.expect.wire(
      "A's manifest snapshot to be at sequence 120",
      () => (page?.record.response as ManifestPage | undefined)?.snapshot.seq === 120n,
    );
    world.deviceB.create("b/late.md", C3);
    world.settleUntil({ kind: "journal-head", seq: 121n });
    world.expect.that(
      "B's commit of 121 to land while A's reconcile is open",
      () => (world.run.syncStateOf("A")?.coldStart ?? null) !== null && world.run.head() === 121n,
    );
    world.expect.serverFile("b/late.md").toHold(C3);
    world.settle();

    const wire = world.run.wire;
    const firstPull = sentBy(wire, "A", "pull").find(
      ({ index }) => page !== undefined && index > page.index,
    );
    world.expect.wire(
      "A's first pull after the reconcile to name cursor 120",
      () => (firstPull?.record.request as PullRequest | undefined)?.cursor?.seq === 120n,
    );
    world.expect.wire("A to receive sequence 121 in a pull page", () =>
      arrivalsAt(wire, "A", "pull-page").some(
        ({ index, record }) =>
          firstPull !== undefined &&
          index > firstPull.index &&
          (record.response as PullPage).entries.some((entry) => entry.seq === 121n),
      ),
    );
    world.expect.deviceFile("A", "b/late.md").toHold(C3);
    expectConverged(world);
  },
);

// SP-149: a manifest of 8,312 files read across an interruption.

const MANIFEST_FILES = 8_312;

const manifestPath = (index: number): string => `vault/${String(index).padStart(4, "0")}.md`;
const manifestContent = (index: number): string => `vault note ${index}`;

/** The manifest pages that reached A after this wire index. */
function manifestPagesAfter(world: World, from: number): ManifestPage[] {
  return arrivalsAt(world.run.wire, "A", "manifest-page")
    .filter(({ index }) => index >= from)
    .map(({ record }) => record.response as ManifestPage);
}

/** The page tokens of A's manifest requests after this wire index, in the order sent. */
function manifestTokensAfter(world: World, from: number): (string | null)[] {
  return sentBy(world.run.wire, "A", "manifest")
    .filter(({ index }) => index >= from)
    .map(({ record }) => (record.request as Extract<Request, { kind: "manifest" }>).pageToken);
}

scenario(
  "SP-149",
  "A reads a manifest of 8,312 files whose first page states the total, and after an interruption continues from the next unread page",
  (world) => {
    // F and 8,311 more files: a vault of 8,312 live files, every one synced on A.
    world.deviceA.crash();
    seedSyncedFiles(world.run, {
      count: MANIFEST_FILES - 1,
      path: manifestPath,
      content: manifestContent,
      devices: ["A"],
    });
    world.deviceA.restart();
    world.settle();
    world.expect.that(
      `the server holds ${MANIFEST_FILES} live files`,
      (truth) => liveFiles(truth).length === MANIFEST_FILES,
    );

    // A loses its state, so it reconciles and reads the manifest.
    world.wipeDevice("A");
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settleUntil(responseArrived("A", "manifest-page"));
    const first = manifestPagesAfter(world, from)[0];
    world.expect.wire(
      `A's first manifest page to state a total of ${MANIFEST_FILES}`,
      () =>
        first !== undefined &&
        first.totalFiles === MANIFEST_FILES &&
        first.files.length < MANIFEST_FILES &&
        first.nextPageToken !== null,
    );

    // A reads on, and is interrupted while the third page arrives.
    world.settleUntil(responseArrived("A", "manifest-page", 2));
    world.deviceA.crash();
    const arrived = manifestPagesAfter(world, from);
    const saved = world.run.syncStateOf("A")?.coldStart?.manifestPage ?? null;
    // The pages A read are those up to the one whose next page it recorded before the crash.
    const readCount = arrived.findIndex((page) => page.nextPageToken === saved) + 1;
    const read = arrived.slice(0, readCount);
    const tokensRead = [null, ...read.slice(0, -1).map((page) => page.nextPageToken)];
    world.expect.that(
      "A had read at least its first page and recorded the next unread one",
      () => readCount >= 1 && saved !== null && arrived.length === 3,
    );
    const resumedAt = world.run.wire.length;
    world.deviceA.restart();
    world.settleUntil(requestSent("A", "manifest"));
    world.expect.wire(
      "A's first manifest request after the interruption to name that page",
      () => manifestTokensAfter(world, resumedAt)[0] === saved,
    );

    world.settle();
    const tokensAfter = manifestTokensAfter(world, resumedAt);
    world.expect.wire("A to read no page again that it had read before the interruption", () =>
      tokensAfter.every((token) => token !== null && !tokensRead.includes(token)),
    );
    const pages = manifestPagesAfter(world, resumedAt);
    world.expect.wire(
      `the pages A read after the interruption to finish the ${MANIFEST_FILES}`,
      () => {
        const listed = new Set(
          [...read, ...pages].flatMap((page) => page.files.map((f) => f.path)),
        );
        return (
          pages.every((page) => page.totalFiles === MANIFEST_FILES) &&
          pages.at(-1)?.nextPageToken === null &&
          listed.size === MANIFEST_FILES
        );
      },
    );
    world.expect.that("A ends its reconcile holding every file of the vault", (truth) => {
      const device = truth.devices.find((candidate) => candidate.device === "A");
      const held = new Map(device?.files.map((file) => [file.path, file.contentHash]));
      return (
        world.run.syncStateOf("A")?.coldStart === null &&
        device !== undefined &&
        device.queue.length === 0 &&
        liveFiles(truth).every((revision) => held.get(revision.path) === revision.contentHash)
      );
    });
  },
  { world: { devices: ["A"] } },
);

scenario(
  "SP-150",
  "a device back after retention is rejected cursor-expired, keeps C2 as a copy and replays no delete",
  (world) => {
    const G = "notes/g.md" as VaultPath;
    const CG = "content of g";
    const FLOOR = 500n;
    world.deviceB.create(G, CG);
    world.settle();
    world.expect.cursor("A").toBe(101n);

    // A's user edits F and deletes G while the server is down, and A then goes offline.
    world.server.crash();
    world.deviceA.edit(F, C2);
    world.deviceA.remove(G);
    world.settle();
    world.deviceA.crash();
    // Meanwhile the vault moves on and retention raises the floor past A's cursor.
    world.server.restart();
    world.deviceB.create("notes/later.md", C3);
    world.settle();
    world.server.runRetention(FLOOR);
    world.expect.cursor("A").toBe(101n);
    world.expect.that("A's queue to hold the edit and the delete", (truth) => {
      const queue = deviceIn(truth, "A").queue;
      return (
        queue.some((item) => item.kind === "edit" && item.contentHash === contentHash(C2)) &&
        queue.some((item) => item.kind === "delete")
      );
    });
    const reconnected = world.run.wire.length;
    world.deviceA.restart();
    world.settle();

    const wire = world.run.wire;
    const rejection = firstRejection(wire, "A", "cursor-expired");
    world.expect.wire(
      "A's first request on reconnecting, at cursor 101 below floor 500, to be rejected cursor-expired",
      () => {
        if (rejection === undefined) return false;
        const first = sentBy(wire, "A").find(({ index }) => index >= reconnected);
        const cursor = (first?.record.request as PullRequest | undefined)?.cursor?.seq;
        return (
          first !== undefined &&
          first.index < rejection.index &&
          requestBefore(wire, "A", rejection.index) === first.record.request &&
          cursor === 101n &&
          cursor < FLOOR
        );
      },
    );
    world.expect.wire(
      "C2 to be offered and decided conflict-copy, keeping both",
      () => offerOutcome(wire, "A", F, C2)?.outcome === "conflict-copy",
    );
    world.expect.serverFile(F).toHold(C1);
    world.expect.that(
      "C2 to be live on the server",
      (truth) => liveHolding(truth, C2).length === 1,
    );
    // The push the rejection answered carried the delete, and none of it was applied (FR-076).
    world.expect.wire("A never to send G's delete again once the rejection arrived", () =>
      sentBy(wire, "A", "push")
        .filter(({ index }) => rejection !== undefined && index > rejection.index)
        .every(({ record }) =>
          pushOperations(record.request).every((operation) => operation.kind !== "delete"),
        ),
    );
    world.expect.serverFile(G).toHold(CG);
    world.expect.that("no revision on the server to record a delete", noServerDelete);
    world.expect.that("no device to remove a local file", (truth) =>
      truth.devices.every((device) => device.removals.length === 0),
    );
    world.expect.deviceFile("A", G).toHold(CG);
    world.expect.deviceFile("B", G).toHold(CG);
    expectConverged(world);
  },
);

/** The durable state and vault of a device, as one comparable value. */
function durableOf(world: World, device: DeviceId): string {
  const truth = deviceIn(world.truth(), device);
  return JSON.stringify(
    {
      state: world.run.syncStateOf(device),
      files: truth.files,
      bindings: truth.bindings,
      queue: truth.queue,
      items: truth.items,
    },
    (_key, value: unknown) =>
      typeof value === "bigint"
        ? value.toString()
        : value instanceof Uint8Array
          ? Array.from(value)
          : value,
  );
}

scenario(
  "SP-151",
  "a late result for an operation sent before the reconcile is ignored",
  (world) => {
    // Longer than A waits before it sends O1 again on a new connection (about 60 s, after the lost
    // connection and the retry wait), and short enough to arrive within the reply timer of the
    // begin that follows, so A sends nothing else meanwhile (FR-145).
    const LATE_MS = 75_000;
    // The begin answer arrives after the late result and within that begin's reply timer.
    const BEGUN_MS = 25_000;
    // The server already holds C2, so A's edit O1 is decided at once, and its result is held.
    world.deviceB.create("notes/other.md", C2);
    world.settle();
    world.network.fault(
      { channel: "response", from: "server", to: "A", kind: "push-result" },
      { kind: "delay", byMs: LATE_MS },
    );
    // The reconcile's begin answer is held past the late result, so A has nothing else to do meanwhile.
    world.network.fault(
      {
        channel: "response",
        from: "server",
        to: "A",
        kind: "cold-start-begun",
      },
      { kind: "delay", byMs: BEGUN_MS },
    );
    world.deviceA.edit(F, C2);
    world.settleUntil(responseSent("A", "push-result"));
    const o1 = sentBy(world.run.wire, "A", "push")
      .flatMap(({ record }) => pushOperations(record.request))
      .find((operation) => operation.kind === "edit")?.operationId;

    // The server restarts with a new epoch while O1's result is still on its way.
    world.server.crash("deliver");
    world.server.replaceSecret();
    world.server.restart();
    world.deviceA.resumeSync();
    world.settleUntil(requestSent("A", "cold-start-begin"));
    world.expect.wire("A's reconcile to follow an epoch-mismatch rejection", (wire) => {
      const rejection = firstRejection(wire, "A", "epoch-mismatch");
      const begin = sentBy(wire, "A", "cold-start-begin")[0];
      return rejection !== undefined && begin !== undefined && rejection.index < begin.index;
    });
    world.expect.that(
      "A's reconcile to be recorded before the late result arrives",
      () => (world.run.syncStateOf("A")?.coldStart ?? null) !== null,
    );
    const before = durableOf(world, "A");
    world.settleUntil(responseArrived("A", "push-result"));
    world.advance(1_000);

    world.expect.wire("O1's result to reach A only after its reconcile began", (wire) => {
      const late = arrivalsAt(wire, "A", "push-result").find(({ record }) =>
        (record.response as { results?: OperationResult[] }).results?.some(
          (result) => result.operationId === o1,
        ),
      );
      const begin = sentBy(wire, "A", "cold-start-begin")[0];
      return late !== undefined && begin !== undefined && late.index > begin.index;
    });
    world.expect.that(
      "A's durable state and files to be unchanged by the late result",
      () => durableOf(world, "A") === before,
    );
    world.expect.wire("A to send nothing in answer to the late result", (wire) => {
      const late = arrivalsAt(wire, "A", "push-result").at(-1);
      return late !== undefined && sentBy(wire, "A").every(({ index }) => index < late.index);
    });
    expectConverged(world);
  },
);
