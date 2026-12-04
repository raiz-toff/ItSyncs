/**
 * User Story 7: upgrades never strand a device. Protocol versions, the encryption-envelope field
 * and a mixed-version pair (T235: SP-173 to SP-176, SP-181 to SP-183; T236: SP-177 to SP-180).
 *
 * No previous protocol version has shipped (FR-087), so every N-1 scenario registers the synthetic
 * version 0 of the kernel's test code (`versionZero`): N is version 1, N-1 is version 0. Version 0
 * carries no envelope field, presents an entry with bare revision IDs and a `deleted` flag, and
 * cannot represent a path outside printable ASCII. A device named in `versionZero` supports exactly
 * the versions given; every other device supports version 1.
 *
 * Readings the spec leaves open, taken conservatively:
 * - When a device reads the server's capabilities: only a device that supports more than one
 *   version asks, once per run of its machine, before its first sequenced request. So SP-176 and
 *   SP-183 restart A, and A asks as it starts again. The exchange is read from the run's record of
 *   capabilities requests and answers as they crossed the wire.
 * - SP-176: N is the current version 1, and N+1 is a version 2 that no server has shipped. The
 *   server keeps the shipped registry of version 1 alone. Without the capabilities, A would send at
 *   2 and be refused `version-unsupported` first, so the scenario also checks that never happens.
 * - SP-183: the server supports version 0 as the previous version, and A supports 0 and 1, so it
 *   has a choice to make and asks.
 * - SP-175: version numbers are non-negative (W3), so with version 1 current no version two below
 *   it exists. A server that supports version 1 alone and a device that supports version 0 alone
 *   stand for "a version the server does not support, below its oldest". A starts at version 1,
 *   because a device that cannot sync never lets the baseline settle, and is switched to version 0
 *   while down.
 * - A device that stops syncing never settles, so SP-175 and SP-182 wait for the rejection, make
 *   their assertions, and then let A sync again (an upgrade, or a restart once the rewritten push
 *   has gone) so the run can heal and settle, as SP-119 does.
 * - SP-181: a version 1 operation must carry `envelope: null` today (the codec reads an absent
 *   field as malformed), so the push with the field absent is a version 0 device's.
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F at
 * `notes/a.md` at R1 holding C1.
 */
import type {
  CapabilitiesResponse,
  DeviceId,
  OperationResult,
  PresentedEntry,
  PullPage,
  Rejection,
  Request,
  Response,
  VaultPath,
} from "@obsidockd/protocol";
import {
  type CapabilitiesWireRecord,
  SCRIPTED_CHUNK_SIZE,
  type TrueState,
  type WireRecord,
} from "@obsidockd/sim-kernel";
import { BASELINE_CONTENT, BASELINE_PATH } from "#src/baseline.js";
import { scenario } from "#src/scenario.js";
import { VERSION_ZERO, versionZero } from "#src/versions.js";
import { contentHash, responseArrived, responseSent, type World } from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const C3 = "content three";
const C4 = "content four";
const F: VaultPath = BASELINE_PATH;
const MOVED = "notes/b.md";
const G = "notes/g.md";
/** A path version 0 cannot represent. */
const ACCENTED = "notes/café.md";
const CURRENT = 1;
/** A version no server has shipped: N+1 when N is the current version (SP-176). */
const NEXT = CURRENT + 1;

/** Long enough for another device's whole edit, push, upload and commit to land first. */
const HELD_MS = 3_000;
/** Long enough for a device to react to a rejection that stops it. */
const REACT_MS = 1_000;

// Reading the wire.

function requestsBy(wire: readonly WireRecord[], device: DeviceId): Request[] {
  return wire.flatMap((r) =>
    r.event === "request-sent" && r.device === device ? [r.request] : [],
  );
}

function arrivedAt(wire: readonly WireRecord[], device: DeviceId): Response[] {
  return wire.flatMap((r) =>
    r.event === "response-arrived" && r.device === device ? [r.response] : [],
  );
}

function sentTo(wire: readonly WireRecord[], device: DeviceId): Response[] {
  return wire.flatMap((r) =>
    r.event === "response-sent" && r.device === device ? [r.response] : [],
  );
}

function resultsAt(wire: readonly WireRecord[], device: DeviceId): OperationResult[] {
  return arrivedAt(wire, device).flatMap((response) =>
    response.kind === "push-result" ? response.results : [],
  );
}

function decided(result: OperationResult): boolean {
  return result.outcome !== "content-missing";
}

/** Every version the device's requests stated. */
function versionsSent(wire: readonly WireRecord[], device: DeviceId): Set<number> {
  return new Set(requestsBy(wire, device).map((request) => request.version));
}

