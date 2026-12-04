/**
 * User Story 8: large files and flaky networks. Resumable, verified and vault-scoped transfers
 * (T241: SP-184 to SP-192), and lost, duplicated and reordered hints (T242: SP-193 to SP-197).
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the server store's durable records
 * and the messages that really crossed the wire, never what a machine says about itself.
 *
 * How each state is made.
 * - Scripted runs move content in chunks and ranges of 64 bytes, so "10 chunks" is content of 640
 *   bytes, and the spec's chunk numbers 1 to 10 are indexes 0 to 9 on the wire. The wire records
 *   sequenced requests only, so chunks and ranges are read from the server's answers: the server
 *   answers every transfer that reaches it.
 * - A dropped chunk or range is a `drop` fault on that request. No answer comes, so the device's
 *   reply timer (FR-145) fails the transfer as a lost connection and the device tries again later.
 * - A chunk whose bytes do not match is a `rewrite` of the request's bytes on the wire (SP-185). A
 *   chunk whose bytes match its own hash but whose assembly does not match the content hash is a
 *   rewrite of both the bytes and the chunk hash (SP-186).
 * - An expired session (SP-188): A's 7th chunk is delayed by more than 7 days and A goes down just
 *   after sending it, so nothing else touches the session. B is down for that time as well, so the
 *   week passes with no traffic. The chunk then reaches the server, whose answer is lost with A's
 *   connection, and A, restarted, is told of the expiry by its next status.
 * - An epoch change during an upload (SP-189): A's 6th chunk answer is delayed, the server goes down
 *   letting it through, is restored to head 100 with its evidence kept, so it comes back under E2,
 *   and the owner confirms the device list. The delayed answer then reaches A, and A's 7th chunk,
 *   carrying E1, reaches the server under E2. The restore puts back the server's state at head 100,
 *   from before A's session was opened, so A's session is not on record under either epoch.
 * - Another vault's content (SP-191) is seeded into vault `vault-2` of the server store; the world
 *   itself serves one vault.
 * - Hints: every hint to B is lost with B's hint channel down (SP-193); the same hint arrives three
 *   times with a `duplicate` fault while B's first page is delayed (SP-194); the hint naming 105 is
 *   delayed until after the one naming 110 (SP-195). The server records each hint as it sends it,
 *   at the flush, before it answers the push.
 * - SP-197: the hint reaching B is rewritten on the wire to carry an epoch other than E1, while the
 *   server stays at E1, so B's pull is answered with a page. A real E2 hint after a restore cannot
 *   be made yet: after a server restart B is hinted only once its live connection registers again,
 *   which needs the live-update work (T198 and the open "register on reconnect" follow-up).
 */
import type { DeviceId, Request, Response, Seq, UploadStatusResponse } from "@obsidockd/protocol";
import { sha256ContentHash, toByteSize } from "@obsidockd/protocol";
import { SCRIPTED_VAULT, type WireRecord } from "@obsidockd/sim-kernel";
import { BASELINE_EPOCH, BASELINE_PATH } from "#src/baseline.js";
import { scenario } from "#src/scenario.js";
import {
  contentBytes,
  contentHash,
  requestSent,
  responseArrived,
  responseSent,
  type World,
} from "#src/world.js";

const F = BASELINE_PATH;
const G = "notes/g.md";
const G_CONTENT = "content of g";
const CHUNK = 64;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Long enough for a device to act on a response, and shorter than the reply timer. */
const REACT_MS = 1_000;

/** Content of `chunks` chunks of 64 bytes, distinct for each label. */
function large(label: string, chunks = 10): string {
  let out = "";
  while (out.length < chunks * CHUNK) out += `${label}:${out.length.toString(36)};`;
  return out.slice(0, chunks * CHUNK);
}

const C2 = large("content two");

type Sent = Extract<WireRecord, { event: "request-sent" }>;
type Served = Extract<WireRecord, { event: "response-sent" }>;

/** The sequenced requests a device sent. */
function requestsOf(wire: readonly WireRecord[], device: DeviceId): Request[] {
  return wire
    .filter((record): record is Sent => record.event === "request-sent" && record.device === device)
    .map((record) => record.request);
}

