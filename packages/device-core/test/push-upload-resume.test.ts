/** Resumable uploads (T239: FR-096, FR-097, FR-099). */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type Response,
  sha256ContentHash,
  type TransferRequest,
} from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import { A_MD, E1, F1, hashOf, pos, pushResult, Rig, rev, text } from "./harness.js";

/** 40 bytes: 10 chunks of 4. */
const CONTENT = "0123456789abcdefghijklmnopqrstuvwxyzABCD";
const CHUNKS = 10;

type ChunkState = "open" | "complete" | "expired" | "assembled-hash-mismatch";

/**
 * A server holding one upload session. It verifies each chunk against its stated hash, and can be
 * told to drop an answer, refuse a chunk, or report the session expired.
 */
class SessionServer {
  received = new Map<number, Uint8Array>();
  /** Every request, in order: `status` or the chunk index. */
  readonly log: (number | "status")[] = [];
  /** Chunk indexes whose next send is left unanswered, as when the connection drops. */
  readonly drop = new Set<number>();
  /** Chunk indexes whose next send is refused, as when its bytes arrive damaged. */
  readonly refuse = new Set<number>();
  /** The next answer, of this kind, reports the session expired and the session is gone. */
  expire: "status" | "chunk" | null = null;
  /** Every session expires at once, for ever. */
  alwaysExpired = false;
  /** The assembled content never matches its hash. */
  badAssembly = false;

  get complete(): boolean {
    return this.received.size === CHUNKS;
  }

  #state(): "open" | "complete" {
    return this.complete ? "complete" : "open";
  }

  #held(): number[] {
    return [...this.received.keys()].sort((a, b) => a - b);
  }

  respond = (request: TransferRequest): Response | null => {
    const base = { version: 1, epoch: E1, signedEpoch: null, requestCounter: null } as const;
    if (request.kind === "upload-status") {
      this.log.push("status");
      if (this.alwaysExpired || this.expire === "status") {
        this.expire = null;
        this.received = new Map();
        return { ...base, kind: "upload-status", state: "expired", receivedChunks: [] };
      }
      return { ...base, kind: "upload-status", state: this.#state(), receivedChunks: this.#held() };
    }
    if (request.kind !== "upload-chunk") return null;
    this.log.push(request.index);
    if (this.drop.delete(request.index)) return null;
    const chunk = (accepted: boolean, state: ChunkState): Response => ({
      ...base,
      kind: "upload-chunk",
      accepted,
      state,
      receivedChunks: state === "expired" ? [] : this.#held(),
    });
    if (this.alwaysExpired || this.expire === "chunk") {
      // The session expired; the next status reports it once more, as the server store does.
      this.expire = "status";
      return chunk(false, "expired");
    }
    const bytes = Uint8Array.from(Buffer.from(request.bytes, "base64"));
    const verifies = sha256ContentHash(bytes) === request.chunkHash;
    if (this.refuse.delete(request.index) || !verifies) return chunk(false, "open");
    this.received.set(request.index, bytes);
    if (this.complete && this.badAssembly) {
      this.received = new Map();
      return chunk(true, "assembled-hash-mismatch");
    }
    return chunk(true, this.#state());
  };
}

/** A device whose edit was answered `content-missing`, uploading through `server`. */
function uploading(server: SessionServer): { rig: Rig; operationId: string } {
  const rig = Rig.synced({ chunkSize: 4 }).ready();
  rig.vault.userSave(A_MD, text(CONTENT));
  rig.deliverEvents();
  const [op] = rig.lastOps();
  assert.ok(op !== undefined);
  rig.respondTransfer = server.respond;
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: op.operationId,
        outcome: "content-missing",
        missingContent: [hashOf(CONTENT)],
      },
    ]),
  });
  rig.answerPulls();
  return { rig, operationId: op.operationId };
}

const chunkReads = (rig: Rig, from = 0) =>
  rig.emitted
    .slice(from)
    .filter(
      (e): e is Extract<DeviceEffect, { kind: "read-staged" }> =>
        e.kind === "read-staged" && e.range !== null,
    )
    .map((e) => e.range?.offset);

/** The edit is still queued, its content still staged, and the local file untouched. */
function editKept(rig: Rig, operationId: string): void {
  const queue = rig.queue();
  assert.deepEqual(
    queue.map((q) => q.operationId),
    [operationId],
    "the edit stays queued",
  );
  assert.ok(rig.store.readStaged(hashOf(CONTENT) as ContentHash) !== null, "still staged");
  assert.equal(rig.read(A_MD), CONTENT);
}

function assembled(server: SessionServer): string {
  const parts = Array.from({ length: CHUNKS }, (_, i) => server.received.get(i) as Uint8Array);
  return Buffer.concat(parts).toString();
}

test("FR-096: after a dropped chunk, the device asks which chunks the server holds and sends only the rest", () => {
  const server = new SessionServer();
  server.drop.add(6);
  const { rig, operationId } = uploading(server);
  assert.deepEqual(server.log, ["status", 0, 1, 2, 3, 4, 5, 6], "the 7th chunk got no answer");
  editKept(rig, operationId);
  assert.ok(rig.timers.includes("retry"), "the upload waits for the retry timer");
  const mark = server.log.length;
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls();
  assert.deepEqual(server.log.slice(mark), ["status", 6, 7, 8, 9], "only chunks 7 to 10 are sent");
  assert.equal(assembled(server), CONTENT);
  assert.deepEqual(
    rig.lastOps().map((op) => op.operationId),
    [operationId],
    "the same operation is retried",
  );
});

