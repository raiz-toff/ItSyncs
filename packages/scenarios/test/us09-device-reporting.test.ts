/**
 * User Story 9: the owner sees each device's state, and each device says accurately whether it is
 * synced. Device reports, flags and accurate device state (T246: SP-198 to SP-207).
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F at
 * `notes/a.md` at R1 holding C1. What the server records for a device is read through the server's
 * own `DeviceStateView` over its store (`world.expect.deviceStates`); what a device says about
 * itself is the status it last reported through its status sink (`world.expect.shownStatus`).
 *
 * How each state is made.
 * - The flags are evaluated by the server's device-state timer (FR-106), which runs only when a
 *   device-state interval is configured: one hour here, so 24 hours and one interval later the
 *   timer has evaluated the condition at least once after it began to hold.
 * - SP-198: a last error code needs a rejection the device survives. A sync hold (`wrong-volume`)
 *   makes A's first pull fail with `sync-unavailable` and keeps A's two new files queued; once the
 *   hold ends A's next sequenced requests carry cursor 100, queue length 2 and that last error.
 * - SP-199 and SP-200: the server knows when a cursor advanced only from what the device declared
 *   (`DeviceRecord.cursorAdvancedAt`), and the baseline seeds none, so A first declares cursor 101
 *   with a pull of its own before it goes down below the head.
 * - SP-202: A's earlier edit is acknowledged, then A's next push is answered `content-missing`
 *   (no acknowledgement) and A goes down before it can upload, so its last report states a queue
 *   of one while its cursor is at the head.
 * - SP-203: A's clock reads 10 years ahead through a clock-skew source of this file's own, and the
 *   same steps run again in a reference world whose clocks are correct.
 * - SP-205: A loses its state while F is deleted, so C1 at F's path comes back `held-local`, the
 *   one held item (as in SP-133).
 * - SP-206: A creates a file at another spelling of B's live file's path, which is answered
 *   `path-collision` (as in SP-077).
 * - SP-207: A's push is dropped, so no response comes, and A's reply timer (FR-145, 30 s) ends it.
 *
 * Readings the spec leaves open, taken conservatively:
 * - SP-198: "the server's receive time" is checked as the server clock's reading between A sending
 *   the request and the server answering it, since the wire records no receive time.
 * - SP-205: the status a device reports names the held item by its count and its next step
 *   (`review-held-items`); the item itself, with its path, is named in what the device reports
 *   about its held items (FR-074).
 * - SP-206: the blocked change is a create, the change the kernel can make collide; FR-044 treats
 *   every blocked change alike.
 */
import type { DeviceId, PullPage, Request, VaultPath } from "@obsidockd/protocol";
import type { DeviceState } from "@obsidockd/server-core";
import {
  type FaultRegistration,
  TEN_YEARS_MS,
  type TrueState,
  type WireRecord,
} from "@obsidockd/sim-kernel";
import { BASELINE_CONTENT, BASELINE_EPOCH, BASELINE_PATH } from "#src/baseline.js";
import { scenario } from "#src/scenario.js";
import { contentHash, responseSent, World } from "#src/world.js";

const F = BASELINE_PATH;
const C2 = "content two";
const C3 = "content three";
const HOUR_MS = 60 * 60 * 1000;
/** 24 hours of server time and one device-state interval, so the timer has evaluated since. */
const DAY_AND_INTERVAL_MS = 24 * HOUR_MS + HOUR_MS;
/** Long enough for a held request to be rejected, and shorter than the reply timer. */
const HELD_MS = 3_000;
/** The device's reply timer (FR-145) and a little more. */
const REPLY_TIMEOUT_MS = 35_000;

const FLAGGED = { deviceStateIntervalMs: HOUR_MS } as const;

type Sent = Extract<WireRecord, { event: "request-sent" }>;
type Served = Extract<WireRecord, { event: "response-sent" }>;
type Arrived = Extract<WireRecord, { event: "response-arrived" }>;

