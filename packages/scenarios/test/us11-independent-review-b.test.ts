/**
 * User Story 11, second part: scenarios added by the independent review. Reconcile and manifest
 * edge cases (T211) and identity, epoch and restore edge cases (T212). To be folded into
 * `us11-independent-review.test.ts`.
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the ghost ledger, the server store's
 * durable records, the owner alerts and the messages that really crossed the wire, never what a
 * machine says about itself.
 *
 * How each state is made, as in the US5 and US6 files.
 * - A lost device state is `wipeDevice`: the store is destroyed, the vault and token stay. Changes
 *   to the vault while the device is down use `changeUnseen` or `evict`.
 * - A device that passed retention is down while the vault moves on, then retention raises the
 *   floor to the head, past its cursor, so its next request is rejected `cursor-expired` (SP-150).
 * - A new epoch from a lost secret is `replaceSecret` while the server is down (SP-137).
 * - A restore is `restoreServer` or `restoreOlderState` (SP-157, SP-160, SP-163).
 * - A value no device would send itself is made on the wire with a `rewrite` fault.
 * - SP-232 follows its wording of 2026-11-23 (owner decision O). A comes to hold an authentic E5
 *   the restored server has no record of through two real restores: G is served at 101, the
 *   server comes back at 100 behind the evidence and assigns E5, A reconciles under E5, and the
 *   server is then restored to its state at 101 with the evidence lost (`restoreServer(101,
 *   "lost")`), so it is at E1 again with no record of E5.
 * - SP-275 follows its wording of 2026-11-23 (owner decision N): a cold-start request carries the
 *   device's lineage and epoch only, never a cursor or seen position. The secret is replaced as in
 *   SP-234, and the user creates a file while the server is down, so A's reconcile has an offer.
 * - SP-262's lost queue store is the kernel step `lose-device-store-part` (`loseDeviceStorePart`):
 *   A goes down and only its queue logical store is lost, so its sync state, with its counter and
 *   cursor, stays on disk while the store no longer loads. The ledger records it as it records a
 *   destroyed store. A's edit to C2 is queued while the server is down, so it is unacknowledged.
 * - SP-239's local `private/p.md` is made as a user reaches it: the user excludes `private/` on A
 *   and then saves the file there, so A never records it (owner decision M of 2026-11-22: a file
 *   in an excluded folder stays local).
 */