// Reading true state.

function liveAt(truth: TrueState, path: string): boolean {
  const files = new Map<string, { ordinal: number; path: string; state: string }>();
  for (const revision of truth.server.revisions) {
    const known = files.get(revision.file);
    if (known === undefined || revision.ordinal > known.ordinal) files.set(revision.file, revision);
  }
  return [...files.values()].some((latest) => latest.path === path && latest.state === "live");
}

/** The path of the live server file holding this content, other than `except`. */
function livePathHolding(truth: TrueState, content: string, except?: string): string | null {
  const hash = contentHash(content);
  const latest = new Map<string, (typeof truth.server.revisions)[number]>();
  for (const revision of truth.server.revisions) {
    const known = latest.get(revision.file);
    if (known === undefined || revision.ordinal > known.ordinal)
      latest.set(revision.file, revision);
  }
  for (const revision of latest.values()) {
    if (revision.state === "live" && revision.contentHash === hash && revision.path !== except) {
      return revision.path;
    }
  }
  return null;
}

function blockedHolding(truth: TrueState, device: DeviceId, path: string): boolean {
  const local = truth.devices.find((candidate) => candidate.device === device);
  return (local?.items ?? []).some((item) => item.kind === "blocked" && item.path === path);
}

/** Holds a device's next push on the network, so changes made meanwhile reach the server first. */
function delayNextPush(world: World, device: DeviceId): void {
  world.network.fault(
    { channel: "request", from: device, to: "server", kind: "push" },
    { kind: "delay", byMs: HELD_MS },
  );
}

// T235: version negotiation and the encryption-envelope field.

scenario(
  "SP-173",
  "a request at the current version is served and the response states it",
  (world) => {
    world.deviceA.edit(F, C2);
    world.settle();
    world.expect.wire("A to send every request at the current version", (wire) => {
      const versions = versionsSent(wire, "A");
      return versions.size === 1 && versions.has(CURRENT);
    });
    world.expect.wire("every response to A to state the current version", (wire) => {
      const answers = arrivedAt(wire, "A");
      return answers.length > 0 && answers.every((response) => response.version === CURRENT);
    });
    world.expect.wire("A's push to be served", (wire) =>
      resultsAt(wire, "A").some((result) => result.outcome === "committed"),
    );
    world.expect.serverFile(F).toHold(C2);
  },
  { world: { protocol: versionZero({}) } },
);

scenario(
  "SP-174",
  "a request at the previous version is served with that version's semantics and says so",
  (world) => {
    world.deviceA.edit(F, C2);
    world.settle();
    world.deviceB.create(G, C3);
    world.settle();
    world.expect.wire("A to send every request at version N-1", (wire) => {
      const versions = versionsSent(wire, "A");
      return versions.size === 1 && versions.has(VERSION_ZERO);
    });
    world.expect.wire("every response to A to state version N-1", (wire) => {
      const answers = arrivedAt(wire, "A");
      return answers.length > 0 && answers.every((response) => response.version === VERSION_ZERO);
    });
    world.expect.wire("A's push at N-1 to be served", (wire) =>
      resultsAt(wire, "A").some((result) => result.outcome === "committed"),
    );
    world.expect.wire("the pages sent to A to present entries in the form of N-1", (wire) => {
      const entries = sentTo(wire, "A").flatMap((response) =>
        response.kind === "pull-page" ? (response.entries as unknown as object[]) : [],
      );
      return (
        entries.length > 0 && entries.every((entry) => !("envelope" in entry) && "epoch" in entry)
      );
    });
    world.expect.serverFile(F).toHold(C2);
    world.expect.deviceFile("A", G).toHold(C3);
  },
  { world: { protocol: versionZero({ A: [VERSION_ZERO] }) } },
);