/** What the server sent on a device's connections; null for a connection that has gone. */
function servedTo(wire: readonly WireRecord[], device: DeviceId | null): Response[] {
  return wire
    .filter((record): record is Served => record.event === "response-sent")
    .filter((record) => record.device === device)
    .map((record) => record.response);
}

/**
 * The chunk each of the server's `upload-chunk` answers to a device took in, in order, or -1 for a
 * chunk it did not take. Each chunk it takes in adds exactly that index to the chunks it reports.
 */
function chunksTaken(wire: readonly WireRecord[], device: DeviceId): number[] {
  let held: readonly number[] = [];
  const taken: number[] = [];
  for (const response of servedTo(wire, device)) {
    if (response.kind === "upload-status") held = response.receivedChunks;
    if (response.kind !== "upload-chunk") continue;
    const added = response.receivedChunks.filter((index) => !held.includes(index));
    taken.push(response.accepted && added.length === 1 ? (added[0] as number) : -1);
    held = response.receivedChunks;
  }
  return taken;
}

/** The offsets of the download ranges the server sent a device, in order. */
function offsetsServed(wire: readonly WireRecord[], device: DeviceId): number[] {
  return servedTo(wire, device).flatMap((response) =>
    response.kind === "download" ? [response.offset] : [],
  );
}

function statusesTo(wire: readonly WireRecord[], device: DeviceId): UploadStatusResponse[] {
  return servedTo(wire, device).filter(
    (response): response is UploadStatusResponse => response.kind === "upload-status",
  );
}

function pushOutcomes(wire: readonly WireRecord[], device: DeviceId): string[] {
  return servedTo(wire, device).flatMap((response) =>
    response.kind === "push-result" ? response.results.map((result) => result.outcome) : [],
  );
}

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from }, (_, i) => from + i);

/** A device's upload sessions on record in the world's vault, whatever their epoch. */
function sessionsOf(world: World, device: DeviceId) {
  return [...world.run.serverTables().uploads.values()].filter(
    (record) => record.session.deviceId === device && record.session.vaultId === SCRIPTED_VAULT,
  );
}

function blobHeld(world: World, vault: string, content: string): boolean {
  return world.run.serverTables().blobs.has(`${vault}\u0000${contentHash(content)}`);
}

// T241: resumable, verified and vault-scoped transfers.

scenario(
  "SP-184",
  "after chunks 1 to 6 of 10 and a dropped connection, the server reports 1 to 6 and A sends only 7 to 10",
  (world) => {
    // A's 7th chunk is lost with its connection.
    world.network.fault(
      { channel: "transfer-request", from: "A", kind: "upload-chunk", nth: 7 },
      { kind: "drop" },
    );
    world.deviceA.edit(F, C2);
    world.settleUntil(responseSent("A", "upload-chunk", 6));
    // A sends its 7th chunk and waits for an answer that never comes.
    world.advance(REACT_MS);
    const dropped = world.run.wire.length;
    world.settle();
    const after = world.run.wire.slice(dropped);

    world.expect.wire("the server took in chunks 1 to 6, and nothing more reached it", (wire) => {
      return chunksTaken(wire.slice(0, dropped), "A").join() === range(0, 6).join();
    });
    world.expect.wire("A asked the server what it holds, and it reported chunks 1 to 6", () => {
      const status = statusesTo(after, "A")[0];
      return status?.state === "open" && status.receivedChunks.join() === range(0, 6).join();
    });
    world.expect.wire("A then sent only chunks 7 to 10", () => {
      return chunksTaken(after, "A").join() === range(6, 10).join();
    });
    world.expect.outcome("O1", "committed");
    world.expect.serverFile(F).toHold(C2);
  },
);