import {
  type DeviceId,
  type EpochId,
  type HistoryCheck,
  holdIdFromBytes,
  type LineageId,
  type ManifestPage,
  type OfferRequest,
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
import type { DeviceRecord, ServerMeta } from "@obsidockd/server-core";
import { genesis, signPosition } from "@obsidockd/server-core/journal";
import {
  type FieldRewrite,
  restartGapCollideFault,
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
import {
  type Content,
  contentHash,
  requestSent,
  responseArrived,
  responseSent,
  type World,
} from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const C3 = "content three";
const E1 = BASELINE_EPOCH;
const F: VaultPath = BASELINE_PATH;

/** Long enough for everything else to happen before a held message arrives, and below FR-145's 30 s. */
const HELD_MS = 5_000;

/** Long enough for a device to act on a response that has reached it. */
const REACT_MS = 1_000;

type Sent = Extract<WireRecord, { event: "request-sent" }>;
type Arrived = Extract<WireRecord, { event: "response-arrived" }>;
type Served = Extract<WireRecord, { event: "response-sent" }>;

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

function servedAt(wire: readonly WireRecord[], device: DeviceId, kind?: string): At<Served>[] {
  return wire.flatMap((record, index) =>
    record.event === "response-sent" &&
    record.device === device &&
    (kind === undefined || record.response.kind === kind)
      ? [{ index, record }]
      : [],
  );
}

function sequencedOf(wire: readonly WireRecord[], device: DeviceId): SequencedRequest[] {
  return sentBy(wire, device)
    .map(({ record }) => record.request)
    .filter((request): request is SequencedRequest => "nonce" in request);
}

/** The server's answer to the device's request with this counter, as the server sent it. */
function answerTo(
  wire: readonly WireRecord[],
  device: DeviceId,
  counter: bigint | undefined,
): Response | undefined {
  return servedAt(wire, device)
    .map(({ record }) => record.response)
    .find((response) => response.requestCounter === counter);
}

function rejectionCode(response: Response | undefined): string | null {
  return response?.kind === "rejection" ? response.code : null;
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

/** Every rejection with this code the server sent the device, with the request it answered. */
function rejectedWith(
  wire: readonly WireRecord[],
  device: DeviceId,
  code: string,
): { readonly request: SequencedRequest | undefined; readonly rejection: Rejection }[] {
  const requests = sequencedOf(wire, device);
  return servedAt(wire, device, "rejection")
    .map(({ record }) => record.response as Rejection)
    .filter((rejection) => rejection.code === code)
    .map((rejection) => ({
      rejection,
      request: requests.find((request) => request.nonce.counter === rejection.requestCounter),
    }));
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

function offersOf(wire: readonly WireRecord[], device: DeviceId): ReconcileOffer[] {
  return offersSentAt(wire, device).map(({ offer }) => offer);
}

/** The decided results of the device's offers, in the order they reached it. */
function decidedOffers(wire: readonly WireRecord[], device: DeviceId): OperationResult[] {
  return arrivalsAt(wire, device, "offer-result").flatMap(({ record }) =>
    record.response.kind === "offer-result"
      ? record.response.results.filter(
          (result) => result.outcome !== "content-missing" && result.outcome !== "retry-later",
        )
      : [],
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
    offersOf(wire, device)
      .filter((offer) => offer.path === path && offer.content.hash === contentHash(content))
      .map((offer) => offer.operationId as string),
  );
  return decidedOffers(wire, device).find((result) => ids.has(result.operationId));
}

/** Every file listed by the manifest pages that reached the device. */
function manifestFiles(wire: readonly WireRecord[], device: DeviceId): ManifestPage["files"] {
  return arrivalsAt(wire, device, "manifest-page").flatMap(({ record }) =>
    record.response.kind === "manifest-page" ? record.response.files : [],
  );
}

/** Whether the server sent the device this content in a download. */
function downloaded(wire: readonly WireRecord[], device: DeviceId, content: Content): boolean {
  return servedAt(wire, device, "download").some(
    ({ record }) =>
      record.response.kind === "download" && record.response.hash === contentHash(content),
  );
}

// Reading true state and the server's durable records.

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

function liveHolding(truth: TrueState, content: Content): TrueRevision[] {
  const hash = contentHash(content);
  return liveFiles(truth).filter((revision) => revision.contentHash === hash);
}

function deviceIn(truth: TrueState, device: DeviceId): TrueState["devices"][number] {
  const found = truth.devices.find((candidate) => candidate.device === device);
  if (found === undefined) throw new RangeError(`no device ${device}`);
  return found;
}

function itemsOf(truth: TrueState, device: DeviceId, kind: string) {
  return deviceIn(truth, device).items.filter((item) => item.kind === kind);
}

function deletesIn(truth: TrueState): number {
  return truth.server.journal.filter((entry) => entry.kind === "delete").length;
}

function meta(world: World): ServerMeta {
  return world.run.serverStore.snapshotDurable().tables.meta;
}

function holdReason(world: World): string | null {
  return meta(world).syncHold?.reason ?? null;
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

function epochRecords(world: World) {
  return [...world.run.serverStore.snapshotDurable().tables.epochs.values()];
}

/** The lineage each `cold-start-begun` the server sent the device carried, in order. */
function lineagesIssued(wire: readonly WireRecord[], device: DeviceId): LineageId[] {
  return servedAt(wire, device, "cold-start-begun").flatMap(({ record }) =>
    record.response.kind === "cold-start-begun" ? [record.response.lineage.lineage] : [],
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

// Making the states.

/** The device loses its store and, while it is down, its vault changes as `meanwhile` makes it. */
function loseState(world: World, device: DeviceId, meanwhile: () => void = () => {}): number {
  world.wipeDevice(device);
  meanwhile();
  const from = world.run.wire.length;
  world.device(device).restart();
  world.settle();
  return from;
}

/**
 * The server goes down, the user works meanwhile, then the server comes back with a new epoch
 * because its secret was replaced (FR-010, FR-116).
 */
function newEpochAfter(world: World, meanwhile: () => void = () => {}): void {
  world.server.crash();
  meanwhile();
  world.settle();
  world.server.replaceSecret();
  world.server.restart();
}

/**
 * The user's revert of F to `revert` is queued on A while the server is down, A then goes down,
 * and the vault moves on as `meanwhile` makes it before retention passes A's cursor. A restarts.
 */
function queuedRevertPastRetention(world: World, revert: Content, meanwhile: () => void): number {
  world.server.crash();
  world.deviceA.edit(F, revert);
  world.settle();
  world.deviceA.crash();
  world.server.restart();
  meanwhile();
  world.settle();
  // The floor moves to the head, past A's cursor, and no further, so a reconcile's snapshot
  // at the head is still served.
  world.server.runRetention(world.run.head());
  const from = world.run.wire.length;
  world.deviceA.restart();
  world.settle();
  return from;
}

// T211: reconcile and manifest edge cases.

scenario(
  "SP-226",
  "a file the user creates at a manifest path before its download is written is kept and offered",
  (world) => {
    const G = "g.md" as VaultPath;
    const CG = "content of g";
    const C9 = "content nine";
    world.deviceB.create(G, CG);
    world.settle();
    world.wipeDevice("A");
    world.deviceA.evict(G);
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settleUntil(responseArrived("A", "manifest-page"));
    const listed = manifestFiles(world.run.wire.slice(from), "A").some(
      (file) => file.path === G && file.hash === contentHash(CG),
    );
    world.expect.wire("the manifest lists G at g.md", () => listed);
    world.expect.deviceFile("A", G).toBeAbsent();
    world.deviceA.create(G, C9);
    world.settle();
    const wire = world.run.wire.slice(from);

    world.expect.that("A keeps C9", (truth) =>
      deviceIn(truth, "A").files.some((file) => file.contentHash === contentHash(C9)),
    );
    world.expect.wire("A offered C9 at g.md", () =>
      offersOf(wire, "A").some(
        (offer) => offer.path === G && offer.content.hash === contentHash(C9),
      ),
    );
    world.expect.that(
      "both contents are reachable on the server",
      (truth) => liveHolding(truth, CG).length === 1 && liveHolding(truth, C9).length === 1,
    );
    world.expect.that("A holds both contents", (truth) => {
      const files = deviceIn(truth, "A").files;
      return [CG, C9].every((content) =>
        files.some((file) => file.contentHash === contentHash(content)),
      );
    });
    expectConverged(world);
  },
);

scenario(
  "SP-228",
  "after a reconcile under E2, an edit of F unchanged since E1 is committed",
  (world) => {
    newEpochAfter(world);
    world.deviceA.resumeSync();
    world.settle();
    const e2 = meta(world).currentEpoch;
    world.expect.that("A completed its reconcile under E2", () => {
      const state = world.run.syncStateOf("A");
      return (
        e2 !== E1 &&
        sentBy(world.run.wire, "A", "cold-start-begin").length > 0 &&
        state?.coldStart === null &&
        state.epoch?.epoch === e2
      );
    });
    world.expect.that("F has not changed since E1: its latest revision is R1", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return latest?.revisionId === BASELINE_REVISION && latest.epoch === E1;
    });
    const from = world.run.wire.length;
    world.deviceA.edit(F, C2);
    world.settle();
    const edit = sentBy(world.run.wire.slice(from), "A", "push")
      .flatMap(({ record }) => pushOperations(record.request))
      .find((operation) => operation.kind === "edit");

    world.expect.wire(
      "A's push is an edit of F based on R1",
      () => edit?.kind === "edit" && edit.base.revision === BASELINE_REVISION,
    );
    world.expect.outcome(edit?.operationId ?? "missing edit", "committed");
    world.expect.serverFile(F).toHold(C2);
  },
);

scenario(
  "SP-238",
  "a queued revert to retained C1, offered after cursor-expired while F holds C3, becomes a copy",
  (world) => {
    world.deviceB.edit(F, C2);
    world.settle();
    world.deviceB.edit(F, C3);
    world.settle();
    world.expect.deviceFile("A", F).toHold(C3);
    const from = queuedRevertPastRetention(world, C1, () =>
      world.deviceB.create("notes/later.md", "later"),
    );
    const wire = world.run.wire.slice(from);
    const rejection = firstRejection(wire, "A", "cursor-expired");
    const result = offerOutcome(wire, "A", F, C1);
    const copyPath = result?.copy?.path;

    world.expect.wire("A was rejected with cursor-expired", () => rejection !== undefined);
    world.expect.that(
      "F's current content is C3 and C1 is a retained revision",
      (truth) =>
        latestOf(truth, BASELINE_FILE)?.contentHash === contentHash(C3) &&
        historyOf(truth, BASELINE_FILE)[0]?.contentHash === contentHash(C1) &&
        truth.server.blobs.some((blob) => blob.contentHash === contentHash(C1) && blob.readable),
    );
    world.expect.wire("A offered C1 at notes/a.md, marked as from a queued operation", () =>
      offersSentAt(wire, "A").some(
        ({ index, offer }) =>
          rejection !== undefined &&
          index > rejection.index &&
          offer.path === F &&
          offer.content.hash === contentHash(C1) &&
          offer.fromQueuedOperation,
      ),
    );
    world.expect.wire("the offer is conflict-copy", () => result?.outcome === "conflict-copy");
    world.expect.that("C1 is a new file at the copy path", (truth) => {
      const copy = copyPath === undefined ? undefined : liveAt(truth, copyPath);
      return (
        copy !== undefined &&
        copy.file !== BASELINE_FILE &&
        copy.contentHash === contentHash(C1) &&
        historyOf(truth, copy.file).length === 1
      );
    });
    world.expect.serverFile(F).toHold(C3);
    expectConverged(world);
  },
);

scenario(
  "SP-239",
  "with private/ excluded, a cold start offers no local file there and downloads none",
  (world) => {
    const P = "private/p.md" as VaultPath;
    const Q = "private/q.md" as VaultPath;
    const CP = "content of p";
    const CQ = "content of q";
    // The user excludes private/ on A, then saves p there, so A never syncs it (FR-045).
    world.deviceA.selectiveSync(["private"]);
    world.settle();
    world.deviceA.create(P, CP);
    world.deviceB.create(Q, CQ);
    world.settle();
    world.wipeDevice("A");
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settle();
    const wire = world.run.wire.slice(from);

    world.expect.wire(
      "A ran a cold-start reconcile, and the manifest listed private/q.md",
      () =>
        sequencedOf(wire, "A")[0]?.kind === "cold-start-begin" &&
        manifestFiles(wire, "A").some((file) => file.path === Q),
    );
    world.expect.that(
      "A completed its reconcile",
      () => world.run.syncStateOf("A")?.coldStart === null,
    );
    world.expect.deviceFile("A", P).toHold(CP);
    world.expect.wire("A did not offer private/p.md", () =>
      offersOf(wire, "A").every(
        (offer) => offer.path !== P && offer.content.hash !== contentHash(CP),
      ),
    );
    world.expect.wire("A did not download private/q.md", () => !downloaded(wire, "A", CQ));
    world.expect.deviceFile("A", Q).toBeAbsent();
    world.expect.that("A records an exclusion for private/q.md", (truth) =>
      itemsOf(truth, "A", "excluded").some((item) => item.path === Q),
    );
    world.expect.serverFile(Q).toHold(CQ);
    world.expect.that(
      "private/p.md is not on the server",
      (truth) => liveAt(truth, P) === undefined,
    );
  },
);

scenario(
  "SP-240",
  "a manifest file above A's size ceiling becomes a placeholder, not downloaded and not offered",
  (world) => {
    const BIG = "notes/big.md" as VaultPath;
    const BIG_CONTENT = "x".repeat(2_000);
    world.deviceB.create(BIG, BIG_CONTENT);
    world.settle();
    world.wipeDevice("A");
    world.deviceA.evict(BIG);
    world.deviceA.fileLimit(1_000);
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settle();
    const wire = world.run.wire.slice(from);

    world.expect.wire(
      "A ran a cold-start reconcile, and the manifest listed the large file",
      () =>
        sequencedOf(wire, "A")[0]?.kind === "cold-start-begin" &&
        manifestFiles(wire, "A").some((file) => file.path === BIG && file.size > 1_000),
    );
    world.expect.that(
      "A completed its reconcile",
      () => world.run.syncStateOf("A")?.coldStart === null,
    );
    world.expect.that("A records a placeholder for the large file", (truth) =>
      itemsOf(truth, "A", "placeholder").some((item) => item.path === BIG),
    );
    world.expect.wire("A did not download it", () => !downloaded(wire, "A", BIG_CONTENT));
    world.expect.deviceFile("A", BIG).toBeAbsent();
    world.expect.wire("A offered no content for it", () =>
      offersOf(wire, "A").every(
        (offer) => offer.path !== BIG && offer.content.hash !== contentHash(BIG_CONTENT),
      ),
    );
    world.expect.serverFile(BIG).toHold(BIG_CONTENT);
  },
);

scenario(
  "SP-262",
  "with only its queue store lost, A restarts into a reconcile, offers C2 and sends no delete",
  (world) => {
    // A's edit to C2 is queued while the server is down, so it is never acknowledged.
    world.server.crash();
    world.deviceA.edit(F, C2);
    world.settle();
    world.expect.queue("A").toHaveLength(1);
    const kept = world.run.syncStateOf("A");
    world.loseDeviceStorePart("A", "queue");
    world.expect.queue("A").toHaveLength(0);
    world.expect.that("A's counter and cursor remain in its store", () => {
      const now = world.run.syncStateOf("A");
      return (
        kept !== null &&
        now !== null &&
        now.counter === kept.counter &&
        now.cursor?.seq === 100n &&
        now.cursor.seq === kept.cursor?.seq
      );
    });
    world.expect.deviceFile("A", F).toHold(C2);
    world.server.restart();
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settle();
    const wire = world.run.wire.slice(from);

    world.expect.wire(
      "A's first request after the restart begins a cold-start reconcile",
      () => sequencedOf(wire, "A")[0]?.kind === "cold-start-begin",
    );
    world.expect.wire("A offered C2 at notes/a.md", () =>
      offersOf(wire, "A").some(
        (offer) => offer.path === F && offer.content.hash === contentHash(C2),
      ),
    );
    world.expect.wire("A sent no delete or move", () =>
      sequencedOf(wire, "A").every((request) =>
        pushOperations(request).every(
          (operation) =>
            operation.kind !== "delete" &&
            operation.kind !== "move" &&
            operation.kind !== "folder-move",
        ),
      ),
    );
    world.expect.that("no delete was committed", (truth) => deletesIn(truth) === 0);
    world.expect.that("C2 is live on the server", (truth) => liveHolding(truth, C2).length > 0);
  },
);

scenario(
  "SP-312",
  "a queued revert to retained C1 of a deleted F, offered after cursor-expired, is a new file",
  (world) => {
    world.deviceB.edit(F, C2);
    world.settle();
    world.expect.deviceFile("A", F).toHold(C2);
    const from = queuedRevertPastRetention(world, C1, () => world.deviceB.remove(F));
    const wire = world.run.wire.slice(from);
    const rejection = firstRejection(wire, "A", "cursor-expired");
    const result = offerOutcome(wire, "A", F, C1);

    world.expect.wire("A was rejected with cursor-expired", () => rejection !== undefined);
    world.expect.that(
      "F was deleted on the server and C1 is still retained",
      (truth) =>
        latestOf(truth, BASELINE_FILE)?.state === "deleted" &&
        truth.server.blobs.some((blob) => blob.contentHash === contentHash(C1) && blob.readable),
    );
    world.expect.wire("A offered C1 at notes/a.md, marked as from a queued operation", () =>
      offersSentAt(wire, "A").some(
        ({ index, offer }) =>
          rejection !== undefined &&
          index > rejection.index &&
          offer.path === F &&
          offer.content.hash === contentHash(C1) &&
          offer.fromQueuedOperation,
      ),
    );
    world.expect.wire("the offer is committed", () => result?.outcome === "committed");
    world.expect.that("a new file holding C1 exists at notes/a.md", (truth) => {
      const made = liveAt(truth, F);
      return (
        made !== undefined &&
        made.file !== BASELINE_FILE &&
        made.contentHash === contentHash(C1) &&
        latestOf(truth, BASELINE_FILE)?.state === "deleted"
      );
    });
    expectConverged(world);
  },
);

scenario(
  "SP-291",
  "a push while A's reconcile is open, before any pull is accepted, is cold-start-violation",
  (world) => {
    // A2 is a copy of A, holding A's token and lineage L1, so a push can reach the server for A's
    // device record while A's own reconcile is open. A2 syncs first, so A's next counter is taken
    // and A begins a reconcile, which issues L2. A's manifest read is held, so the reconcile stays
    // open with no pull, and A2's push is rewritten on the wire to carry L2 as issued.
    world.cloneDevice("A", "A2");
    world.settle();
    // A2 sends a request A never sent, so A's next counter is a regressed one, not a duplicate.
    // A is down meanwhile, so its next request is the one it sends on restarting.
    world.deviceA.crash();
    world.device("A2").create("notes/a2.md", C3);
    world.settle();
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "manifest" },
      { kind: "delay", byMs: HELD_MS },
    );
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settleUntil(responseArrived("A", "cold-start-begun"));
    const begun = servedAt(world.run.wire.slice(from), "A", "cold-start-begun")[0]?.record.response;
    const l2 = begun?.kind === "cold-start-begun" ? begun.lineage : undefined;
    world.network.fault(
      { channel: "request", from: "A2", to: "server", kind: "push" },
      {
        kind: "rewrite",
        set: [
          { path: ["nonce", "lineage", "lineage"], value: l2?.lineage ?? "" },
          { path: ["nonce", "lineage", "tag"], value: l2?.tag ?? "" },
        ],
      },
    );
    const head = world.run.head();
    const journal = world.truth().server.journal.length;
    const pushedFrom = world.run.wire.length;
    world.device("A2").edit(F, C2);
    world.settleUntil(responseSent("A2", "rejection"));
    const wire = world.run.wire.slice(pushedFrom);
    const push = sentBy(wire, "A2", "push")[0]?.record.request;
    const operations = pushOperations(push);

    world.expect.wire(
      "A sent cold-start begin and was answered with lineage L2",
      () =>
        sentBy(world.run.wire.slice(from), "A", "cold-start-begin").length > 0 && l2 !== undefined,
    );
    world.expect.wire(
      "no pull of A's has been accepted since the begin",
      () => servedAt(world.run.wire.slice(from), "A", "pull-page").length === 0,
    );
    world.expect.that("the server holds A's reconcile open in L2", () => {
      const record = deviceRecord(world, "A");
      return record?.reconcileOpen === true && record.currentLineage === l2?.lineage;
    });
    world.expect.wire(
      "the push for A's device record is rejected with cold-start-violation",
      () =>
        push !== undefined &&
        "nonce" in push &&
        rejectionCode(answerTo(wire, "A2", push.nonce.counter)) === "cold-start-violation",
    );
    world.expect.head().toBe(head);
    world.expect.journal().toHaveLength(journal);
    for (const operation of operations) world.expect.noOutcome(operation.operationId);
    world.expect.serverFile(F).toHold(C1);
    // A2's lineage is now superseded; the user pairs it again so the run can settle.
    world.device("A2").crash();
    world.pairAgain("A2");
    world.device("A2").restart();
    world.settle();
  },
  { world: { spares: ["A2"] } },
);

scenario(
  "SP-292",
  "an edit queued during a reconcile that crashed before its pull waits for that pull after restart",
  (world) => {
    // A has a new file to offer, and the offer is held, so the user's edit of F lands during the
    // reconcile.
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "offer" },
      { kind: "delay", byMs: HELD_MS },
    );
    world.wipeDevice("A");
    world.deviceA.changeUnseen("notes/new.md", C3);
    world.deviceA.restart();
    world.settleUntil(requestSent("A", "offer"));
    world.deviceA.edit(F, C2);
    world.settleUntil(requestSent("A", "pull"));
    world.deviceA.crash();
    const state = world.run.syncStateOf("A");
    const snapshot = arrivalsAt(world.run.wire, "A", "manifest-page").at(-1)?.record.response;
    const snapshotSeq = snapshot?.kind === "manifest-page" ? snapshot.snapshot.seq : undefined;

    world.expect.that(
      "A finished its reconcile and had not pulled: its first pull is pending",
      () => state !== null && state.coldStart === null && state.firstPullPending === true,
    );
    world.expect.that("the edit O1 holding C2 is queued", (truth) =>
      deviceIn(truth, "A").queue.some((item) => item.contentHash === contentHash(C2)),
    );
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settle();
    const wire = world.run.wire.slice(from);
    const first = sequencedOf(wire, "A")[0];
    const pageArrived = arrivalsAt(wire, "A", "pull-page")[0];
    const pushedAt = sentBy(wire, "A", "push").find(({ record }) =>
      pushOperations(record.request).some(
        (operation) => "content" in operation && operation.content.hash === contentHash(C2),
      ),
    );

    world.expect.wire(
      "A's first sequenced request after restarting is the pull from the snapshot cursor",
      () =>
        first?.kind === "pull" &&
        snapshotSeq !== undefined &&
        (first as PullRequest).cursor?.seq === snapshotSeq,
    );
    world.expect.wire(
      "O1 is sent only after that pull is accepted",
      () =>
        pageArrived !== undefined && pushedAt !== undefined && pushedAt.index > pageArrived.index,
    );
    world.expect.that("C2 reaches the server", (truth) => liveHolding(truth, C2).length === 1);
    expectConverged(world);
  },
);

/** B creates this many files, so A's manifest has a second page (100 files per page). */
const MANY = 100;

function createMany(world: World): void {
  for (let n = 1; n <= MANY; n += 1) {
    world.deviceB.create(`m/file-${String(n).padStart(3, "0")}.md`, `many ${n}`);
  }
  world.settle();
}

/** The live file the manifest lists last: the one with the greatest file ID. */
function listedLast(truth: TrueState): TrueRevision | undefined {
  return [...liveFiles(truth)]
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .at(-1);
}

scenario(
  "SP-293",
  "a file moved after manifest page 1 is listed once at its snapshot path, and A ends at the new path",
  (world) => {
    const A_PATH = "a.md" as VaultPath;
    createMany(world);
    const snapshotHead = world.run.head();
    const x = listedLast(world.truth());
    const xContent =
      x === undefined
        ? undefined
        : deviceIn(world.truth(), "B").files.find((file) => file.path === x.path)?.contentHash;
    // A's second manifest read is held, so the move commits after page 1.
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "manifest", nth: 2 },
      { kind: "delay", byMs: HELD_MS },
    );
    world.wipeDevice("A");
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settleUntil(responseArrived("A", "manifest-page"));
    const firstPage = manifestFiles(world.run.wire.slice(from), "A");
    world.deviceB.move(x?.path ?? "missing", A_PATH);
    world.settleUntil({ kind: "journal-head", seq: snapshotHead + 1n });
    world.settle();
    const wire = world.run.wire.slice(from);
    const pages = arrivalsAt(wire, "A", "manifest-page").map(
      ({ record }) => record.response as ManifestPage,
    );
    const listings = manifestFiles(wire, "A").filter((file) => file.file === x?.file);
    const pull = sentBy(wire, "A", "pull")[0]?.record.request as PullRequest | undefined;

    world.expect.wire(
      `A read page 1 at snapshot ${snapshotHead}, and X was not on it`,
      () =>
        pages[0]?.snapshot.seq === snapshotHead &&
        x !== undefined &&
        firstPage.every((file) => file.file !== x.file),
    );
    world.expect.that(`X was moved at ${snapshotHead + 1n}`, (truth) => {
      const latest = x === undefined ? undefined : latestOf(truth, x.file);
      return latest?.path === A_PATH && latest.seq === snapshotHead + 1n;
    });
    world.expect.wire(
      "every page describes the same snapshot",
      () => pages.length >= 2 && pages.every((page) => page.snapshot.seq === snapshotHead),
    );
    world.expect.wire(
      "the manifest lists X exactly once, at its old path",
      () => listings.length === 1 && listings[0]?.path === x?.path,
    );
    world.expect.wire(`A pulls from ${snapshotHead}`, () => pull?.cursor?.seq === snapshotHead);
    world.expect.that("A ends with X at a.md only", (truth) => {
      const files = deviceIn(truth, "A").files;
      return (
        x !== undefined &&
        files.some((file) => file.path === A_PATH && file.contentHash === xContent) &&
        files.every((file) => file.path !== x.path)
      );
    });
    expectConverged(world);
  },
);