function sentBy(wire: readonly WireRecord[], device: DeviceId): Sent[] {
  return wire.filter(
    (record): record is Sent => record.event === "request-sent" && record.device === device,
  );
}

function stateOf(states: readonly DeviceState[], device: DeviceId): DeviceState | undefined {
  return states.find((state) => state.device === device);
}

function flagsOf(world: World, device: DeviceId): readonly string[] {
  return stateOf(world.run.deviceStates(), device)?.flags ?? [];
}

function deviceOf(truth: TrueState, device: DeviceId) {
  return truth.devices.find((candidate) => candidate.device === device);
}

/** A sequenced request's declared cursor, or null for one that declares none. */
function cursorOf(request: Request): bigint | null {
  return "cursor" in request ? (request.cursor?.seq ?? null) : null;
}

/** Every device clock reads `offsetMs` ahead for device A, and the virtual time for the others. */
function clockAhead(device: DeviceId, offsetMs: number): FaultRegistration {
  return {
    id: "device-a-clock-ahead",
    install: ({ clock }) =>
      clock.addSkew({
        id: "device-a-clock-ahead",
        skewMs: (node) => (node === device ? offsetMs : 0),
      }),
  };
}

// SP-198.

scenario(
  "SP-198",
  "the server records A's cursor, its lag of 20, its queue length, last error and receive time",
  (world) => {
    world.settle();
    world.deviceA.crash();
    for (let i = 1; i <= 20; i++) world.deviceB.create(`notes/g${i}.md`, `content g${i}`);
    world.settle();
    world.expect.head().toBe(120n);
    world.expect.cursor("A").toBe(100n);

    // A comes back while the server is held, so its first pull fails with sync-unavailable.
    world.server.crash();
    world.server.storageProblem("wrong-volume");
    world.server.restart();
    world.deviceA.restart();
    world.advance(HELD_MS);
    world.deviceA.create("notes/x1.md", "content x1");
    world.deviceA.create("notes/x2.md", "content x2");
    world.advance(HELD_MS);
    world.expect.queue("A").toHaveLength(2);

    // The hold ends, and A's next sequenced request reaches the server.
    world.server.crash();
    world.server.storageProblem(null);
    world.server.restart();
    const from = world.run.wire.length;
    world.settleUntil(responseSent("A", "pull-page"));
    const wire = world.run.wire.slice(from);
    // The answer the settle stopped at, and the request it answers: A's last one before it.
    const served = wire.findLast(
      (record): record is Served => record.event === "response-sent" && record.device === "A",
    );
    const sent = sentBy(wire, "A").filter(
      (record) => served === undefined || record.at <= served.at,
    );
    const request = sent.at(-1);

    world.expect.wire(
      "A's last request before the answer declares cursor 100, queue length 2 and last error sync-unavailable",
      () =>
        request !== undefined &&
        cursorOf(request.request) === 100n &&
        "report" in request.request &&
        request.request.report.queueLength === 2 &&
        request.request.report.lastErrorCode === "sync-unavailable",
    );
    world.expect.head().toBe(120n);
    world.expect.deviceStates(
      "the server records for A cursor 100, lag 20, queue length 2, last error sync-unavailable and its own receive time",
      (states) => {
        const a = stateOf(states, "A");
        return (
          a !== undefined &&
          request !== undefined &&
          served !== undefined &&
          a.cursor === 100n &&
          a.lag === 20 &&
          a.report?.queueLength === 2 &&
          a.report.lastErrorCode === "sync-unavailable" &&
          a.lastContactAt !== null &&
          a.lastContactAt >= request.at &&
          a.lastContactAt <= served.at
        );
      },
    );
  },
);

// SP-199 and SP-200.

/** A declares cursor 101 and goes down, and B moves the head to 102. */
function stuckBelowHead(world: World): void {
  world.settle();
  world.deviceB.edit(F, C2);
  world.settle();
  // A pulls again, so the server sees A's cursor advance to 101.
  world.deviceA.resumeSync();
  world.settle();
  world.deviceA.crash();
  world.deviceB.edit(F, C3);
  world.settle();
}