scenario(
  "SP-175",
  "a request at an unsupported version is rejected naming the supported versions, and A keeps everything",
  (world) => {
    // While the app is closed the user saves C2 and the app is replaced by one that speaks only a
    // version the server does not support. At start A queues C2 and sends at that version.
    world.deviceA.crash();
    world.deviceA.edit(F, C2);
    world.deviceA.protocolVersions([VERSION_ZERO]);
    const from = world.run.wire.length;
    world.deviceA.restart();
    world.settleUntil(responseArrived("A", "rejection"));
    world.advance(REACT_MS);
    world.expect.wire("A to send its requests at a version the server does not support", (wire) => {
      const sent = requestsBy(wire.slice(from), "A");
      return sent.length > 0 && sent.every((request) => request.version === VERSION_ZERO);
    });
    world.expect.wire(
      "A's request to be rejected with version-unsupported naming the supported versions",
      (wire) =>
        arrivedAt(wire, "A").some(
          (response) =>
            response.kind === "rejection" &&
            response.code === "version-unsupported" &&
            JSON.stringify((response as Rejection).supportedVersions) === JSON.stringify([CURRENT]),
        ),
    );
    world.expect.wire("A not to start a cold-start reconcile", (wire) =>
      requestsBy(wire.slice(from), "A").every((request) => request.kind !== "cold-start-begin"),
    );
    world.expect.head().toBe(100n);
    world.expect.serverFile(F).toHold(C1);
    world.expect.deviceFile("A", F).toHold(C2);
    world.expect.queue("A").toHaveLength(1);
    world.expect.userNotified("A", "stop-update", "version-unsupported");
    // The user updates the app: A then sends its queued edit at the current version.
    world.deviceA.crash();
    world.deviceA.protocolVersions([CURRENT]);
    world.deviceA.restart();
    world.settle();
    world.expect.serverFile(F).toHold(C2);
  },
  { world: { protocol: versionZero({}, "current-only") } },
);

scenario(
  "SP-181",
  "an edit with the encryption-envelope field absent follows the normal rules and its entry records the field empty",
  (world) => {
    world.deviceA.edit(F, C2);
    world.settle();
    world.expect.wire("A's push to carry no envelope field on its operation", (wire) => {
      const pushes = requestsBy(wire, "A").filter((request) => request.kind === "push");
      return pushes.length > 0 && pushes.every((push) => push.version === VERSION_ZERO);
    });
    world.expect.outcome("O1", "committed");
    world.expect.serverFile(F).toHold(C2);
    world.expect.wire("B's page to record the entry's envelope field as empty", (wire) =>
      arrivedAt(wire, "B").some(
        (response) =>
          response.kind === "pull-page" &&
          response.entries.some(
            (entry: PresentedEntry) => entry.seq === 101n && entry.envelope === null,
          ),
      ),
    );
  },
  { world: { protocol: versionZero({ A: [VERSION_ZERO] }) } },
);

scenario(
  "SP-182",
  "an operation whose encryption-envelope field is not empty is rejected and none of it is applied",
  (world) => {
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "push" },
      { kind: "rewrite", set: [{ path: ["operations", 0, "envelope"], value: "sealed" }] },
    );
    world.deviceA.edit(F, C2);
    world.settleUntil(responseArrived("A", "rejection"));
    world.advance(REACT_MS);
    world.expect.wire("A's push to be rejected with envelope-unsupported", (wire) =>
      arrivedAt(wire, "A").some(
        (response) => response.kind === "rejection" && response.code === "envelope-unsupported",
      ),
    );
    world.expect.head().toBe(100n);
    world.expect.serverFile(F).toHold(C1);
    world.expect.noOutcome("O1");
    // The app starts again and A's next push carries an empty envelope.
    world.deviceA.crash();
    world.deviceA.restart();
    world.settle();
    world.expect.serverFile(F).toHold(C2);
  },
);

// T235: the capabilities exchange (FR-094).

/** The capabilities records that concern one device. */
function capabilitiesOf(
  records: readonly CapabilitiesWireRecord[],
  device: DeviceId,
): CapabilitiesWireRecord[] {
  return records.filter((record) => record.device === device);
}

/** The answers the server sent to a device. */
function answersSentTo(
  records: readonly CapabilitiesWireRecord[],
  device: DeviceId,
): CapabilitiesResponse[] {
  return capabilitiesOf(records, device).flatMap((record) =>
    record.event === "capabilities-sent" ? [record.capabilities] : [],
  );
}

scenario(
  "SP-176",
  "a device that supports N+1 and N reads the server's capabilities and sends at N",
  (world) => {
    // A restarts, so its machine runs again and reads the server's capabilities before it sends.
    world.deviceA.crash();
    world.deviceA.edit(F, C2);
    const fromWire = world.run.wire.length;
    const fromCapabilities = world.run.capabilitiesWire.length;
    world.deviceA.restart();
    world.settle();
    const firstRequestAt = world.run.wire
      .slice(fromWire)
      .find((record) => record.event === "request-sent" && record.device === "A")?.at;
    world.expect.capabilities(
      "A to ask for the server's capabilities, and the answer to reach it before its first request",
      (records) => {
        const mine = capabilitiesOf(records.slice(fromCapabilities), "A");
        const asked = mine.find((record) => record.event === "capabilities-request-sent");
        const arrived = mine.find((record) => record.event === "capabilities-arrived");
        return (
          asked !== undefined &&
          arrived !== undefined &&
          arrived.capabilities.currentVersion === CURRENT &&
          firstRequestAt !== undefined &&
          arrived.at <= firstRequestAt
        );
      },
    );
    world.expect.wire("A to send its requests at version N", (wire) => {
      const sent = requestsBy(wire.slice(fromWire), "A");
      return sent.length > 0 && sent.every((request) => request.version === CURRENT);
    });
    world.expect.wire("A never to be refused version-unsupported", (wire) =>
      arrivedAt(wire, "A").every(
        (response) => response.kind !== "rejection" || response.code !== "version-unsupported",
      ),
    );
    world.expect.serverFile(F).toHold(C2);
  },
  { world: { protocol: versionZero({ A: [CURRENT, NEXT] }, "current-only") } },
);