scenario(
  "SP-294",
  "a manifest snapshot the server can no longer serve is snapshot-expired, A keeps its files and reads again",
  (world) => {
    createMany(world);
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "manifest", nth: 2 },
      { kind: "delay", byMs: HELD_MS },
    );
    world.wipeDevice("A");
    const held = deviceIn(world.truth(), "A").files.length;
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settleUntil(responseArrived("A", "manifest-page"));
    world.deviceB.create("late.md", C2);
    const late = world.run.head() + 1n;
    world.settleUntil({ kind: "journal-head", seq: late });
    // The server can no longer serve snapshots below the new head.
    world.run.apply({
      kind: "seed",
      target: { double: "server-store" },
      method: "expireSnapshotsBelow",
      args: [SCRIPTED_VAULT, late as Seq],
    });
    world.settle();
    const wire = world.run.wire.slice(from);
    const expired = servedAt(wire, "A", "snapshot-expired")[0];
    const manifests = sentBy(wire, "A", "manifest");

    world.expect.wire("A's request for the next page carried a page token", () =>
      manifests.some(
        ({ index, record }) =>
          expired !== undefined &&
          index < expired.index &&
          (record.request as { pageToken?: string | null }).pageToken !== null,
      ),
    );
    world.expect.wire("the server said the snapshot has expired", () => expired !== undefined);
    world.expect.that(
      "A kept every local file",
      (truth) =>
        deviceIn(truth, "A").removals.length === 0 && deviceIn(truth, "A").files.length >= held,
    );
    world.expect.wire("A began the reconcile again, reading the manifest from its first page", () =>
      manifests.some(
        ({ index, record }) =>
          expired !== undefined &&
          index > expired.index &&
          (record.request as { pageToken?: string | null }).pageToken === null,
      ),
    );
    world.expect.that(
      "A completed its reconcile",
      () => world.run.syncStateOf("A")?.coldStart === null,
    );
    expectConverged(world);
  },
);

