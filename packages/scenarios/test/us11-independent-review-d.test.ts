/**
 * User Story 11, fourth part: scenarios added by the independent review. Device state, holds,
 * compaction, the restart gap and recycle-bin restore (T213), adopting a volume and held disk
 * changes (T219), held-item and missing-item choices (T221), and held items after a rollback or
 * retention, with confirmed removal (T223). To be folded into `us11-independent-review.test.ts`.
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the ghost ledger, the server
 * store's durable records and the messages that really crossed the wire, never what a machine says
 * about itself.
 *
 * How each state is made.
 * - A held delete is scripted by file (`server.holdDeletesOf`), as in User Story 3.
 * - What a device says about its own state (SP-249) is the status it last reported through its
 *   status sink (`world.expect.shownStatus`), as in User Story 9.
 * - A held item is made as in SP-133: F is deleted on the server while A is down, A loses its
 *   state, and its reconcile offers the file, which the server answers `held-local`.
 * - A user's choice on a held or missing item is the kernel step `user-choice`. The kernel records
 *   each `remove-local-copy` and `download-again` in the ledger before the device is told, which is
 *   what INV-3's exemption reads.
 * - The owner reads a device's state from the server store's device facts, mapped exactly as the
 *   production `DeviceStateView` maps them (`deviceStateOf`, which the package entry point does not
 *   export): the cursor, the store's count of entries after it as the lag, the last rejection and
 *   the contact time the request pipeline wrote by the server's clock.
 * - A request at a protocol version no server supports is made on the wire with a `rewrite` fault
 *   of the request's `version`, and an invalid token by revoking A's token first.
 * - SP-255's three entries are B's, committed after the server restarted while A was down, so
 *   A's declared cursor is still 100 and the entries' sequences are past the restart gap.
 * - SP-253: A stops syncing after `version-unsupported` (FR-015), so its second contact is a
 *   restart of the app. SP-251's year passes with both devices switched off, in 5-day steps, so
 *   only the server's own timers run.
 * - SP-355's `notes/a.md` and C1 are G (`notes/g.md`) here: C1 is the baseline's content, older
 *   than any state the server can be restored to. B creates G at 101 and deletes it while A is
 *   down, A's reconcile holds G under E1, and the server comes back at 100 with the evidence kept.
 * - SP-356: a deleted file's delete revision keeps its last content in the recycle bin, which
 *   retention never removes, so B edits F to C2 before deleting it and C1 is only R1's content.
 * - SP-344's volume behind the evidence is a restore to 100 after G was served at 101, with the
 *   storage check reporting `wrong-volume` at the next start. The `wrong-volume` hold is not saved
 *   in the server's meta, so it is read from the server's answers.
 * - SP-345's 500 tracked files are created by A first; their plain files are then changed while
 *   the server is down, and the guard script holds every disk-change batch (`holdDiskChanges`).
 * - SP-252's entries 101 to 103 are 102 to 104 here, and B pulls from 101: G must exist first, so
 *   its create is 101. B is down while the moves commit and compaction runs, so nothing else
 *   makes it pull first.
 * - SP-357's C1 is made removable as in SP-356 (B edits F to C2 before deleting it, and C1 is
 *   retained as a base), so only the pin keeps it through the retention window after the removal.
 *   The pin is read from the store's durable pins when the answer leaves the server, before it
 *   arrives. "A cannot reach the server" is the server switched off; the user's notice is the
 *   device's `notify-user` `held-item` with reason `not-confirmed` (machine-interface 5.7).
 *
 * Not here (reported to the orchestrator):
 * - SP-351 needs a device in a second vault W that sends a pull, and the scripted run serves one
 *   (`SCRIPTED_VAULT`). Seeding W's content on the server is not enough: the run would need a
 *   device paired to W (its identity, config and token name the vault), W's vault record and that
 *   device's synced state on the server, and the truth, ledger and invariants, which read only
 *   `SCRIPTED_VAULT` and compare every device with it, would have to be kept per vault. V's half
 *   alone (`InMemoryServerStore.failPlainFile` at startup) is buildable but is not the SP.
 */