scenario(
  "SP-185",
  "a chunk whose bytes do not match its hash is refused, recorded nowhere, and reported missing",
  (world) => {
    const damaged = Buffer.from("X".repeat(CHUNK)).toString("base64");
    world.network.fault(
      { channel: "transfer-request", from: "A", kind: "upload-chunk", nth: 1 },
      { kind: "rewrite", set: [{ path: ["bytes"], value: damaged }] },
    );
    world.deviceA.edit(F, C2);
    world.settleUntil(responseSent("A", "upload-chunk"));
    const answer = servedTo(world.run.wire, "A").at(-1);
    const sessions = sessionsOf(world, "A");

    world.expect.wire("the server refused the chunk and reports it missing", () => {
      return (
        answer?.kind === "upload-chunk" &&
        !answer.accepted &&
        answer.state === "open" &&
        !answer.receivedChunks.includes(0)
      );
    });
    world.expect.that("the server recorded nothing for it", () => {
      return (
        sessions.length === 1 &&
        sessions[0]?.session.received.length === 0 &&
        sessions[0].chunks.size === 0
      );
    });
    world.settle();
    world.expect.outcome("O1", "committed");
    world.expect.serverFile(F).toHold(C2);
  },
);

scenario(
  "SP-186",
  "assembled content that does not match its hash is refused, nothing commits it, and the edit stays queued",
  (world) => {
    // Each of A's first three chunks carries other bytes with their own correct hash, so the chunk
    // verifies and only the assembled content fails. A tries 3 times, then waits for its retry timer.
    const C = "content two";
    const other = "content tw0";
    for (const nth of [1, 2, 3]) {
      world.network.fault(
        { channel: "transfer-request", from: "A", kind: "upload-chunk", nth },
        {
          kind: "rewrite",
          set: [
            { path: ["bytes"], value: Buffer.from(other).toString("base64") },
            { path: ["chunkHash"], value: sha256ContentHash(contentBytes(other)) },
          ],
        },
      );
    }
    world.deviceA.edit(F, C);
    world.settleUntil(responseSent("A", "upload-chunk", 3));
    world.advance(REACT_MS);
    const answers = servedTo(world.run.wire, "A").filter((r) => r.kind === "upload-chunk");

    world.expect.wire("every upload completed and was refused: assembled-hash-mismatch", () => {
      return (
        answers.length === 3 &&
        answers.every(
          (r) => r.kind === "upload-chunk" && r.accepted && r.state === "assembled-hash-mismatch",
        )
      );
    });
    world.expect.that("the server holds no such content", () => {
      return !blobHeld(world, SCRIPTED_VAULT, C);
    });
    world.expect.revisionsHolding(C).toHaveLength(0);
    world.expect.journal().toHaveLength(1);
    world.expect.wire("no operation of A's was committed", (wire) => {
      return !pushOutcomes(wire, "A").includes("committed");
    });
    world.expect.queue("A").toHaveLength(1);
    world.expect.deviceFile("A", F).toHold(C);
    world.settle();
    world.expect.outcome("O1", "committed");
    world.expect.serverFile(F).toHold(C);
  },
);

scenario(
  "SP-187",
  "a push naming content of which 6 of 10 chunks were uploaded is content-missing, with no revision",
  (world) => {
    world.network.fault(
      { channel: "transfer-request", from: "A", kind: "upload-chunk", nth: 7 },
      { kind: "drop" },
    );
    world.deviceA.edit(F, C2);
    world.settleUntil(responseSent("A", "upload-chunk", 6));
    world.advance(REACT_MS);
    // A goes down and comes back, so its queued edit is pushed again before anything else (FR-043).
    world.deviceA.crash();
    world.deviceA.restart();
    const restarted = world.run.wire.length;
    world.settleUntil(responseArrived("A", "push-result"));
    const sessions = sessionsOf(world, "A");

    world.expect.that("the server holds chunks 1 to 6 of C2 and not the content", () => {
      return (
        sessions.length === 1 &&
        sessions[0]?.session.received.join() === range(0, 6).join() &&
        !blobHeld(world, SCRIPTED_VAULT, C2)
      );
    });
    world.expect.wire("A's push naming C2 is content-missing", (wire) => {
      return pushOutcomes(wire.slice(restarted), "A").join() === "content-missing";
    });
    world.expect.revisionsHolding(C2).toHaveLength(0);
    world.expect.journal().toHaveLength(1);
    world.settle();
    world.expect.outcome("O1", "committed");
  },
);