// T212: identity, epoch and restore edge cases.

const G = "notes/g.md" as VaultPath;
const G_CONTENT = "content of g";

/** B creates G, committed at 101, so a restore to 100 loses a state the server served. */
function serveG(world: World): void {
  world.deviceB.create(G, G_CONTENT);
  world.settle();
}

/** The device's position at sequence 0 in this epoch, as the server would issue it. */
function genesisCursorOf(world: World, device: DeviceId, epoch: EpochId = E1) {
  return signPosition(
    world.run.cryptoPort,
    { vault: SCRIPTED_VAULT, device },
    epoch,
    0n as Seq,
    genesis(SCRIPTED_VAULT),
  );
}

/** A's next pull carries its valid earlier cursor at 0, so A is rejected and reconciles (SP-118). */
function reconcileViaEarlierCursor(world: World): void {
  const earlier = genesisCursorOf(world, "A");
  world.network.fault(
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
  world.deviceA.resumeSync();
  world.settle();
}

/** The lineage a cold-start begin names: its prior lineage, or its nonce lineage. */
function namedLineage(request: Request | undefined): LineageId | null {
  if (request?.kind !== "cold-start-begin") return null;
  return (request.priorLineage ?? request.nonce.lineage)?.lineage ?? null;
}

function baselineLineage(world: World, device: DeviceId): LineageId | undefined {
  return world.baseline?.lineages.get(device);
}

/** Runs until the device's request is rejected and the device has acted on it. */
function untilRejected(world: World, device: DeviceId): void {
  world.settleUntil(responseArrived(device, "rejection"));
  world.advance(REACT_MS);
}

scenario(
  "SP-230",
  "after a restore from a backup naming L1, a begin naming L2 gets a new lineage, not identity-conflict",
  (world) => {
    const l1 = baselineLineage(world, "A");
    serveG(world);
    const reconciled = world.run.wire.length;
    reconcileViaEarlierCursor(world);
    const l2 = lineagesIssued(world.run.wire.slice(reconciled), "A")[0];
    world.restoreServer(100n as Seq, "kept");
    world.server.restart();
    world.expect.that(
      "the restored server records A's lineage as L1 and has no record of L2",
      () =>
        lineagesOn(world, "A").some((record) => record.lineage === l1) &&
        lineagesOn(world, "A").every((record) => record.lineage !== l2),
    );
    world.deviceA.resumeSync();
    untilRejected(world, "A");
    world.owner.decide("confirm-device-list");
    world.advance(REACT_MS);
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settle();
    const wire = world.run.wire.slice(from);
    const begin = sequencedOf(wire, "A").find((request) => request.kind === "cold-start-begin");
    const issued = lineagesIssued(wire, "A")[0];

    world.expect.that(
      "the epoch is now E2 and the device list is confirmed",
      () => meta(world).currentEpoch !== E1 && meta(world).devicesSuspendedSince === null,
    );
    world.expect.wire(
      "A sends cold-start begin naming L2",
      () => l2 !== undefined && l2 !== l1 && namedLineage(begin) === l2,
    );
    world.expect.wire(
      "the server issues a new lineage",
      () =>
        issued !== undefined &&
        issued !== l1 &&
        issued !== l2 &&
        answerTo(wire, "A", begin?.nonce.counter)?.kind === "cold-start-begun",
    );
    world.expect.wire(
      "no identity-conflict is returned to A",
      () => rejectedWith(wire, "A", "identity-conflict").length === 0,
    );
    world.expect.deviceFile("A", G).toHold(G_CONTENT);
  },
);

scenario(
  "SP-231",
  "an authentic lineage the restored server has no record of is cursor-outside-history and holds sync",
  (world) => {
    serveG(world);
    const reconciled = world.run.wire.length;
    reconcileViaEarlierCursor(world);
    const l2 = lineagesIssued(world.run.wire.slice(reconciled), "A")[0];
    world.restoreServer(100n as Seq, "lost");
    world.server.restart();
    world.settleUntil({ kind: "node-up", node: "server" });
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    const wire = world.run.wire.slice(from);
    const pull = sequencedOf(wire, "A")[0];

    world.expect.that(
      "the epoch is unchanged, and the server has no record of L2",
      () =>
        meta(world).currentEpoch === E1 &&
        l2 !== undefined &&
        lineagesOn(world, "A").every((record) => record.lineage !== l2),
    );
    world.expect.wire(
      "A's pull carries L2",
      () => pull?.kind === "pull" && pull.nonce.lineage?.lineage === l2,
    );
    world.expect.wire(
      "the pull is rejected with cursor-outside-history",
      () => rejectionCode(answerTo(wire, "A", pull?.nonce.counter)) === "cursor-outside-history",
    );
    world.expect.ownerAlerted("restore-suspected");
    world.expect.that(
      "sync hold restore-suspected has begun",
      () => holdReason(world) === "restore-suspected",
    );
  },
);

scenario(
  "SP-232",
  "an authentic epoch the restored server has no record of holds sync once, and A then reconciles",
  (world) => {
    // A comes to hold E5: G is served at 101, the server comes back at 100 behind the evidence and
    // assigns E5, and A reconciles under it.
    serveG(world);
    world.restoreServer(100n as Seq, "kept");
    world.server.restart();
    world.owner.decide("confirm-device-list");
    world.deviceA.resumeSync();
    world.settle();
    const e5 = world.run.syncStateOf("A")?.epoch?.epoch;
    // The server is then restored to its state at 101, from before E5 existed, with the evidence lost.
    world.restoreServer(101n as Seq, "lost");
    world.server.restart();
    world.settleUntil({ kind: "node-up", node: "server" });
    world.expect.that(
      "A holds an authentic epoch E5 the restored server has no record of",
      () =>
        e5 !== undefined &&
        e5 !== E1 &&
        meta(world).currentEpoch === E1 &&
        epochRecords(world).every((record) => record.epoch !== e5),
    );
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    untilRejected(world, "A");
    world.expect.wire("A's request carrying E5 begins the hold", () => {
      const first = sequencedOf(world.run.wire.slice(from), "A")[0];
      return (
        first?.epoch?.epoch === e5 &&
        rejectionCode(answerTo(world.run.wire.slice(from), "A", first?.nonce.counter)) ===
          "cursor-outside-history"
      );
    });
    world.expect.that(
      "sync hold restore-suspected has begun",
      () => holdReason(world) === "restore-suspected",
    );
    world.owner.decide("confirm-restore");
    world.advance(REACT_MS);
    const confirmed = world.run.wire.length;
    const e6 = meta(world).currentEpoch;

    world.expect.that("a new epoch is assigned", () => e6 !== E1 && e6 !== e5);
    world.expect.that("E5 is recorded as an earlier epoch", () =>
      epochRecords(world).some((record) => record.epoch === e5 && record.status === "earlier"),
    );
    world.settleUntil(responseArrived("A", "rejection"));
    world.advance(REACT_MS);
    const suspended = world.run.wire.slice(confirmed);
    const next = sequencedOf(suspended, "A")[0];
    world.expect.wire(
      "A's next request is a cold-start begin carrying E5, answered device-suspended",
      () =>
        next?.kind === "cold-start-begin" &&
        next.epoch?.epoch === e5 &&
        rejectionCode(answerTo(suspended, "A", next.nonce.counter)) === "device-suspended",
    );
    world.expect.wire("every request until the device list is confirmed is device-suspended", () =>
      servedAt(suspended, "A").every(
        ({ record }) => rejectionCode(record.response) === "device-suspended",
      ),
    );
    world.owner.decide("confirm-device-list");
    world.settle();
    const after = world.run.wire.slice(confirmed);
    const begins = sequencedOf(after, "A").filter((request) => request.kind === "cold-start-begin");

    world.expect.wire("the begin carrying E5 is then accepted", () =>
      begins.some(
        (request) =>
          request.epoch?.epoch === e5 &&
          answerTo(after, "A", request.nonce.counter)?.kind === "cold-start-begun",
      ),
    );
    world.expect.that(
      "A completes its reconcile under the new epoch",
      () =>
        world.run.syncStateOf("A")?.coldStart === null &&
        world.run.syncStateOf("A")?.epoch?.epoch === e6,
    );
    world.expect.wire(
      "no second hold: no request of A was rejected cursor-outside-history again",
      () => rejectedWith(after, "A", "cursor-outside-history").length === 0,
    );
    world.expect.that("no hold is active", () => holdReason(world) === null);
  },
);

scenario(
  "SP-233",
  "a cursor below the floor with a seen position ahead of the head is cursor-outside-history",
  (world) => {
    // As SP-162: A's cursor is 100, A was acknowledged at 102, and the server comes back at 101.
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
    world.restoreServer(101n as Seq, "lost");
    world.server.restart();
    world.settleUntil({ kind: "node-up", node: "server" });
    // Retention has moved the floor past A's cursor.
    world.server.runRetention(101n);
    world.settleUntil(responseArrived("A", "rejection"));
    const pull = sequencedOf(world.run.wire, "A").at(-1);

    world.expect.wire(
      "A's pull carries cursor 100 and seen position 102",
      () => pull?.kind === "pull" && pull.cursor?.seq === 100n && pull.seen?.seq === 102n,
    );
    world.expect.that(
      "the head is 101 and the retention floor is above A's cursor",
      () => world.run.head() === 101n && retentionFloor(world) > 100n,
    );
    world.expect.wire(
      "the pull is rejected with cursor-outside-history, not cursor-expired",
      () =>
        rejectionCode(answerTo(world.run.wire, "A", pull?.nonce.counter)) ===
        "cursor-outside-history",
    );
  },
);

scenario(
  "SP-234",
  "a position issued under a lost secret is epoch-mismatch, and A starts a cold-start reconcile",
  (world) => {
    newEpochAfter(world);
    world.settleUntil({ kind: "node-up", node: "server" });
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    const pull = sequencedOf(world.run.wire.slice(from), "A")[0];

    world.expect.that(
      "the server generated a new epoch for its new secret",
      () => meta(world).currentEpoch !== E1,
    );
    world.expect.wire(
      "A's request carries a position issued under the old secret",
      () => pull?.kind === "pull" && pull.cursor?.epoch === E1,
    );
    world.expect.wire(
      "the request is rejected with epoch-mismatch",
      () =>
        rejectionCode(answerTo(world.run.wire.slice(from), "A", pull?.nonce.counter)) ===
        "epoch-mismatch",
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
  "SP-275",
  "after a replaced secret, A's begin carrying its old lineage and epoch gets a new lineage",
  (world) => {
    const held = world.run.syncStateOf("A");
    const l1 = held?.lineage?.lineage;
    // The user creates a file while the server is down, so A's reconcile has something to offer.
    newEpochAfter(world, () => world.deviceA.create("notes/new.md", C2));
    world.settleUntil({ kind: "node-up", node: "server" });
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settle();
    const wire = world.run.wire.slice(from);
    const begin = sentBy(wire, "A", "cold-start-begin")[0]?.record.request;
    const issued = lineagesIssued(wire, "A");

    world.expect.that(
      "A held a lineage L1, an epoch, a cursor and a seen position issued under the old secret",
      () =>
        l1 !== undefined &&
        held?.epoch?.epoch === E1 &&
        held.cursor?.epoch === E1 &&
        held.seen?.epoch === E1 &&
        meta(world).currentEpoch !== E1,
    );
    world.expect.wire(
      "A's cold-start begin carries L1 and the epoch it holds, and no cursor or seen position",
      () =>
        begin?.kind === "cold-start-begin" &&
        begin.priorLineage?.lineage === l1 &&
        begin.nonce.lineage?.lineage === l1 &&
        begin.epoch?.epoch === E1 &&
        begin.cursor === null &&
        begin.seen === null,
    );
    world.expect.wire(
      "the server issues a new lineage",
      () => issued.length === 1 && issued[0] !== l1,
    );
    world.expect.wire("the server serves A's manifest and offer requests", () => {
      const asked = sequencedOf(wire, "A").filter(
        (request) => request.kind === "manifest" || request.kind === "offer",
      );
      return (
        asked.some((request) => request.kind === "manifest") &&
        asked.some((request) => request.kind === "offer") &&
        asked.every((request) => {
          const answer = answerTo(wire, "A", request.nonce.counter);
          return answer?.kind === (request.kind === "manifest" ? "manifest-page" : "offer-result");
        })
      );
    });
    world.expect.that(
      "A completes its reconcile",
      () =>
        world.run.syncStateOf("A")?.coldStart === null &&
        sequencedOf(wire, "A").some((request) => request.kind === "pull"),
    );
  },
);

scenario(
  "SP-235",
  "identity-conflict for an unverified seen position: A keeps its files, reconciles naming no lineage",
  (world) => {
    // A seen position at 150 that the server never issued: no entry is at 150, and its tag is not
    // one the server's secret makes.
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "pull" },
      {
        kind: "rewrite",
        set: [
          { path: ["seen", "seq"], value: "150" },
          { path: ["seen", "tag"], value: "A".repeat(43) },
        ],
      },
    );
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settle();
    const wire = world.run.wire.slice(from);
    const rejection = firstRejection(wire, "A", "identity-conflict");
    const begin = sentBy(wire, "A", "cold-start-begin")[0];

    world.expect.wire(
      "A receives identity-conflict with reason unverified-value",
      () => (rejection?.record.response as Rejection | undefined)?.reason === "unverified-value",
    );
    world.expect.wire("A then runs a cold-start reconcile naming no lineage", () => {
      const request = begin?.record.request;
      return (
        rejection !== undefined &&
        begin !== undefined &&
        begin.index > rejection.index &&
        request?.kind === "cold-start-begin" &&
        request.priorLineage === null &&
        request.nonce.lineage === null
      );
    });
    world.expect.ownerAlerted("unverified-value");
    world.expect.that("A keeps its files", (truth) => deviceIn(truth, "A").removals.length === 0);
    world.expect.deviceFile("A", F).toHold(C1);
  },
);

scenario(
  "SP-236",
  "a begin naming no lineage replaces A's L1, alerts the owner naming A, and L1 is then identity-conflict",
  (world) => {
    const l1 = baselineLineage(world, "A");
    world.saveDeviceStore("A", "in L1");
    const from = loseState(world, "A");
    const wire = world.run.wire.slice(from);
    const begin = sentBy(wire, "A", "cold-start-begin")[0]?.record.request;
    const issued = lineagesIssued(wire, "A")[0];

    world.expect.wire(
      "the begin for A's device record names no lineage",
      () =>
        begin?.kind === "cold-start-begin" &&
        begin.priorLineage === null &&
        begin.nonce.lineage === null,
    );
    world.expect.that(
      "a new lineage is issued and is A's current lineage",
      () =>
        issued !== undefined &&
        issued !== l1 &&
        deviceRecord(world, "A")?.currentLineage === issued,
    );
    world.expect.that("the owner is alerted with the device named", () =>
      world.run
        .ownerAlerts()
        .some((alert) => alert.kind === "lineage-replaced" && alert.device === "A"),
    );
    // A comes back holding L1.
    world.deviceA.crash();
    world.restoreDeviceStore("A", "in L1");
    const later = world.run.wire.length;
    world.deviceA.restart();
    untilRejected(world, "A");
    const request = sequencedOf(world.run.wire.slice(later), "A")[0];
    world.expect.wire(
      "a later request in L1 is rejected with identity-conflict",
      () =>
        request?.nonce.lineage?.lineage === l1 &&
        rejectionCode(answerTo(world.run.wire.slice(later), "A", request?.nonce.counter)) ===
          "identity-conflict",
    );
    world.deviceA.crash();
    world.pairAgain("A");
    world.deviceA.restart();
    world.settle();
  },
);

scenario(
  "SP-237",
  "a newly paired device's first cold-start begin is issued a lineage and raises no replacement alert",
  (world) => {
    world.startDevice("N");
    world.settle();
    const begin = sentBy(world.run.wire, "N", "cold-start-begin")[0]?.record.request;
    const issued = lineagesIssued(world.run.wire, "N")[0];

    world.expect.wire(
      "N's first request is a cold-start begin naming no lineage",
      () =>
        sequencedOf(world.run.wire, "N")[0]?.kind === "cold-start-begin" &&
        begin?.kind === "cold-start-begin" &&
        begin.priorLineage === null &&
        begin.nonce.lineage === null,
    );
    world.expect.that(
      "a lineage is issued and recorded as N's only lineage",
      () =>
        issued !== undefined &&
        deviceRecord(world, "N")?.currentLineage === issued &&
        lineagesOn(world, "N").length === 1,
    );
    world.expect.that("no replacement alert is raised", () =>
      world.run.ownerAlerts().every((alert) => alert.kind !== "lineage-replaced"),
    );
    world.expect.deviceFile("N", F).toHold(C1);
  },
  { world: { spares: ["N"] } },
);

/**
 * A's edit C2 is committed at 101 and pulled by B. The server comes back from its copy at 100 with
 * the evidence restored too, so only A's history check notices (us06-b `restoreBeforeC2`).
 */
function restoreBeforeC2(world: World): void {
  world.deviceA.edit(F, C2);
  world.settle();
  world.server.crash();
  world.server.restoreOlderState(100n as Seq, false);
  world.server.restart();
}

scenario(
  "SP-276",
  "after a confirmed restore, a pull carrying E2 and an E1 position is epoch-mismatch with no hold",
  (world) => {
    restoreBeforeC2(world);
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    world.owner.decide("confirm-restore");
    world.advance(REACT_MS);
    world.owner.decide("confirm-device-list");
    world.settle();
    const e2 = meta(world).currentEpoch;
    // A's next pull names its authentic position at 0 issued under E1.
    const p = genesisCursorOf(world, "A", E1);
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "pull" },
      {
        kind: "rewrite",
        set: [
          { path: ["cursor", "seq"], value: p.seq.toString() },
          { path: ["cursor", "check"], value: p.check },
          { path: ["cursor", "epoch"], value: p.epoch },
          { path: ["cursor", "tag"], value: p.tag },
        ],
      },
    );
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    const pull = sequencedOf(world.run.wire.slice(from), "A")[0];

    world.expect.that(
      "a restore was confirmed and the epoch is E2",
      () =>
        e2 !== E1 &&
        epochRecords(world).some(
          (record) => record.epoch === e2 && record.cause === "restore-confirmed",
        ),
    );
    world.expect.wire(
      "A's pull carries E2",
      () => pull?.kind === "pull" && pull.epoch?.epoch === e2,
    );
    world.expect.wire(
      "the pull is rejected with epoch-mismatch",
      () =>
        rejectionCode(answerTo(world.run.wire.slice(from), "A", pull?.nonce.counter)) ===
        "epoch-mismatch",
    );
    world.expect.that("no sync hold begins", () => holdReason(world) === null);
    const pushed = world.run.wire.length;
    world.deviceB.edit(F, C3);
    world.settle();
    const edit = sentBy(world.run.wire.slice(pushed), "B", "push")
      .flatMap(({ record }) => pushOperations(record.request))
      .find((operation) => operation.kind === "edit");
    world.expect.outcome(edit?.operationId ?? "missing edit", "committed");
  },
);