scenario(
  "SP-183",
  "the capabilities response states the current and previous versions, the chunk size and single-host",
  (world) => {
    world.deviceA.crash();
    const from = world.run.capabilitiesWire.length;
    world.deviceA.restart();
    world.settle();
    world.expect.capabilities("A to request the server's capabilities", (records) =>
      capabilitiesOf(records.slice(from), "A").some(
        (record) => record.event === "capabilities-request-sent",
      ),
    );
    world.expect.capabilities(
      "the response to state current version N, previous version N-1, the chunk size and single-host",
      (records) => {
        const answers = answersSentTo(records.slice(from), "A");
        return (
          answers.length > 0 &&
          answers.every(
            (answer) =>
              answer.currentVersion === CURRENT &&
              answer.previousVersion === VERSION_ZERO &&
              answer.chunkSize === SCRIPTED_CHUNK_SIZE &&
              answer.singleHost === true,
          )
        );
      },
    );
    world.expect.capabilities("A to receive the response as the server sent it", (records) => {
      const mine = capabilitiesOf(records.slice(from), "A");
      const sent = answersSentTo(mine, "A");
      const arrived = mine.flatMap((record) =>
        record.event === "capabilities-arrived" ? [record.capabilities] : [],
      );
      return arrived.length > 0 && JSON.stringify(arrived) === JSON.stringify(sent);
    });
  },
  { world: { protocol: versionZero({ A: [VERSION_ZERO, CURRENT] }) } },
);

// T236: a mixed-version pair converging.

scenario(
  "SP-177",
  "a device at N and one at N-1 edit, copy, move, create and delete, and converge",
  (world) => {
    // A edits F to C2 with base R1, and it commits first; B's edit to C3, also based on R1, is stale.
    delayNextPush(world, "B");
    world.deviceA.edit(F, C2);
    world.deviceB.edit(F, C3);
    world.settleUntil(responseArrived("B", "push-result"));
    // B resolves the stale edit with a conflict copy holding C3.
    world.settle();
    world.deviceA.move(F, MOVED);
    world.settle();
    world.deviceB.create(G, C4);
    world.settle();
    world.deviceA.remove(G);
    world.settle();

    world.expect.wire("B's edit to come back stale", (wire) =>
      resultsAt(wire, "B").some((result) => result.outcome === "stale"),
    );
    world.expect.wire("B to push a conflict copy", (wire) =>
      requestsBy(wire, "B").some(
        (request) =>
          request.kind === "push" &&
          request.operations.some((operation) => operation.kind === "conflict-copy"),
      ),
    );
    world.expect.wire("B to send at N-1 and A at N", (wire) => {
      const a = versionsSent(wire, "A");
      const b = versionsSent(wire, "B");
      return a.size === 1 && a.has(CURRENT) && b.size === 1 && b.has(VERSION_ZERO);
    });
    world.expect.serverFile(MOVED).toHold(C2);
    world.expect.deviceFile("A", MOVED).toHold(C2);
    world.expect.deviceFile("B", MOVED).toHold(C2);
    world.expect.that(
      "the conflict copy with C3 to be live on the server and on A and B",
      (truth) => {
        const copy = livePathHolding(truth, C3);
        if (copy === null) return false;
        return ["A", "B"].every((device) => {
          const local = truth.devices.find((candidate) => candidate.device === device);
          return (local?.files ?? []).some(
            (file) => file.path === copy && file.contentHash === contentHash(C3),
          );
        });
      },
    );
    world.expect.that("G to be deleted on the server", (truth) => !liveAt(truth, G));
    world.expect.serverFile(G).toBeAbsent();
    world.expect.deviceFile("A", G).toBeAbsent();
    world.expect.deviceFile("B", G).toBeAbsent();
  },
  { world: { protocol: versionZero({ B: [VERSION_ZERO] }) } },
);