scenario(
  "SP-188",
  "the next chunk to an expired session is reported expired, A starts a new session, and the edit stays queued",
  (world) => {
    world.network.fault(
      { channel: "transfer-request", from: "A", kind: "upload-chunk", nth: 7 },
      { kind: "delay", byMs: 7 * DAY_MS + 60_000 },
    );
    world.deviceA.edit(F, C2);
    world.settleUntil(responseSent("A", "upload-chunk", 6));
    // A sends its 7th chunk, then goes down with it still on its way.
    world.advance(REACT_MS);
    world.deviceA.crash("deliver");
    world.deviceB.crash();
    world.advance(7 * DAY_MS + 120_000);
    const late = servedTo(world.run.wire, null).filter((r) => r.kind === "upload-chunk");
    const queuedWhileDown = world.truth().devices.find((d) => d.device === "A")?.queue.length;
    const restarted = world.run.wire.length;
    world.deviceA.restart();
    world.deviceB.restart();
    world.settleUntil(responseSent("A", "upload-chunk"));
    const statuses = statusesTo(world.run.wire.slice(restarted), "A");

    world.expect.wire("the server answered the late chunk: the session had expired", () => {
      const answer = late.at(-1);
      return (
        late.length === 1 &&
        answer?.kind === "upload-chunk" &&
        !answer.accepted &&
        answer.state === "expired"
      );
    });
    world.expect.that("the edit stayed queued", () => queuedWhileDown === 1);
    world.expect.wire("A's next status reports the expiry, and the one after a new session", () => {
      return (
        statuses.length === 2 &&
        statuses[0]?.state === "expired" &&
        statuses[1]?.state === "open" &&
        statuses[1].receivedChunks.length === 0
      );
    });
    world.expect.queue("A").toHaveLength(1);
    world.settle();
    world.expect.wire("the new session took every chunk, from the first", (wire) => {
      return chunksTaken(wire.slice(restarted), "A").join() === range(0, 10).join();
    });
    world.expect.outcome("O1", "committed");
    world.expect.serverFile(F).toHold(C2);
  },
);

scenario(
  "SP-189",
  "a chunk carrying E1 after the epoch became E2 is epoch-mismatch, and A starts a cold-start reconcile",
  (world) => {
    // B's G at 101 is a state the restored server no longer holds.
    world.deviceB.create(G, G_CONTENT);
    world.settle();
    world.network.fault(
      { channel: "transfer-response", from: "server", to: "A", kind: "upload-chunk", nth: 6 },
      { kind: "delay", byMs: 5_000 },
    );
    world.deviceA.edit(F, C2);
    world.settleUntil(responseSent("A", "upload-chunk", 6));
    world.server.crash("deliver");
    world.restoreServer(100n as Seq, "kept");
    world.server.restart();
    world.owner.decide("confirm-device-list");
    const from = world.run.wire.length;
    world.settleUntil(responseSent("A", "rejection"));
    const answers = servedTo(world.run.wire, "A");
    const rejection = answers.at(-1);
    const held = world.run.syncStateOf("A")?.epoch?.epoch;
    const e2 = world.run.serverStore.snapshotDurable().tables.meta.currentEpoch;

    world.expect.that("A holds E1 and the server's epoch is E2", () => {
      return held === BASELINE_EPOCH && e2 !== BASELINE_EPOCH;
    });
    world.expect.wire("A's session had taken chunks 1 to 6 under E1, A's last answer", () => {
      const before = answers.at(-2);
      return (
        before?.kind === "upload-chunk" &&
        before.receivedChunks.join() === range(0, 6).join() &&
        before.epoch === BASELINE_EPOCH
      );
    });
    // A transfer answer names no counter, and A sent no sequenced request since: what the server
    // rejected is the next transfer of A's upload, its 7th chunk.
    world.expect.wire("A's 7th chunk, carrying E1, is rejected with epoch-mismatch", (wire) => {
      return (
        rejection?.kind === "rejection" &&
        rejection.code === "epoch-mismatch" &&
        rejection.requestCounter === null &&
        requestsOf(wire.slice(from), "A").length === 0
      );
    });
    world.settle();
    world.expect.wire("A's next request starts a cold-start reconcile", (wire) => {
      return requestsOf(wire.slice(from), "A")[0]?.kind === "cold-start-begin";
    });
  },
);