scenario(
  "SP-277",
  "a lineage sent just before a server crash is valid after the restart, with no hold",
  (world) => {
    world.wipeDevice("A");
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settleUntil(responseSent("A", "cold-start-begun"));
    world.server.crash("deliver");
    world.server.restart();
    world.settle();
    const wire = world.run.wire.slice(from);
    const l2 = lineagesIssued(wire, "A")[0];
    const pulls = sequencedOf(wire, "A").filter((request) => request.kind === "pull");

    world.expect.wire("the server sent A lineage L2 before it crashed", () => l2 !== undefined);
    world.expect.wire("after the restart A sends a pull in L2", () =>
      pulls.some((pull) => pull.nonce.lineage?.lineage === l2),
    );
    world.expect.wire(
      "no request of A's is rejected with cursor-outside-history",
      () => rejectedWith(wire, "A", "cursor-outside-history").length === 0,
    );
    world.expect.that("no sync hold begins", () => holdReason(world) === null);
    world.expect.deviceFile("A", F).toHold(C1);
  },
);

scenario(
  "SP-304",
  "a cursor at a sequence reissued with another history check is cursor-outside-history, and no delete follows",
  (world) => {
    const H = "notes/h.md" as VaultPath;
    serveG(world);
    const cursor = world.run.syncStateOf("A")?.cursor;
    world.deviceA.crash();
    world.deviceB.crash();
    world.restoreServer(100n as Seq, "lost");
    world.server.restart();
    world.settleUntil({ kind: "node-up", node: "server" });
    world.serverOriginChange(
      { origin: "web", action: "create", vault: SCRIPTED_VAULT, path: H, base: null },
      { content: new TextEncoder().encode("content h") },
    );
    world.settle();
    const vault = world.run.serverStore.snapshotDurable().tables.vaults.get(SCRIPTED_VAULT);
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settleUntil(responseArrived("A", "rejection"));
    const wire = world.run.wire.slice(from);
    const pull = sequencedOf(wire, "A")[0];

    world.expect.that(
      "A held position 101, and the restored server committed a new entry at 101",
      () => cursor?.seq === 101n && vault?.head === 101n,
    );
    world.expect.that(
      "the new entry carries a different history check, in the same epoch",
      () => meta(world).currentEpoch === E1 && vault?.headCheck !== cursor?.check,
    );
    world.expect.wire(
      "A's pull carries cursor 101 and is rejected with cursor-outside-history",
      () =>
        pull?.kind === "pull" &&
        pull.cursor?.seq === 101n &&
        rejectionCode(answerTo(wire, "A", pull.nonce.counter)) === "cursor-outside-history",
    );
    world.expect.wire(
      "A receives no entries",
      () => arrivalsAt(wire, "A", "pull-page").length === 0,
    );
    world.expect.deviceFile("A", H).toBeAbsent();
    world.owner.decide("confirm-restore");
    world.advance(REACT_MS);
    world.owner.decide("confirm-device-list");
    // A was refused while its token was suspended; it syncs again once the network returns.
    world.deviceA.resumeSync();
    world.settle();
    world.expect.wire(
      "A's cold-start reconcile ran after the confirmation",
      () => arrivalsAt(world.run.wire.slice(from), "A", "cold-start-begun").length > 0,
    );
    world.expect.that(
      "the reconcile creates no delete",
      (truth) => deletesIn(truth) === 0 && deviceIn(truth, "A").removals.length === 0,
    );
  },
  {
    world: {
      faults: { registrations: [restartGapCollideFault()], enabled: ["restart-gap-collide"] },
    },
  },
);