import type { UserChoice } from "@obsidockd/device-core";
import type {
  DeviceId,
  FileId,
  PresentedEntry,
  Request,
  Response,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import { holdIdFromBytes } from "@obsidockd/protocol";
import type { DeviceRecord, ServerMeta } from "@obsidockd/server-core";
import {
  SCRIPTED_VAULT,
  type TrueRevision,
  type TrueState,
  type WireRecord,
} from "@obsidockd/sim-kernel";
import { BASELINE_CONTENT, BASELINE_EPOCH, BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { scenario } from "#src/scenario.js";
import {
  type Content,
  contentHash,
  responseArrived,
  responseSent,
  type World,
} from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const C3 = "content three";
const E1 = BASELINE_EPOCH;
const F: VaultPath = BASELINE_PATH;
const HOLD = holdIdFromBytes(new Uint8Array(16).fill(0x5d));

/** 2^32, the least restart gap (FR-115). */
const GAP = 2n ** 32n;

/** One day of virtual time. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** Long enough for a device to act on a response that has reached it. */
const REACT_MS = 1_000;

type Sent = Extract<WireRecord, { event: "request-sent" }>;
type Arrived = Extract<WireRecord, { event: "response-arrived" }>;
type Served = Extract<WireRecord, { event: "response-sent" }>;

// Reading the wire.

function requestsOf(wire: readonly WireRecord[], device: DeviceId): Request[] {
  return wire
    .filter((record): record is Sent => record.event === "request-sent" && record.device === device)
    .map((record) => record.request);
}

function requestsSentAt(wire: readonly WireRecord[], device: DeviceId): number[] {
  return wire
    .filter((record): record is Sent => record.event === "request-sent" && record.device === device)
    .map((record) => record.at);
}

function arrivedAt(wire: readonly WireRecord[], device: DeviceId): Response[] {
  return wire
    .filter(
      (record): record is Arrived =>
        record.event === "response-arrived" && record.device === device,
    )
    .map((record) => record.response);
}

function servedTo(wire: readonly WireRecord[], device: DeviceId): Served[] {
  return wire.filter(
    (record): record is Served => record.event === "response-sent" && record.device === device,
  );
}

/** Every journal entry a device pulled, in arrival order. */
function entriesPulled(wire: readonly WireRecord[], device: DeviceId): PresentedEntry[] {
  return arrivedAt(wire, device).flatMap((response) =>
    response.kind === "pull-page" ? response.entries : [],
  );
}

/** The device sent no delete and no move. */
function sentNoDelete(wire: readonly WireRecord[], device: DeviceId): boolean {
  return requestsOf(wire, device).every(
    (request) =>
      request.kind !== "push" ||
      request.operations.every((operation) => operation.kind !== "delete"),
  );
}

// Reading true state.

interface TrueRevisionLike {
  readonly file: FileId;
  readonly state: string;
}

function deviceOf(truth: TrueState, device: DeviceId): TrueState["devices"][number] | undefined {
  return truth.devices.find((candidate) => candidate.device === device);
}

function historyOf(truth: TrueState, file: string): TrueRevision[] {
  return truth.server.revisions
    .filter((revision) => revision.file === file)
    .sort((a, b) => a.ordinal - b.ordinal);
}

function latestOf(truth: TrueState, file: string): TrueRevision | undefined {
  return historyOf(truth, file).at(-1);
}

function itemsOf(truth: TrueState, device: DeviceId, kind: string) {
  return (deviceOf(truth, device)?.items ?? []).filter((item) => item.kind === kind);
}

function readable(truth: TrueState, content: Content): boolean {
  return truth.server.blobs.some(
    (blob) => blob.contentHash === contentHash(content) && blob.readable,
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

/** The live revision at a path, the latest of its file. */
function liveRevisionAt(truth: TrueState, path: string): TrueRevision | undefined {
  const files = new Set(truth.server.revisions.map((revision) => revision.file as string));
  return [...files]
    .map((file) => latestOf(truth, file))
    .find((revision) => revision?.state === "live" && revision.path === path);
}

// Reading the server's records.

/** The single parent the store recorded for a revision, or undefined. */
function parentsOf(world: World, revision: TrueRevision): string | undefined {
  const facts = world.run.serverStore.readOpFacts({
    vault: SCRIPTED_VAULT,
    operationId: revision.operationId,
    file: null,
    revisions: [revision.revisionId],
    paths: [],
    canonicalKeys: [],
    hashes: [],
  });
  const stored = facts.revisions.find((known) => known.revisionId === revision.revisionId);
  return stored?.parents.length === 1 ? stored.parents[0] : undefined;
}

function meta(world: World): ServerMeta {
  return world.run.serverStore.snapshotDurable().tables.meta;
}

function deviceRecord(world: World, device: DeviceId): DeviceRecord | undefined {
  return [...world.run.serverStore.snapshotDurable().tables.devices.values()].find(
    (record) => record.deviceId === device,
  );
}

/** A device as the owner sees it (FR-105), mapped as `deviceStateOf` maps the store's facts. */
function deviceState(world: World, device: DeviceId) {
  const facts = world.run.serverStore
    .readDeviceStates(SCRIPTED_VAULT)
    .find((fact) => fact.device.deviceId === device);
  if (facts === undefined) return undefined;
  const record = facts.device;
  return {
    cursor: record.lastDeclaredCursor,
    lag: record.lastDeclaredCursor === null ? null : facts.entriesBehind,
    lastRejection: record.lastRejection,
    lastContactAt: record.lastContactAt,
  };
}

/** The device's durable store tables. */
function storedOf(world: World, device: DeviceId) {
  const snapshot = world.run.deviceDoubles(device).store.load();
  return "held" in snapshot
    ? { held: snapshot.held, missing: snapshot.missing }
    : { held: [], missing: [] };
}

/** The device pushed a create of this path holding this content. */
function pushedCreate(
  wire: readonly WireRecord[],
  device: DeviceId,
  path: VaultPath,
  content: Content,
): boolean {
  return requestsOf(wire, device).some(
    (request) =>
      request.kind === "push" &&
      request.operations.some(
        (operation) =>
          operation.kind === "create" &&
          operation.path === path &&
          operation.content.hash === contentHash(content),
      ),
  );
}

// The user's choices.

function choose(world: World, device: DeviceId, choice: UserChoice): void {
  world.run.apply({ kind: "user-choice", device, choice });
}

// Making the states.

/** A's delete of F is answered `delete-held` under HOLD. */
function heldDelete(world: World): void {
  world.server.holdDeletesOf(BASELINE_FILE, HOLD);
  world.deviceA.remove(F);
  world.settle();
}

/** F is deleted on the server while A is down, and A then loses its state (SP-133). */
function deletedWhileLost(world: World, paths: readonly VaultPath[] = [F]): void {
  world.deviceA.crash();
  for (const path of paths) world.deviceB.remove(path);
  world.settle();
  world.wipeDevice("A");
  world.deviceA.restart();
  world.settle();
}

// T213: device state, holds, compaction, the restart gap and recycle-bin restore.

scenario(
  "SP-250",
  "restoring a held delete downloads F to A and clears A's missing item",
  (world) => {
    heldDelete(world);
    world.expect.that("A holds a missing item for F with the hold ID", (truth) =>
      itemsOf(truth, "A", "missing").some((item) => item.file === BASELINE_FILE),
    );
    world.expect.deviceFile("A", F).toBeAbsent();
    world.owner.decide("restore-hold", HOLD);
    world.settle();

    world.expect.wire("A pulled the hold's resolution and downloaded F", (wire) =>
      entriesPulled(wire, "A").some(
        (entry) => entry.kind === "hold-resolved" && entry.file === BASELINE_FILE,
      ),
    );
    world.expect.deviceFile("A", F).toHold(C1);
    world.expect.that(
      "A's missing item is cleared",
      (truth) => itemsOf(truth, "A", "missing").length === 0,
    );
    expectConverged(world);
  },
);

scenario(
  "SP-249",
  "a held delete with an empty queue at the head is not synced and names the missing item",
  (world) => {
    heldDelete(world);
    const head = world.run.head() as bigint;

    world.expect.wire("A's delete of F was answered delete-held", (wire) =>
      arrivedAt(wire, "A").some(
        (response) =>
          response.kind === "push-result" &&
          response.results.some(
            (result) => result.outcome === "delete-held" && result.holdId === HOLD,
          ),
      ),
    );
    world.expect.queue("A").toHaveLength(0);
    world.expect.cursor("A").toBe(head);
    world.expect.that("A holds one missing item, for F", (truth) => {
      const missing = itemsOf(truth, "A", "missing");
      return missing.length === 1 && missing[0]?.file === BASELINE_FILE;
    });
    world.expect.shownStatus(
      "A",
      "A's state is not synced, and it names one missing item to review",
      (status) =>
        status !== null &&
        status.state !== "synced" &&
        status.detail.queueLength === 0 &&
        status.detail.missingCount === 1 &&
        status.detail.nextStep === "review-missing-items",
    );
  },
);

scenario(
  "SP-251",
  "a held delete left to decide later stays unapplied and pending after 365 days",
  (world) => {
    heldDelete(world);
    world.owner.decide("decide-later", HOLD);
    world.settle();
    // The devices are switched off for the year, so only the server's own timers run.
    world.deviceA.crash();
    world.deviceB.crash();
    const start = world.run.driver.now;
    for (let day = 0; day < 365; day += 5) world.advance(5 * DAY_MS);

    world.expect.that(
      "365 days of time have passed",
      () => world.run.driver.now - start >= 365 * DAY_MS,
    );

    world.expect.that("no delete revision of F exists", (truth) =>
      historyOf(truth, BASELINE_FILE).every((revision) => revision.state === "live"),
    );
    world.expect.serverFile(F).toHold(C1);
    world.expect.that("the hold is still pending", () => {
      const holds = [...world.run.serverStore.snapshotDurable().tables.holds.values()];
      return holds.some((hold) => hold.holdId === HOLD && hold.state === "pending");
    });
    world.deviceA.restart();
    world.deviceB.restart();
  },
);

scenario(
  "SP-252",
  "three crossing moves at or above the floor survive compaction and arrive in order",
  (world) => {
    const a = F;
    const b = "notes/b.md" as VaultPath;
    const c = "notes/c.md" as VaultPath;
    const d = "notes/d.md" as VaultPath;
    world.deviceA.create(b, "content of g");
    world.settle();
    // B has taken G's create, so its cursor is the sequence just before the three moves. B is then
    // down until compaction has run, so its next pull starts there.
    const from = world.run.cursorOf("B");
    world.deviceB.crash();
    world.deviceA.move(b, c);
    world.settle();
    world.deviceA.move(a, b);
    world.settle();
    world.deviceA.move(c, d);
    world.settle();
    const moves = world
      .truth()
      .server.journal.filter((entry) => from !== null && entry.seq > from)
      .map((entry) => entry.seq);
    world.server.runRetention(from ?? undefined);
    world.settle();
    const wireFrom = world.run.wire.length;
    world.deviceB.restart();
    world.settle();

    world.expect.that(
      "three move entries follow B's cursor, all at or above the floor",
      () => moves.length === 3,
    );
    world.expect.wire("B pulled all three entries, in order", (wire) => {
      const pulled = entriesPulled(wire.slice(wireFrom), "B").map((entry) => entry.seq);
      return pulled.length === 3 && pulled.every((seq, index) => seq === moves[index]);
    });
    world.expect.deviceFile("B", b).toHold(C1);
    world.expect.deviceFile("B", d).toHold("content of g");
    world.expect.deviceFile("B", a).toBeAbsent();
    world.expect.deviceFile("B", c).toBeAbsent();
    expectConverged(world);
  },
);

/** A's next pull carries a protocol version no server supports (rewritten on the wire). */
function unsupportedNextPull(world: World): void {
  world.network.fault(
    { channel: "request", from: "A", to: "server", kind: "pull" },
    { kind: "rewrite", set: [{ path: ["version"], value: 99 }] },
  );
}

scenario(
  "SP-253",
  "a device rejected version-unsupported shows that code and the server's contact time",
  (world) => {
    // A stops syncing after the rejection (FR-015), so each later contact is a restart of the app.
    for (let contact = 0; contact < 2; contact += 1) {
      if (contact > 0) {
        world.deviceA.crash();
        world.deviceA.restart();
      }
      unsupportedNextPull(world);
      if (contact === 0) world.deviceA.resumeSync();
      world.settleUntil(responseArrived("A", "rejection"));
      world.advance(REACT_MS);
    }
    const wire = world.run.wire;
    const lastSent = requestsSentAt(wire, "A").at(-1);
    const lastServed = servedTo(wire, "A").at(-1)?.at;
    const state = deviceState(world, "A");

    world.expect.wire("A contacted the server twice since the baseline, rejected each time", () => {
      const rejections = servedTo(wire, "A").filter(
        (record) =>
          record.response.kind === "rejection" && record.response.code === "version-unsupported",
      );
      return rejections.length === 2 && servedTo(wire, "A").at(-1)?.response.kind === "rejection";
    });
    world.expect.that(
      "A's device state shows version-unsupported",
      () => state?.lastRejection === "version-unsupported",
    );
    world.expect.that(
      "A's device state shows the time of the latest contact by the server's clock",
      () =>
        state !== undefined &&
        state.lastContactAt !== null &&
        lastSent !== undefined &&
        lastServed !== undefined &&
        state.lastContactAt >= lastSent &&
        state.lastContactAt <= lastServed,
    );
  },
);

scenario(
  "SP-254",
  "the first entry after a restart is at least 2^32 and at most 2^33 + 1 past the head",
  (world) => {
    const head = world.run.head() as bigint;
    world.server.crash();
    world.server.restart();
    world.deviceA.edit(F, C2);
    world.settle();
    const seq = latestOf(world.truth(), BASELINE_FILE)?.seq;

    world.expect.journal().toHaveLength(2);
    world.expect.that(
      "the entry's sequence is between H + 2^32 and H + 2^33 + 1",
      () => seq !== undefined && seq >= head + GAP && seq <= head + 2n * GAP + 1n,
    );
  },
);

scenario(
  "SP-255",
  "after a restart, a device three entries behind is reported with lag 3",
  (world) => {
    world.deviceA.crash();
    world.server.crash();
    world.server.restart();
    world.deviceB.edit(F, C2);
    world.settle();
    world.deviceB.edit(F, C3);
    world.settle();
    world.deviceB.create("notes/b.md", C2);
    world.settle();
    const state = deviceState(world, "A");

    world.expect.cursor("A").toBe(100n);
    world.expect.that("exactly three entries follow A's cursor, past the restart gap", (truth) => {
      const after = truth.server.journal.filter((entry) => entry.seq > 100n);
      return after.length === 3 && after.every((entry) => entry.seq > 100n + GAP);
    });
    world.expect.that(
      "the server reports A's cursor at 100 and its lag as 3",
      () => state?.cursor === 100n && state.lag === 3,
    );
    world.deviceA.restart();
    expectConverged(world);
  },
);

scenario(
  "SP-258",
  "restoring a deleted F from the recycle bin makes it live as R3, and every device downloads it",
  (world) => {
    world.deviceA.remove(F);
    world.settle();
    const r2 = latestOf(world.truth(), BASELINE_FILE);
    world.expect.that(
      "F's delete is committed as R2",
      () => r2?.state === "deleted" && r2.ordinal === 2,
    );
    const from = world.run.wire.length;
    world.owner.decide("restore-file", historyOf(world.truth(), BASELINE_FILE)[0]?.revisionId);
    world.settle();

    world.expect.that("a new revision R3 makes F live with C1", (truth) => {
      const r3 = latestOf(truth, BASELINE_FILE);
      return (
        r3 !== undefined &&
        r3.ordinal === 3 &&
        r3.state === "live" &&
        r3.path === F &&
        r3.contentHash === contentHash(C1)
      );
    });
    world.expect.that("R2 stays in history", (truth) =>
      historyOf(truth, BASELINE_FILE).some(
        (revision) => revision.revisionId === r2?.revisionId && revision.state === "deleted",
      ),
    );
    world.expect.that("the epoch stays E1", () => meta(world).currentEpoch === E1);
    for (const device of ["A", "B"] as const) {
      world.expect.wire(`${device} pulled R3 and downloaded F`, (wire) =>
        entriesPulled(wire.slice(from), device).some((entry) =>
          (("revisions" in entry ? entry.revisions : []) as readonly TrueRevisionLike[]).some(
            (revision) => revision.file === BASELINE_FILE && revision.state === "live",
          ),
        ),
      );
      world.expect.deviceFile(device, F).toHold(C1);
    }
    expectConverged(world);
  },
);

scenario(
  "SP-280",
  "an unsupported version with a valid token is recorded for A, and with an invalid one is not",
  (world) => {
    const before = deviceRecord(world, "A");
    unsupportedNextPull(world);
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    world.advance(REACT_MS);
    const recorded = deviceRecord(world, "A");

    world.expect.wire("A's request was rejected version-unsupported", (wire) =>
      servedTo(wire, "A").some(
        (record) =>
          record.response.kind === "rejection" && record.response.code === "version-unsupported",
      ),
    );
    world.expect.that(
      "the server recorded version-unsupported and the contact time for A",
      () =>
        recorded?.lastRejection === "version-unsupported" &&
        recorded.lastContactAt !== null &&
        recorded.lastContactAt !== before?.lastContactAt,
    );

    world.server.revokeToken("A");
    const wireFrom = world.run.wire.length;
    // A stopped after the first rejection, so its app starts again to contact the server.
    world.deviceA.crash();
    world.deviceA.restart();
    unsupportedNextPull(world);
    world.settleUntil(responseArrived("A", "rejection"));
    world.advance(REACT_MS);
    const after = deviceRecord(world, "A");

    world.expect.wire(
      "the same request with an invalid token was rejected version-unsupported",
      (wire) =>
        servedTo(wire.slice(wireFrom), "A").some(
          (record) =>
            record.response.kind === "rejection" && record.response.code === "version-unsupported",
        ),
    );
    world.expect.that(
      "the server recorded nothing for A",
      () =>
        JSON.stringify(after, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ===
        JSON.stringify(recorded, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
    );
    world.server.reinstateToken("A");
  },
);

// T221: held-item and missing-item choices.

/** The `confirm-held` requests the device sent from this wire index on. */
function confirmsSent(wire: readonly WireRecord[], device: DeviceId, from = 0): Request[] {
  return requestsOf(wire.slice(from), device).filter((request) => request.kind === "confirm-held");
}

/** The server's answers to the device's `confirm-held` requests, as they arrived. */
function heldAnswers(wire: readonly WireRecord[], device: DeviceId) {
  return arrivedAt(wire, device).flatMap((response) =>
    response.kind === "held-confirmation" ? response.results : [],
  );
}

scenario(
  "SP-349",
  "removing a held local copy the server confirms removes it with no delete, unless it changed",
  (world) => {
    world.part("unchanged", (part) => {
      deletedWhileLost(part);
      part.expect.that("A holds notes/a.md with C1 as a held item", (truth) =>
        itemsOf(truth, "A", "held").some(
          (item) => item.path === F && item.contentHash === contentHash(C1),
        ),
      );
      const from = part.run.wire.length;
      choose(part, "A", { item: "held", path: F, choice: "remove-local-copy" });
      part.settle();

      part.expect.wire("the server confirmed that it still holds C1", (wire) =>
        heldAnswers(wire.slice(from), "A").some(
          (answer) => answer.hash === contentHash(C1) && answer.state === "held",
        ),
      );
      part.expect.deviceFile("A", F).toBeAbsent();
      part.expect.that(
        "A cleared the held item",
        (truth) => itemsOf(truth, "A", "held").length === 0,
      );
      part.expect.wire("A sent no delete", (wire) => sentNoDelete(wire.slice(from), "A"));
      part.expect.queue("A").toHaveLength(0);
    });
    world.part("changed", (part) => {
      deletedWhileLost(part);
      part.network.fault(
        { channel: "response", from: "server", to: "A", kind: "held-confirmation" },
        { kind: "delay", byMs: 3_000 },
      );
      const from = part.run.wire.length;
      choose(part, "A", { item: "held", path: F, choice: "remove-local-copy" });
      // The file changes to C2 while the confirmation is on its way, before the removal runs.
      part.deviceA.changeUnseen(F, C2);
      part.settleUntil(responseArrived("A", "held-confirmation"));
      part.expect.wire("the server confirmed C1", (wire) =>
        heldAnswers(wire.slice(from), "A").some((answer) => answer.state === "held"),
      );
      part.settle();

      part.expect.deviceFile("A", F).toHold(C2);
      part.expect.that(
        "A cleared the held item",
        (truth) => itemsOf(truth, "A", "held").length === 0,
      );
      part.expect.wire(
        "A sent no delete, and queued C2 as a new file it then pushed",
        (wire) =>
          sentNoDelete(wire.slice(from), "A") &&
          requestsOf(wire.slice(from), "A").some(
            (request) =>
              request.kind === "push" &&
              request.operations.some(
                (operation) =>
                  operation.kind === "create" &&
                  operation.path === F &&
                  operation.content.hash === contentHash(C2),
              ),
          ),
      );
      part.expect.that("C2 is a new file at notes/a.md on the server", (truth) => {
        const files = new Set(truth.server.revisions.map((revision) => revision.file as string));
        return [...files].some((file) => {
          const latest = latestOf(truth, file);
          return (
            file !== BASELINE_FILE &&
            latest?.state === "live" &&
            latest.path === F &&
            latest.contentHash === contentHash(C2)
          );
        });
      });
    });
  },
);

scenario(
  "SP-350",
  "keeping a held item and downloading a missing file again sends no delete",
  (world) => {
    const g = "notes/g.md" as VaultPath;
    world.deviceB.create(g, "content of g");
    world.settle();
    deletedWhileLost(world, [g]);
    world.deviceA.crash();
    world.deviceA.evict(F);
    world.deviceA.restart();
    world.deviceA.resumeSync();
    world.settle();
    const held = itemsOf(world.truth(), "A", "held");
    world.expect.that(
      "A holds notes/g.md as a held item",
      () => held.length === 1 && held[0]?.path === g,
    );
    world.expect.that("A holds a missing item for F with no hold", () =>
      storedOf(world, "A").missing.some(
        (item) => item.fileId === BASELINE_FILE && item.holdId === null,
      ),
    );
    const from = world.run.wire.length;
    choose(world, "A", { item: "held", path: g, choice: "keep" });
    choose(world, "A", { item: "missing", file: BASELINE_FILE, choice: "download-again" });
    world.settle();

    world.expect.that("the held item is unchanged", (truth) => {
      const now = itemsOf(truth, "A", "held");
      return now.length === 1 && now[0]?.path === g && now[0].contentHash === held[0]?.contentHash;
    });
    world.expect.deviceFile("A", g).toHold("content of g");
    world.expect.deviceFile("A", F).toHold(C1);
    world.expect.that(
      "A cleared the missing item",
      (truth) => itemsOf(truth, "A", "missing").length === 0,
    );
    world.expect.wire("A sent no delete", (wire) => sentNoDelete(wire.slice(from), "A"));
  },
);

// T223: held items after a rollback or retention, and confirmed removal.

scenario(
  "SP-355",
  "a held item recorded under E1 is offered again after a restore, and its content is kept",
  (world) => {
    // The spec's notes/a.md and C1 are G here: C1 is the baseline's, older than any restore point.
    const g = "notes/g.md" as VaultPath;
    const cg = "content of g";
    world.deviceB.create(g, cg);
    world.settle();
    deletedWhileLost(world, [g]);
    world.expect.that("A holds notes/g.md with G's content as a held item under E1", () =>
      storedOf(world, "A").held.some(
        (item) => item.path === g && item.contentHash === contentHash(cg) && item.epoch === E1,
      ),
    );
    // The server comes back from its state at 100, before G existed, and startup assigns E2.
    world.restoreServer(100n as Seq, "kept");
    world.server.restart();
    world.owner.decide("confirm-device-list");
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settle();
    const e2 = meta(world).currentEpoch;

    world.expect.that("the server is in a new epoch E2", () => e2 !== E1);
    world.expect.wire("A offered G's content in a reconcile under E2", (wire) =>
      requestsOf(wire.slice(from), "A").some(
        (request) =>
          request.kind === "offer" &&
          request.epoch?.epoch === e2 &&
          request.offers.some(
            (offer) => offer.path === g && offer.content.hash === contentHash(cg),
          ),
      ),
    );
    world.expect.that(
      "G's content is reachable on the server",
      (truth) =>
        readable(truth, cg) &&
        truth.server.revisions.some((revision) => revision.contentHash === contentHash(cg)),
    );
    world.expect.deviceFile("A", g).toHold(cg);
  },
);

scenario(
  "SP-356",
  "removing a held copy whose content retention removed keeps the file as a new file",
  (world) => {
    // F's delete revision keeps its last content in the recycle bin, which retention never
    // removes, so B edits F to C2 before deleting it: C1 is then only R1's content.
    world.deviceA.crash();
    world.deviceB.edit(F, C2);
    world.settle();
    world.deviceB.remove(F);
    world.settle();
    world.wipeDevice("A");
    world.deviceA.restart();
    world.settle();
    world.server.retainAsBase(C1, 100n);
    world.server.runRetention(world.run.head() as bigint);
    world.settle();
    world.expect.that(
      "retention removed C1's content from the server",
      (truth) => !readable(truth, C1),
    );
    world.expect.that("A holds C1 as a held item under the current epoch", () =>
      storedOf(world, "A").held.some(
        (item) =>
          item.path === F &&
          item.contentHash === contentHash(C1) &&
          item.epoch === meta(world).currentEpoch,
      ),
    );
    const from = world.run.wire.length;
    choose(world, "A", { item: "held", path: F, choice: "remove-local-copy" });
    world.settle();

    world.expect.wire("the server answered that it does not hold C1", (wire) =>
      heldAnswers(wire.slice(from), "A").some(
        (answer) => answer.hash === contentHash(C1) && answer.state === "not-held",
      ),
    );
    world.expect.deviceFile("A", F).toHold(C1);
    world.expect.that(
      "A cleared the held item",
      (truth) => itemsOf(truth, "A", "held").length === 0,
    );
    world.expect.wire("A queued the file as a new local file and pushed its create", (wire) =>
      pushedCreate(wire.slice(from), "A", F, C1),
    );
    world.expect.that("C1 is reachable on the server again", (truth) => readable(truth, C1));
    world.expect.serverFile(F).toHold(C1);
  },
);

/**
 * C1 is only R1's content and a base retention may remove, and A holds it as a held item: B edits
 * F to C2 and deletes it while A is down, and A then loses its state (as in SP-356).
 */
function heldUnderRetention(world: World): void {
  world.deviceA.crash();
  world.deviceB.edit(F, C2);
  world.settle();
  world.deviceB.remove(F);
  world.settle();
  world.wipeDevice("A");
  world.deviceA.restart();
  world.settle();
  world.server.retainAsBase(C1, 100n);
}

/** The store has durably pinned this content from retention (FR-069). */
function pinned(world: World, content: Content): boolean {
  const pins = world.run.serverStore.snapshotDurable().tables.pins;
  return [...pins.values()].includes(contentHash(content));
}

/** The user notices that a removal could not be confirmed, so nothing was removed (FR-138). */
function notConfirmedNotices(world: World, device: DeviceId) {
  return world.run
    .userMessages(device)
    .filter(
      (record) =>
        record.kind === "notify" &&
        record.code === "held-item" &&
        record.detail.reason === "not-confirmed",
    );
}

scenario(
  "SP-357",
  "the server pins confirmed content before answering, and with no server A removes nothing",
  (world) => {
    world.part("confirmed", (part) => {
      heldUnderRetention(part);
      part.expect.that("the server holds C1", (truth) => readable(truth, C1));
      part.expect.that("A holds C1 as a held item", (truth) =>
        itemsOf(truth, "A", "held").some(
          (item) => item.path === F && item.contentHash === contentHash(C1),
        ),
      );
      part.expect.that("C1 is not pinned yet", () => !pinned(part, C1));
      const from = part.run.wire.length;
      choose(part, "A", { item: "held", path: F, choice: "remove-local-copy" });
      part.settleUntil(responseSent("A", "held-confirmation"));

      part.expect.wire("A asked the server to confirm C1", (wire) =>
        confirmsSent(wire, "A", from).some(
          (request) => request.kind === "confirm-held" && request.hashes.includes(contentHash(C1)),
        ),
      );
      part.expect.wire("the server answered that it holds C1", (wire) =>
        servedTo(wire.slice(from), "A").some(
          (record) =>
            record.response.kind === "held-confirmation" &&
            record.response.results.some(
              (answer) => answer.hash === contentHash(C1) && answer.state === "held",
            ),
        ),
      );
      part.expect.that("C1 was pinned by the time the answer left the server", () =>
        pinned(part, C1),
      );
      part.settle();
      part.expect.deviceFile("A", F).toBeAbsent();
      part.expect.that(
        "A cleared the held item",
        (truth) => itemsOf(truth, "A", "held").length === 0,
      );
      part.expect.wire("A sent no delete", (wire) => sentNoDelete(wire.slice(from), "A"));

      // One further retention window, with the floor past C1's revision.
      part.server.runRetention(part.run.head() as bigint);
      part.settle();
      part.expect.that("C1 stays readable after one further retention window", (truth) =>
        readable(truth, C1),
      );
    });
    world.part("unreachable", (part) => {
      deletedWhileLost(part);
      const held = itemsOf(part.truth(), "A", "held");
      part.expect.that(
        "A holds notes/a.md with C1 as a held item",
        () => held.length === 1 && held[0]?.path === F && held[0].contentHash === contentHash(C1),
      );
      part.server.crash();
      const from = part.run.wire.length;
      choose(part, "A", { item: "held", path: F, choice: "remove-local-copy" });
      // Long enough for several retries, each of which fails to reach the server.
      part.advance(10 * 60 * 1000);
      part.expect.wire(
        "A asked more than once, and no answer reached it",
        (wire) =>
          confirmsSent(wire, "A", from).length > 1 &&
          !arrivedAt(wire.slice(from), "A").some((r) => r.kind === "held-confirmation"),
      );

      part.expect.deviceFile("A", F).toHold(C1);
      part.expect.that("the held item is unchanged", (truth) => {
        const now = itemsOf(truth, "A", "held");
        return (
          now.length === 1 && now[0]?.path === F && now[0].contentHash === held[0]?.contentHash
        );
      });
      part.expect.userNotified("A", "held-item", "not-confirmed");
      part.expect.that(
        "A told the user once, not on every retry",
        () => notConfirmedNotices(part, "A").length === 1,
      );
      part.server.restart();
    });
  },
);

// T213: the single bulk action.

scenario(
  "SP-256",
  "one bulk choice removes all 50 held items with one confirmation and no delete",
  (world) => {
    const paths = Array.from(
      { length: 50 },
      (_, index) => `bulk/f${String(index + 1).padStart(2, "0")}.md` as VaultPath,
    );
    for (const [index, path] of paths.entries()) {
      world.deviceB.create(path, `bulk content ${index}`);
    }
    world.settle();
    deletedWhileLost(world, paths);
    world.expect.that(
      "A holds 50 held items",
      (truth) => itemsOf(truth, "A", "held").length === 50,
    );
    const from = world.run.wire.length;
    choose(world, "A", { item: "all-held", choice: "remove-local-copy" });
    world.settle();

    world.expect.wire("A asked the server once, naming all 50 contents", (wire) => {
      const asked = confirmsSent(wire, "A", from);
      return (
        asked.length === 1 && asked[0]?.kind === "confirm-held" && asked[0].hashes.length === 50
      );
    });
    world.expect.that(
      "A removed all 50 files and cleared every held item",
      (truth) =>
        itemsOf(truth, "A", "held").length === 0 &&
        paths.every((path) => world.run.localBytes("A", path) === null),
    );
    world.expect.wire("A sent no delete", (wire) => sentNoDelete(wire.slice(from), "A"));
  },
);

// T219: adopting a volume and held disk changes.

/** The rejection codes, with their reasons, the server sent the device from this wire index on. */
function rejectionsTo(wire: readonly WireRecord[], device: DeviceId, from = 0): string[] {
  return servedTo(wire.slice(from), device).flatMap((record) =>
    record.response.kind === "rejection"
      ? [`${record.response.code}${record.response.reason ? `/${record.response.reason}` : ""}`]
      : [],
  );
}

scenario(
  "SP-344",
  "adopting a volume behind the evidence assigns E2 first, and A's E1 is then epoch-mismatch",
  (world) => {
    // B creates G, committed at 101 and served, so a volume at 100 is behind the evidence.
    world.deviceB.create("notes/g.md", "content of g");
    world.settle();
    world.restoreServer(100n as Seq, "kept");
    world.server.storageProblem("wrong-volume");
    world.server.restart();
    const held = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    world.advance(REACT_MS);
    // The wrong-volume hold is not saved in the server's meta, so it is read from its answers.
    world.expect.wire("sync hold wrong-volume is active", (wire) =>
      rejectionsTo(wire, "A", held).includes("sync-unavailable/wrong-volume"),
    );
    world.expect.that("the epoch is still E1", () => meta(world).currentEpoch === E1);
    world.owner.decide("adopt-volume");
    world.advance(REACT_MS);
    const adopted = world.run.wire.length;
    const e2 = meta(world).currentEpoch;

    world.expect.that("adopting the volume assigned a new epoch E2", () => e2 !== E1);
    world.expect.wire("no sync request was accepted before E2 was assigned", (wire) =>
      wire
        .slice(held, adopted)
        .filter((record): record is Served => record.event === "response-sent")
        .every((record) => record.response.kind === "rejection"),
    );
    world.expect.that(
      "tokens issued before E2 are suspended",
      () => meta(world).devicesSuspendedSince === e2,
    );
    const suspended = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));
    world.advance(REACT_MS);
    world.expect.wire("A's pre-existing token stays suspended", (wire) => {
      const answers = servedTo(wire.slice(suspended), "A");
      return (
        answers.length > 0 &&
        answers.every(
          (record) =>
            record.response.kind === "rejection" && record.response.code === "device-suspended",
        )
      );
    });

    world.owner.decide("confirm-device-list");
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseArrived("A", "rejection"));

    world.expect.wire("A's request carrying E1 is rejected epoch-mismatch", (wire) => {
      const sent = requestsOf(wire.slice(from), "A").find((request) => "nonce" in request);
      const answer = servedTo(wire.slice(from), "A")[0]?.response;
      return (
        sent !== undefined &&
        "epoch" in sent &&
        sent.epoch?.epoch === E1 &&
        answer?.kind === "rejection" &&
        answer.code === "epoch-mismatch" &&
        answer.epoch === e2
      );
    });
  },
);

scenario(
  "SP-345",
  "500 held disk changes leave no revision at startup, and applying them commits one each",
  (world) => {
    const paths = Array.from(
      { length: 500 },
      (_, index) => `disk/f${String(index + 1).padStart(3, "0")}.md` as VaultPath,
    );
    for (const path of paths) world.deviceA.create(path, `before ${path}`);
    world.settle();
    const lastWritten = new Map(
      paths.map((path) => [path, liveRevisionAt(world.truth(), path)?.revisionId]),
    );
    const revisions = world.truth().server.revisions.length;
    world.server.crash();
    for (const path of paths) world.server.writePlainFile(path, `after ${path}`);
    world.run.guard.holdDiskChanges();
    world.server.restart();
    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settle();

    world.expect.that(
      "no revision exists for those changes",
      (truth) => truth.server.revisions.length === revisions,
    );
    world.expect.that("the 500 findings are recorded durably as held", (truth) =>
      paths.every((path) =>
        truth.server.diskFindings.some(
          (finding) => finding.path === path && finding.state === "held",
        ),
      ),
    );
    world.expect.ownerAlerted("disk-changes-held");
    world.expect.wire(
      "A's pull was answered with the journal's state",
      (wire) =>
        arrivedAt(wire.slice(from), "A").some((response) => response.kind === "pull-page") &&
        entriesPulled(wire.slice(from), "A").length === 0,
    );

    world.owner.decide("use-disk-version-all");
    world.settle();
    world.expect.that(
      "each changed file is one server disk revision based on the last revision at its path",
      (truth) =>
        paths.every((path) => {
          const latest = liveRevisionAt(truth, path);
          const made = truth.server.revisions.filter(
            (revision) => revision.path === path && revision.origin === "server-disk",
          );
          return (
            made.length === 1 &&
            latest?.origin === "server-disk" &&
            latest.contentHash === contentHash(`after ${path}`) &&
            parentsOf(world, latest) === lastWritten.get(path)
          );
        }),
    );
  },
);