scenario(
  "SP-190",
  "an edit naming content the vault already holds commits with no chunk transferred",
  (world) => {
    // B's G holds C2, so vault V holds C2.
    world.deviceB.create(G, C2);
    world.settle();
    const from = world.run.wire.length;
    world.deviceA.edit(F, C2);
    world.settle();
    const wire = world.run.wire.slice(from);

    world.expect.that("the vault held C2 before A's edit", () => {
      return blobHeld(world, SCRIPTED_VAULT, C2);
    });
    world.expect.outcome("O2", "committed");
    world.expect.wire("A transferred no chunk and asked for no upload", () => {
      return servedTo(wire, "A").every(
        (response) => response.kind !== "upload-chunk" && response.kind !== "upload-status",
      );
    });
    world.expect.wire("A's push was committed at once", () => {
      return pushOutcomes(wire, "A").join() === "committed";
    });
    world.expect.serverFile(F).toHold(C2);
  },
);

scenario("SP-191", "an edit in V naming content only vault W holds is content-missing", (world) => {
  const bytes = contentBytes(C2);
  world.run.serverStore.storeContent({
    vault: "vault-2",
    hash: contentHash(C2),
    size: toByteSize(bytes.length),
    source: { kind: "bytes", bytes },
  });
  world.deviceA.edit(F, C2);
  world.settleUntil(responseArrived("A", "push-result"));

  world.expect.that("vault W holds C2 and vault V does not", () => {
    return blobHeld(world, "vault-2", C2) && !blobHeld(world, SCRIPTED_VAULT, C2);
  });
  world.expect.wire("A's push naming C2 is content-missing", (wire) => {
    return pushOutcomes(wire, "A").join() === "content-missing";
  });
  world.expect.revisionsHolding(C2).toHaveLength(0);
  world.settle();
  world.expect.outcome("O1", "committed");
});

scenario(
  "SP-192",
  "after B downloaded 40% of C2 and the connection dropped, B requests only the remainder",
  (world) => {
    // B's 5th range, from byte 256 of 640, is lost with its connection.
    world.network.fault(
      { channel: "transfer-request", from: "B", kind: "download", nth: 5 },
      { kind: "drop" },
    );
    world.deviceA.edit(F, C2);
    world.settleUntil(responseSent("B", "download", 4));
    world.advance(REACT_MS);
    const dropped = world.run.wire.length;
    world.settle();

    world.expect.wire("B held 40% of C2, bytes 0 to 255, when the connection dropped", (wire) => {
      return offsetsServed(wire.slice(0, dropped), "B").join() === "0,64,128,192";
    });
    world.expect.wire("B resumed by asking only for the remainder", (wire) => {
      const remainder = range(4, 10).map((i) => i * CHUNK);
      return offsetsServed(wire.slice(dropped), "B").join() === remainder.join();
    });
    world.expect.deviceFile("B", F).toHold(C2);
    world.expect.that("the assembled content matches C2's hash", (truth) => {
      const b = truth.devices.find((device) => device.device === "B");
      return (b?.bindings ?? []).some((binding) => binding.baseHash === contentHash(C2));
    });
  },
);

// T242: lost, duplicated and reordered hints.

/** FR-057: a pull at least every 5 minutes of active time. */
const FIVE_MINUTES_MS = 300_000;
const C3 = "content three";
/** An epoch other than E1, as a hint could carry it. */
const OTHER_EPOCH = "22222222-2222-4222-8222-222222222222";

interface PullAt {
  readonly at: number;
  readonly request: Extract<Request, { kind: "pull" }>;
}

function pullsAt(wire: readonly WireRecord[], device: DeviceId): PullAt[] {
  return wire.flatMap((record) =>
    record.event === "request-sent" && record.device === device && record.request.kind === "pull"
      ? [{ at: record.at, request: record.request }]
      : [],
  );
}

/** The page the server sent in answer to this pull. */
function pageFor(wire: readonly WireRecord[], device: DeviceId, pull: PullAt | undefined) {
  if (pull === undefined) return undefined;
  return servedTo(wire, device).find(
    (response) =>
      response.kind === "pull-page" && response.requestCounter === pull.request.nonce.counter,
  );
}

/** When the server committed A's push: the time it sent the `committed` result. */
function committedAt(wire: readonly WireRecord[]): number | undefined {
  return wire.find(
    (record) =>
      record.event === "response-sent" &&
      record.device === "A" &&
      record.response.kind === "push-result" &&
      record.response.results.some((result) => result.outcome === "committed"),
  )?.at;
}