scenario(
  "SP-306",
  "an acknowledged edit lost to an undetected restore is cursor-outside-history, kept on A, and back after confirmation",
  (world) => {
    world.deviceA.edit(F, C2);
    // The server first asks for C2's content, then commits the edit. A records the result and
    // crashes as its next pull leaves, so that pull never reaches the server.
    world.settleUntil(responseArrived("A", "push-result", 2));
    world.settleUntil(requestSent("A", "pull"));
    world.deviceA.crash();
    const cursor = world.run.cursorOf("A");
    const seen = world.run.syncStateOf("A")?.seen?.seq;
    const acknowledgedAt = world.run.head();
    world.server.crash();
    world.server.restoreOlderState(100n as Seq, false);
    world.server.restart();
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settleUntil(responseArrived("A", "rejection"));
    const pull = sequencedOf(world.run.wire.slice(from), "A")[0];

    world.expect.acknowledged("O1");
    world.expect.that(
      "A's edit was acknowledged at 101, and A had not pulled since",
      () => acknowledgedAt === 101n && seen === 101n && cursor === 100n,
    );
    world.expect.that(
      "the server came back at head 100 with the epoch unchanged",
      () => world.run.head() === 100n && meta(world).currentEpoch === E1,
    );
    world.expect.wire(
      "A's pull is rejected with cursor-outside-history",
      () =>
        pull?.kind === "pull" &&
        rejectionCode(answerTo(world.run.wire.slice(from), "A", pull.nonce.counter)) ===
          "cursor-outside-history",
    );
    world.expect.deviceFile("A", F).toHold(C2);
    world.owner.decide("confirm-restore");
    world.advance(REACT_MS);
    world.owner.decide("confirm-device-list");
    world.deviceA.resumeSync();
    world.settle();
    world.expect.that(
      "C2 is reachable on the server",
      (truth) => liveHolding(truth, C2).length >= 1,
    );
  },
);