test("FR-097: a refused chunk is read from the staged bytes and sent again at once, and nothing else is resent", () => {
  const server = new SessionServer();
  server.refuse.add(3);
  const { rig } = uploading(server);
  assert.deepEqual(server.log, ["status", 0, 1, 2, 3, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(
    chunkReads(rig),
    [0, 4, 8, 12, 12, 16, 20, 24, 28, 32, 36],
    "chunk 4 is read again from the staged bytes",
  );
  assert.equal(server.complete, true);
  assert.equal(rig.timers.includes("retry"), false, "no wait was needed");
  assert.equal(rig.lastSent().kind, "push", "the edit is pushed again");
});

test("FR-097: a chunk refused on every attempt leaves the edit queued and waits for the retry timer", () => {
  const server = new SessionServer();
  const refuseAlways = server.respond;
  server.respond = (request) => {
    if (request.kind === "upload-chunk" && request.index === 2) server.refuse.add(2);
    return refuseAlways(request);
  };
  const { rig, operationId } = uploading(server);
  assert.equal(server.log.filter((entry) => entry === 2).length, 3, "3 attempts at the chunk");
  assert.equal(server.complete, false);
  editKept(rig, operationId);
  assert.ok(rig.timers.includes("retry"));
});

test("FR-099: a status reporting the session expired starts a new session, and the edit stays queued", () => {
  const server = new SessionServer();
  server.expire = "status";
  const { rig, operationId } = uploading(server);
  assert.deepEqual(server.log, ["status", "status", 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(assembled(server), CONTENT);
  assert.equal(rig.timers.includes("retry"), false);
  assert.deepEqual(
    rig.lastOps().map((op) => op.operationId),
    [operationId],
  );
});

test("FR-099: a chunk answered `expired` starts a new session that takes every chunk again, and the edit stays queued", () => {
  const server = new SessionServer();
  server.drop.add(4);
  const { rig, operationId } = uploading(server);
  editKept(rig, operationId);
  // The session expires while the device waits.
  server.expire = "chunk";
  server.received = new Map(server.received);
  const respond = server.respond;
  let first = true;
  server.respond = (request) => {
    // The status still shows the old session's chunks; the next chunk finds it expired.
    if (first && request.kind === "upload-status") {
      first = false;
      const answer = respond(request);
      server.expire = "chunk";
      return answer;
    }
    return respond(request);
  };
  rig.respondTransfer = server.respond;
  const mark = server.log.length;
  rig.input({ kind: "timer", purpose: "retry" });
  editKept(rig, operationId);
  rig.answerPulls();
  assert.deepEqual(
    server.log.slice(mark),
    ["status", 4, "status", "status", 0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    "expired on chunk 5, reported again by the status, then a new session",
  );
  assert.equal(assembled(server), CONTENT);
  assert.deepEqual(
    rig.lastOps().map((op) => op.operationId),
    [operationId],
  );
});

test("FR-099: a session that keeps expiring waits for the retry timer with the edit still queued", () => {
  const server = new SessionServer();
  server.alwaysExpired = true;
  const { rig, operationId } = uploading(server);
  assert.ok(server.log.length < 20, "the device does not ask without end");
  editKept(rig, operationId);
  assert.ok(rig.timers.includes("retry"));
  server.alwaysExpired = false;
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls();
  assert.equal(assembled(server), CONTENT);
});

test("FR-097, FR-042: assembled content that does not match its hash leaves the edit queued", () => {
  const server = new SessionServer();
  server.badAssembly = true;
  const { rig, operationId } = uploading(server);
  assert.equal(server.complete, false);
  editKept(rig, operationId);
  assert.equal(rig.queue()[0]?.status, "deferred");
  assert.ok(rig.timers.includes("retry"));
  // Nothing was acknowledged, so the device never treats the edit as committed.
  assert.equal(
    rig.sent.filter((r) => r.kind === "push").length,
    1,
    "the edit is not pushed again until the content is held",
  );
  // Once the server can assemble it, the upload finishes and the edit is pushed and committed.
  server.badAssembly = false;
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls();
  assert.equal(assembled(server), CONTENT);
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: operationId as never,
        outcome: "committed",
        revision: rev("R2"),
        contentHash: hashOf(CONTENT),
        position: pos(101),
        file: F1,
        currentPath: A_MD,
      },
    ]),
  });
  assert.deepEqual(rig.queue(), []);
});

test("FR-099: an expiry is not a failed attempt, so after refused chunks a new session still starts at once", () => {
  const server = new SessionServer();
  server.refuse.add(1);
  const respond = server.respond;
  let once = true;
  server.respond = (request) => {
    // Chunk 3 finds the session expired, after chunk 2 had to be sent twice.
    if (request.kind === "upload-chunk" && request.index === 3 && once) {
      once = false;
      server.expire = "chunk";
    }
    return respond(request);
  };
  const { rig, operationId } = uploading(server);
  assert.deepEqual(server.log, [
    "status",
    0,
    1,
    1,
    2,
    3,
    "status",
    "status",
    0,
    1,
    2,
    3,
    4,
    5,
    6,
    7,
    8,
    9,
  ]);
  assert.equal(assembled(server), CONTENT);
  assert.equal(rig.timers.includes("retry"), false, "no wait for the retry timer");
  assert.deepEqual(
    rig.lastOps().map((op) => op.operationId),
    [operationId],
  );
});