function hintsTo(world: World, device: DeviceId) {
  return world.run.hints.filter((record) => record.device === device);
}

/** What a hint must never change on a device: its files, queue, cursor and epoch (FR-103). */
function stateOf(world: World, device: DeviceId): string {
  const truth = world.truth().devices.find((d) => d.device === device);
  const sync = world.run.syncStateOf(device);
  return JSON.stringify({
    files: truth?.files ?? [],
    queue: truth?.queue ?? [],
    cursor: `${sync?.cursor?.seq ?? "none"}`,
    epoch: sync?.epoch?.epoch ?? null,
  });
}

scenario(
  "SP-193",
  "with every hint to B dropped, B's next scheduled pull within 5 minutes receives R2",
  (world) => {
    world.deviceB.hintChannel("down");
    world.deviceA.edit(F, C2);
    world.settle();
    const wire = world.run.wire;
    // The server hints as R2 is flushed, before it answers A's push.
    const hinted = hintsTo(world, "B").find((record) => record.hint.head === 101n);
    const committed = Math.min(
      hinted?.at ?? Number.POSITIVE_INFINITY,
      committedAt(wire) ?? Number.POSITIVE_INFINITY,
    );
    const next = pullsAt(wire, "B").find((pull) => pull.at > committed);
    const page = pageFor(wire, "B", next);

    world.expect.that("the server hinted R2 to B, on B's channel that drops every hint", () => {
      return hinted !== undefined;
    });
    world.expect.wire("B's next pull went out within 5 minutes of the commit", () => {
      return next !== undefined && next.at - committed <= FIVE_MINUTES_MS;
    });
    world.expect.wire("that pull's response carries R2", () => {
      return (
        page?.kind === "pull-page" &&
        page.entries.some((entry) =>
          entry.revisions.some((revision) => revision.hash === contentHash(C2)),
        )
      );
    });
    world.expect.deviceFile("B", F).toHold(C2);
    world.expect.cursor("B").toBe(101n);
  },
);

scenario(
  "SP-194",
  "the same hint delivered to B three times changes B only through its pull responses",
  (world) => {
    // The first hint to B arrives three times. B's first page is held back, so all three copies
    // arrive while no response has reached B.
    world.network.fault(
      { channel: "hint", to: "B", nth: 1 },
      { kind: "duplicate", copies: 2, gapMs: 50 },
    );
    world.network.fault(
      { channel: "response", from: "server", to: "B", kind: "pull-page", nth: 1 },
      { kind: "delay", byMs: 3_000 },
    );
    const before = stateOf(world, "B");
    const arrived = world.run.wire.filter(
      (record) => record.event === "response-arrived" && record.device === "B",
    ).length;
    world.deviceA.edit(F, C2);
    world.settleUntil(requestSent("B", "pull"));
    world.advance(REACT_MS);
    const hinted = stateOf(world, "B");

    world.expect.that("B's files, queue and cursor are unchanged after three copies", () => {
      return hinted === before;
    });
    world.expect.wire("no response had reached B since the hints were sent", (wire) => {
      return (
        wire.filter((record) => record.event === "response-arrived" && record.device === "B")
          .length === arrived
      );
    });
    world.expect.cursor("B").toBe(100n);
    world.settle();
    world.expect.wire("B's cursor is the end of the last page it received", (wire) => {
      const last = wire.findLast(
        (record) =>
          record.event === "response-arrived" &&
          record.device === "B" &&
          record.response.kind === "pull-page",
      );
      return (
        last?.event === "response-arrived" &&
        last.response.kind === "pull-page" &&
        last.response.end.seq === world.run.cursorOf("B")
      );
    });
    world.expect.cursor("B").toBe(101n);
    world.expect.deviceFile("B", F).toHold(C2);
    world.expect.queue("B").toHaveLength(0);
  },
);