scenario(
  "SP-178",
  "an edit at N-1 with a superseded base is stale, as at N",
  (world) => {
    // A at N commits R2 while B (N-1) and C (N) hold edits based on R1.
    delayNextPush(world, "B");
    delayNextPush(world, "C");
    world.deviceA.edit(F, C2);
    world.deviceB.edit(F, C3);
    world.device("C").edit(F, C4);
    world.settleUntil(responseArrived("B", "push-result"));
    world.settleUntil(responseArrived("C", "push-result"));
    const first = (device: DeviceId) =>
      resultsAt(world.run.wire, device).filter(decided)[0] ?? null;
    world.expect.wire(
      "B's push to state version N-1 and C's version N",
      (wire) =>
        requestsBy(wire, "B").every((request) => request.version === VERSION_ZERO) &&
        requestsBy(wire, "C").every((request) => request.version === CURRENT),
    );
    world.expect.wire("B's edit at N-1 to be stale", () => first("B")?.outcome === "stale");
    world.expect.wire("a device at N to receive the same outcome", () => {
      const b = first("B");
      const c = first("C");
      if (b === null || c === null) return false;
      const { operationId: _b, ...fromB } = b;
      const { operationId: _c, ...fromC } = c;
      return c.outcome === "stale" && JSON.stringify(fromB) === JSON.stringify(fromC);
    });
  },
  { world: { devices: ["A", "B", "C"], protocol: versionZero({ B: [VERSION_ZERO] }) } },
);

scenario(
  "SP-179",
  "an operation committed at N-1 and retried at N after an upgrade returns its original outcome",
  (world) => {
    // A, at N-1, sends O1. It is committed, and its result is lost on the way back.
    world.network.fault(
      // The first push-result asks for the content; the second decides O1.
      { channel: "response", from: "server", to: "A", kind: "push-result", nth: 2 },
      { kind: "drop" },
    );
    world.deviceA.edit(F, C2);
    world.settleUntil(responseSent("A", "push-result", 2));
    // A is upgraded to N before it retries, and retries O1 at N.
    world.deviceA.crash();
    world.deviceA.protocolVersions([CURRENT]);
    world.deviceA.restart();
    world.settle();
    const pushes = () => requestsBy(world.run.wire, "A").filter((r) => r.kind === "push");
    const atZero = () =>
      sentTo(world.run.wire, "A").find(
        (r) => r.kind === "push-result" && r.version === VERSION_ZERO && r.results.some(decided),
      );
    world.expect.wire("O1 to be sent first at N-1 and retried at N", () => {
      const all = pushes();
      const o1 = all[0]?.kind === "push" ? all[0].operations[0]?.operationId : undefined;
      return (
        all[0]?.version === VERSION_ZERO &&
        all.some(
          (p) =>
            p.version === CURRENT &&
            p.kind === "push" &&
            p.operations.some((op) => op.operationId === o1),
        )
      );
    });
    world.expect.wire("the retry at N to return the original outcome", (wire) => {
      const first = atZero();
      if (first?.kind !== "push-result") return false;
      const original = first.results.find(decided);
      const retried = resultsAt(wire, "A").find(
        (r) => r.operationId === original?.operationId && decided(r),
      );
      const text = (v: unknown) =>
        JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}` : x));
      return original?.outcome === "committed" && text(retried) === text(original);
    });
    world.expect.outcome("O1", "committed");
    world.expect.head().toBe(101n);
    world.expect.revisionsHolding(C2).toHaveLength(1);
  },
  { world: { protocol: versionZero({ A: [VERSION_ZERO] }) } },
);

scenario(
  "SP-180",
  "an operation the previous version cannot represent is not-representable while B is at N-1",
  (world) => {
    world.deviceA.create(ACCENTED, C2);
    world.settle();
    world.deviceA.edit(F, C3);
    world.settle();
    world.expect.outcome("O1", "not-representable");
    world.expect.serverFile(ACCENTED).toBeAbsent();
    world.expect.revisionsHolding(C2).toHaveLength(0);
    world.expect.deviceFile("A", ACCENTED).toHold(C2);
    world.expect.that("A to keep the content as a blocked item", (truth) =>
      blockedHolding(truth, "A", ACCENTED),
    );
    world.expect.wire("B to continue to pull at N-1", (wire) =>
      arrivedAt(wire, "B").some(
        (response) =>
          response.kind === "pull-page" &&
          response.version === VERSION_ZERO &&
          (response as PullPage).entries.length > 0,
      ),
    );
    world.expect.deviceFile("B", F).toHold(C3);
  },
  { world: { protocol: versionZero({ B: [VERSION_ZERO] }) } },
);