scenario(
  "SP-199",
  "a cursor below the head that has not advanced for 24 hours is flagged behind",
  (world) => {
    stuckBelowHead(world);
    world.expect.head().toBe(102n);
    world.expect.deviceStates(
      "A's declared cursor 101 is below the head, and A is not flagged yet",
      (states) => {
        const a = stateOf(states, "A");
        return a?.cursor === 101n && a.lag === 1 && a.flags.length === 0;
      },
    );
    world.advance(DAY_AND_INTERVAL_MS);

    world.expect.head().toBe(102n);
    world.expect.deviceStates("A is flagged behind, and B is not", (states) => {
      const a = stateOf(states, "A");
      const b = stateOf(states, "B");
      return (
        a?.cursor === 101n &&
        a.flags.includes("behind") &&
        !a.flags.includes("beyond-retention") &&
        b !== undefined &&
        b.flags.length === 0
      );
    });
  },
  { world: FLAGGED },
);

scenario(
  "SP-200",
  "a device flagged behind is cleared when it reports a cursor equal to the head",
  (world) => {
    stuckBelowHead(world);
    world.advance(DAY_AND_INTERVAL_MS);
    world.expect.that("A is flagged behind", () => flagsOf(world, "A").includes("behind"));
    world.deviceA.restart();
    world.settle();
    world.expect.cursor("A").toBe(102n);
    world.expect.deviceStates(
      "A's report of cursor 101, still below the head, did not clear the flag",
      (states) => {
        const a = stateOf(states, "A");
        return a?.cursor === 101n && a.flags.includes("behind");
      },
    );

    const from = world.run.wire.length;
    world.deviceA.resumeSync();
    world.settleUntil(responseSent("A", "pull-page"));
    const reported = sentBy(world.run.wire.slice(from), "A").at(-1);

    world.expect.wire(
      "A reported cursor 102, the head",
      () => reported !== undefined && cursorOf(reported.request) === 102n,
    );
    world.expect.head().toBe(102n);
    world.expect.deviceStates("A's behind flag has cleared", (states) => {
      const a = stateOf(states, "A");
      return a?.cursor === 102n && a.lag === 0 && a.flags.length === 0;
    });
  },
  { world: FLAGGED },
);

// SP-201.

scenario(
  "SP-201",
  "a last declared cursor below the retention floor is flagged beyond retention",
  (world) => {
    world.settle();
    world.deviceA.crash();
    world.deviceB.edit(F, C2);
    world.settle();
    world.deviceB.edit(F, C3);
    world.settle();
    world.server.runRetention(102n);
    world.expect.deviceStates(
      "A's last declared cursor is 100, and A is not flagged yet",
      (states) => {
        const a = stateOf(states, "A");
        return a?.cursor === 100n && a.flags.length === 0;
      },
    );
    world.advance(HOUR_MS + HELD_MS);

    world.expect.deviceStates(
      "A, below the retention floor 102, is flagged beyond retention, and B is not",
      (states) => {
        const a = stateOf(states, "A");
        const b = stateOf(states, "B");
        return (
          a?.cursor === 100n &&
          a.flags.includes("beyond-retention") &&
          b !== undefined &&
          !b.flags.includes("beyond-retention")
        );
      },
    );
  },
  { world: FLAGGED },
);

// SP-202.