scenario(
  "SP-195",
  "a hint naming head 105 after one naming 110 leaves B's cursor to its pulls, ending at the true head",
  (world) => {
    // A makes ten changes, committed at 101 to 110, each with a hint. The hint naming 105 is held
    // back until long after the one naming 110 has arrived and B has caught up.
    const LATE_MS = 10_000;
    world.network.fault({ channel: "hint", to: "B", nth: 5 }, { kind: "delay", byMs: LATE_MS });
    for (let i = 1; i <= 10; i++) world.deviceA.create(`notes/n${i}.md`, `content n${i}`);
    world.settle();
    const toB = hintsTo(world, "B");
    const h105 = toB.find((record) => record.hint.head === 105n);
    const h110 = toB.find((record) => record.hint.head === 110n);
    const late = (h105?.at ?? 0) + LATE_MS;
    const prompted = pullsAt(world.run.wire, "B").find(
      (pull) => pull.at >= late && pull.at < late + REACT_MS * 5,
    );
    const page = pageFor(world.run.wire, "B", prompted);

    world.expect.wire(
      "the hint naming 105 was sent before the one naming 110, and held back",
      () => {
        return h105 !== undefined && h110 !== undefined && h105.at < h110.at && late > h110.at;
      },
    );
    world.expect.head().toBe(110n);
    world.expect.wire("the late hint prompted a pull from 110, and its page kept B at 110", () => {
      return (
        prompted?.request.cursor?.seq === 110n &&
        page?.kind === "pull-page" &&
        page.entries.length === 0 &&
        page.end.seq === 110n
      );
    });
    world.expect.wire("every cursor B sent after reaching 110 was 110", (wire) => {
      const pulls = pullsAt(wire, "B");
      const reached = pulls.findIndex((pull) => pull.request.cursor?.seq === 110n);
      return (
        reached >= 0 && pulls.slice(reached).every((pull) => pull.request.cursor?.seq === 110n)
      );
    });
    world.expect.cursor("B").toBe(110n);
  },
);

scenario("SP-196", "a hint holds only the vault, the epoch and the head sequence", (world) => {
  world.deviceA.edit(F, C2);
  world.deviceB.create(G, C3);
  world.settle();
  const hints = world.run.hints;

  world.expect.that("the server sent hints", () => hints.length >= 2);
  world.expect.that("each hint holds only its kind, the vault, the epoch and the head", () => {
    return hints.every(
      (record) =>
        Object.keys(record.hint).sort().join() === "epoch,head,kind,vault" &&
        record.hint.kind === "hint" &&
        record.hint.vault === SCRIPTED_VAULT &&
        record.hint.epoch === BASELINE_EPOCH,
    );
  });
});

scenario(
  "SP-197",
  "a hint carrying another epoch changes nothing on B and only prompts a pull, whose answer decides",
  (world) => {
    // The hint reaches B carrying an epoch other than the E1 B holds.
    world.network.fault(
      { channel: "hint", to: "B", nth: 1 },
      { kind: "rewrite", set: [{ path: ["epoch"], value: OTHER_EPOCH }] },
    );
    const before = stateOf(world, "B");
    const from = world.run.wire.length;
    world.deviceA.edit(F, C2);
    world.settleUntil(requestSent("B", "pull"));
    const pulled = stateOf(world, "B");
    const pull = pullsAt(world.run.wire.slice(from), "B")[0];

    world.expect.that("B holds E1 and changed no state on the hint", () => {
      return pulled === before && world.run.syncStateOf("B")?.epoch?.epoch === BASELINE_EPOCH;
    });
    world.expect.wire("B answered the hint with a pull carrying E1", () => {
      return pull?.request.epoch?.epoch === BASELINE_EPOCH;
    });
    world.settle();
    // The server is at E1, so the pull is answered with a page and nothing calls for recovery: the
    // epoch the hint carried started none.
    world.expect.wire("the pull was answered with a page, not a rejection", (wire) => {
      return pageFor(wire, "B", pull)?.kind === "pull-page";
    });
    world.expect.wire("B started no cold-start reconcile", (wire) => {
      return requestsOf(wire.slice(from), "B").every(
        (request) => request.kind !== "cold-start-begin",
      );
    });
    world.expect.that("B still holds E1", () => {
      return world.run.syncStateOf("B")?.epoch?.epoch === BASELINE_EPOCH;
    });
    world.expect.deviceFile("B", F).toHold(C2);
    world.expect.cursor("B").toBe(101n);
  },
);