const OTHER_CHECK = genesis(SCRIPTED_VAULT) as HistoryCheck;

scenario(
  "SP-307",
  "a page whose start or stated head contradicts B's durable state is not applied, and B reconciles",
  (world) => {
    const rewrites: readonly (readonly [string, FieldRewrite])[] = [
      [
        "start at 100 with a different history check",
        { path: ["start", "check"], value: OTHER_CHECK },
      ],
      ["head below B's seen position", { path: ["head", "seq"], value: "50" }],
    ];
    for (const [name, rewrite] of rewrites) {
      world.part(name, (part) => {
        // B is down while A's C2 is committed at 101, so B's cursor stays at 100.
        part.deviceB.crash();
        part.deviceA.edit(F, C2);
        part.settle();
        part.expect.cursor("B").toBe(100n);
        part.network.fault(
          { channel: "response", from: "server", to: "B", kind: "pull-page" },
          { kind: "rewrite", set: [rewrite] },
        );
        const from = part.run.wire.length;
        part.deviceB.restart();
        part.settleUntil(responseArrived("B", "pull-page"));
        const wire = part.run.wire.slice(from);
        const page = servedAt(wire, "B", "pull-page")[0]?.record.response as PullPage | undefined;
        const pull = sequencedOf(wire, "B")[0] as PullRequest | undefined;

        part.expect.wire(
          "the response answers B's outstanding pull from 100, starting at 100",
          () =>
            page !== undefined &&
            page.start.seq === 100n &&
            page.entries.length > 0 &&
            pull?.cursor?.seq === 100n &&
            page.requestCounter === pull.nonce.counter,
        );
        part.expect.deviceFile("B", F).toHold(C1);
        part.expect.cursor("B").toBe(100n);
        part.settle();
        part.expect.wire(
          "B applies nothing from it and starts a cold-start reconcile",
          () => sequencedOf(part.run.wire.slice(from), "B")[1]?.kind === "cold-start-begin",
        );
        part.expect.deviceFile("B", F).toHold(C2);
      });
    }
  },
);