scenario(
  "SP-202",
  "a reported non-empty queue with no acknowledgement for 24 hours is flagged behind",
  (world) => {
    world.settle();
    world.deviceA.edit(F, C2);
    world.settle();
    world.expect.acknowledged("O1");
    world.deviceA.create("notes/g.md", C3);
    world.settleUntil({
      kind: "wire",
      event: "response-arrived",
      device: "A",
      message: "push-result",
    });
    world.deviceA.crash();
    const answer = world.run.wire.filter(
      (record): record is Arrived => record.event === "response-arrived" && record.device === "A",
    );
    world.expect.wire("A's push of its new file was answered content-missing", () => {
      const last = answer.at(-1)?.response;
      return (
        last?.kind === "push-result" &&
        last.results.length === 1 &&
        last.results[0]?.outcome === "content-missing"
      );
    });
    world.expect.deviceStates(
      "the server records A's queue of one, with A's cursor at the head",
      (states) => {
        const a = stateOf(states, "A");
        return (
          a?.report?.queueLength === 1 && a.cursor === 101n && a.lag === 0 && a.flags.length === 0
        );
      },
    );
    world.advance(DAY_AND_INTERVAL_MS);

    world.expect.head().toBe(101n);
    world.expect.deviceStates("A is flagged behind for its queue", (states) => {
      const a = stateOf(states, "A");
      return a?.report?.queueLength === 1 && a.lag === 0 && a.flags.includes("behind");
    });
  },
  { world: FLAGGED },
);

// SP-203.

/** A's reports in the same steps, read where SP-203 compares them. */
function reportsOverADay(world: World): readonly (DeviceState | undefined)[] {
  const read: (DeviceState | undefined)[] = [];
  world.settle();
  world.deviceA.edit(F, C2);
  world.settle();
  world.deviceB.edit(F, C3);
  world.settle();
  world.deviceA.resumeSync();
  world.settle();
  read.push(stateOf(world.run.deviceStates(), "A"));
  world.deviceA.crash();
  world.deviceB.create("notes/g.md", "content g");
  world.settle();
  read.push(stateOf(world.run.deviceStates(), "A"));
  world.advance(DAY_AND_INTERVAL_MS);
  read.push(stateOf(world.run.deviceStates(), "A"));
  return read;
}

function sameState(a: DeviceState | undefined, b: DeviceState | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.cursor === b.cursor &&
    a.lag === b.lag &&
    a.lastContactAt === b.lastContactAt &&
    a.lastRejection === b.lastRejection &&
    a.flags.length === b.flags.length &&
    a.flags.every((flag) => b.flags.includes(flag)) &&
    JSON.stringify(a.report) === JSON.stringify(b.report)
  );
}

scenario(
  "SP-203",
  "a device clock 10 years ahead leaves the recorded times, lag and flags unchanged",
  (world) => {
    const skewed = reportsOverADay(world);
    // The same steps in a world whose device clocks read the virtual time.
    const reference = new World({ baseline: true, ...FLAGGED });
    const correct = reportsOverADay(reference);
    reference.finish();

    world.expect.that(
      "A's clock read 10 years ahead throughout, and B's read the virtual time",
      (truth) =>
        world.run.driver.clocks.readingMs("A", truth.nowMs) === truth.nowMs + TEN_YEARS_MS &&
        world.run.driver.clocks.readingMs("B", truth.nowMs) === truth.nowMs,
    );
    world.expect.that(
      "the reference world's clocks were correct",
      (truth) => reference.run.driver.clocks.readingMs("A", truth.nowMs) === truth.nowMs,
    );
    world.expect.deviceStates(
      "A's last contact time is the server's clock, never A's",
      (states) => {
        const at = stateOf(states, "A")?.lastContactAt ?? null;
        return at !== null && at < TEN_YEARS_MS;
      },
    );
    world.expect.that(
      "after A's reports, A's recorded times, lag and flags equal those of a correct clock",
      () => sameState(skewed[0], correct[0]),
    );
    world.expect.that(
      "with A behind the head, A's recorded state equals that of a correct clock",
      () => sameState(skewed[1], correct[1]),
    );
    world.expect.that(
      "24 hours later, A is flagged behind exactly as with a correct clock",
      () => sameState(skewed[2], correct[2]) && (skewed[2]?.flags ?? []).includes("behind"),
    );
  },
  {
    world: {
      ...FLAGGED,
      faults: {
        registrations: [clockAhead("A", TEN_YEARS_MS)],
        enabled: ["device-a-clock-ahead"],
      },
    },
  },
);

// SP-204 to SP-207.