const HOLD = holdIdFromBytes(new Uint8Array(16).fill(0x5a));

scenario(
  "SP-310",
  "while restore-suspected holds, a held delete cannot be accepted, and the disk check finds a change after confirmation",
  (world) => {
    const DISK = "notes/disk.md" as VaultPath;
    // B is down while A's C2 is committed at 101, and A is down when the server comes back at 100,
    // so only A holds a position from the lost history.
    world.deviceB.crash();
    world.deviceA.edit(F, C2);
    world.settle();
    world.deviceA.crash();
    world.server.crash();
    world.server.restoreOlderState(100n as Seq, false);
    world.server.restart();
    world.deviceB.restart();
    world.settle();
    world.server.holdDeletesOf(BASELINE_FILE, HOLD);
    world.deviceB.remove(F);
    world.settle();
    const remove = sentBy(world.run.wire, "B", "push")
      .flatMap(({ record }) => pushOperations(record.request))
      .find((operation) => operation.kind === "delete")?.operationId;
    world.expect.outcome(remove ?? "missing delete", "delete-held");
    world.deviceA.restart();
    world.settleUntil(responseArrived("A", "rejection"));
    world.expect.that(
      "sync hold restore-suspected is active",
      () => holdReason(world) === "restore-suspected",
    );
    const head = world.run.head();
    const refusedBefore = refusals(world);

    world.owner.decide("accept-hold", HOLD);
    world.advance(REACT_MS);
    world.expect.head().toBe(head);
    world.expect.that(
      "the owner is told the action was refused",
      () => refusals(world) > refusedBefore,
    );
    world.expect.that(
      "the delete stays held",
      (truth) =>
        latestOf(truth, BASELINE_FILE)?.state === "live" &&
        truth.server.operationRecords.some(
          (record) => record.operationId === remove && record.outcome === "delete-held",
        ),
    );

    world.server.writePlainFile(DISK, "written on the server's disk");
    world.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: DISK });
    world.advance(REACT_MS);
    world.expect.head().toBe(head);
    world.expect.serverFile(DISK).toBeAbsent();
    world.expect.that(
      "the delete still stays held",
      (truth) => latestOf(truth, BASELINE_FILE)?.state === "live",
    );

    const confirmed = world.run.wire.length;
    world.owner.decide("confirm-restore");
    world.advance(REACT_MS);
    // A new file on the disk is a genuine change, which the disk check commits as a revision.
    world.expect.that("the disk check found the change", (truth) =>
      truth.server.revisions.some(
        (revision) => revision.path === DISK && revision.entryKind === "server-disk",
      ),
    );
    world.expect.wire("before sync resumed: no sync request has been served since", (wire) =>
      wire
        .slice(confirmed)
        .every(
          (record) => record.event !== "response-sent" || record.response.kind === "rejection",
        ),
    );
  },
);

function refusals(world: World): number {
  return world.run.driver.initiatorAnswers.filter(
    (answer) => (answer.result as { kind?: unknown } | null)?.kind === "refused",
  ).length;
}

/** The retention floor the last maintenance run set, as the ledger recorded it. */
function retentionFloor(world: World): bigint {
  return world.run.ledger.log.retentionFloors.at(-1)?.floor ?? 0n;
}