scenario(
  "SP-204",
  "an empty queue, nothing blocked, held or missing, and a pull at the head is synced",
  (world) => {
    world.settle();
    world.deviceB.edit(F, C2);
    world.settle();
    const pages = world.run.wire.filter(
      (record): record is Arrived =>
        record.event === "response-arrived" &&
        record.device === "A" &&
        record.response.kind === "pull-page",
    );
    const last = pages.at(-1)?.response as PullPage | undefined;

    world.expect.queue("A").toHaveLength(0);
    world.expect.that(
      "A holds no blocked, held or missing item",
      (truth) => (deviceOf(truth, "A")?.items ?? []).length === 0,
    );
    world.expect.wire(
      "A's latest pull response showed its cursor at the head in the current epoch",
      () =>
        last !== undefined &&
        !last.more &&
        last.end.seq === last.head.seq &&
        last.head.seq === 101n &&
        last.head.epoch === BASELINE_EPOCH,
    );
    world.expect.cursor("A").toBe(101n);
    world.expect.deviceFile("A", F).toHold(C2);
    world.expect.shownStatus("A", "A's state is synced", (status) => status?.state === "synced");
  },
);

scenario(
  "SP-205",
  "an empty queue at the head with one held item is not synced and names the held item",
  (world) => {
    world.settle();
    world.deviceA.crash();
    world.deviceB.remove(F);
    world.settle();
    world.wipeDevice("A");
    world.deviceA.restart();
    world.settle();

    world.expect.queue("A").toHaveLength(0);
    world.expect.head().toBe(101n);
    world.expect.cursor("A").toBe(101n);
    world.expect.that("A holds exactly one held item, C1 at notes/a.md", (truth) => {
      const items = deviceOf(truth, "A")?.items ?? [];
      return (
        items.length === 1 &&
        items[0]?.kind === "held" &&
        items[0].path === F &&
        items[0].contentHash === contentHash(BASELINE_CONTENT)
      );
    });
    world.expect.shownStatus(
      "A",
      "A's state is not synced, and it names one held item to review",
      (status) =>
        status !== null &&
        status.state !== "synced" &&
        status.detail.heldCount === 1 &&
        status.detail.nextStep === "review-held-items",
    );
  },
);

scenario(
  "SP-206",
  "one edit blocked by path-collision is error, and A says what to do",
  (world) => {
    world.settle();
    const upper = "Daily/N.md" as VaultPath;
    world.deviceB.create(upper, C3);
    world.settle();
    world.deviceA.create("daily/n.md", C2);
    world.settle();

    world.expect.outcome("O2", "path-collision");
    world.expect.that("A holds exactly one blocked item, at daily/n.md", (truth) => {
      const items = deviceOf(truth, "A")?.items ?? [];
      return items.length === 1 && items[0]?.kind === "blocked" && items[0].path === "daily/n.md";
    });
    world.expect.userNotified("A", "blocked-item", "path-collision");
    world.expect.shownStatus(
      "A",
      "A's state is error, saying to resolve the blocked item",
      (status) =>
        status?.state === "error" &&
        status.detail.blockedCount === 1 &&
        status.detail.nextStep === "resolve-blocked-items",
    );
  },
);

scenario("SP-207", "a last request with no response is offline, with the queue length", (world) => {
  world.settle();
  world.network.fault({ from: "A", kind: "push" }, { kind: "drop" });
  world.deviceA.edit(F, C2);
  world.advance(REPLY_TIMEOUT_MS);
  const sent = sentBy(world.run.wire, "A");
  const last = sent.at(-1);

  world.expect.wire(
    "A's last request was a push that received no response",
    (wire) =>
      last !== undefined &&
      last.request.kind === "push" &&
      !wire.some(
        (record) =>
          record.event === "response-arrived" && record.device === "A" && record.at > last.at,
      ),
  );
  world.expect.queue("A").toHaveLength(1);
  world.expect.shownStatus(
    "A",
    "A's state is offline, reporting a queue of one",
    (status) => status?.state === "offline" && status.detail.queueLength === 1,
  );
});
