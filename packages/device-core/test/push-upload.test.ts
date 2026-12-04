/** Content upload (T096: FR-025, FR-097, FR-136). */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type Response,
  sha256ContentHash,
  type TransferRequest,
} from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  C9,
  E1,
  E2,
  F1,
  hashOf,
  pos,
  pushResult,
  Rig,
  rejection,
  rev,
  text,
} from "./harness.js";

const CONTENT = "abcdefghij"; // 10 bytes: 3 chunks of 4, 4 and 2

/** An upload server that verifies every chunk against its stated hash. */
class UploadServer {
  readonly received = new Map<number, Uint8Array>();
  rejectChunk: number | null = null;
  readonly chunkRequests: number[] = [];
  readonly size: number;
  readonly chunkSize: number;
  constructor(size: number, chunkSize: number) {
    this.size = size;
    this.chunkSize = chunkSize;
  }

  get complete(): boolean {
    return this.received.size === Math.ceil(this.size / this.chunkSize);
  }

  respond = (request: TransferRequest): Response | null => {
    const base = { version: 1, epoch: E1, signedEpoch: null, requestCounter: null } as const;
    const receivedChunks = [...this.received.keys()].sort();
    if (request.kind === "upload-status") {
      return {
        ...base,
        kind: "upload-status",
        state: this.complete ? "complete" : "open",
        receivedChunks,
      };
    }
    if (request.kind !== "upload-chunk") return null;
    this.chunkRequests.push(request.index);
    const bytes = Uint8Array.from(Buffer.from(request.bytes, "base64"));
    const accepted =
      request.index !== this.rejectChunk && sha256ContentHash(bytes) === request.chunkHash;
    if (accepted) this.received.set(request.index, bytes);
    return {
      ...base,
      kind: "upload-chunk",
      accepted,
      state: this.complete ? "complete" : "open",
      receivedChunks: [...this.received.keys()].sort(),
    };
  };
}

function missingRig(server: UploadServer): { rig: Rig; operationId: string } {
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

test("FR-025, FR-136: missing content is uploaded from the frozen bytes, then the same operation is retried", () => {
  const server = new UploadServer(10, 4);
  const { rig, operationId } = missingRig(server);
  assert.equal(server.complete, true);
  const assembled = Buffer.concat([0, 1, 2].map((i) => server.received.get(i) as Uint8Array));
  assert.equal(assembled.toString(), CONTENT);
  const reads = rig.emitted.filter(
    (e): e is Extract<DeviceEffect, { kind: "read-staged" }> => e.kind === "read-staged",
  );
  assert.deepEqual(
    reads.map((r) => [r.range?.offset, r.range?.length]),
    [
      [0, 4],
      [4, 4],
      [8, 2],
    ],
  );
  const status = rig.transfers.find((t) => t.kind === "upload-status");
  assert.ok(status?.kind === "upload-status");
  assert.equal(status.size, 10, "the size frozen with the queue item");
  assert.equal(status.chunkSize, 4);
  // Every chunk hash came from `hash-content` over exactly the staged chunk.
  const hashed = rig.emitted.filter((e) => e.kind === "hash-content").slice(-3);
  assert.equal(hashed.length, 3);
  // The retry carries the same operation ID.
  const retry = rig.lastOps();
  assert.deepEqual(
    retry.map((op) => op.operationId),
    [operationId],
  );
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

test("FR-096: only the chunks the server lacks are sent", () => {
  const server = new UploadServer(10, 4);
  server.received.set(0, text("abcd"));
  missingRig(server);
  assert.deepEqual(server.chunkRequests, [1, 2]);
});

test("FR-136: chunks are read from the staged bytes even after the user changed the file", () => {
  const server = new UploadServer(10, 4);
  const rig = Rig.synced({ chunkSize: 4 }).ready();
  rig.vault.userSave(A_MD, text(CONTENT));
  rig.deliverEvents();
  const [op] = rig.lastOps();
  rig.vault.userSave(A_MD, text(C9));
  rig.respondTransfer = server.respond;
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: op?.operationId as never,
        outcome: "content-missing",
        missingContent: [hashOf(CONTENT)],
      },
    ]),
  });
  rig.answerPulls();
  assert.equal(
    Buffer.concat([0, 1, 2].map((i) => server.received.get(i) as Uint8Array)).toString(),
    CONTENT,
  );
  assert.ok(
    !rig.emitted.some(
      (e) =>
        e.kind === "vault-read" &&
        rig.emitted.indexOf(e) > rig.emitted.findIndex((x) => x.kind === "transfer"),
    ),
  );
});

test("FR-097: a chunk the server refuses is sent again, and a lasting refusal waits for the retry timer", () => {
  const server = new UploadServer(10, 4);
  server.rejectChunk = 1;
  const { rig } = missingRig(server);
  assert.equal(server.complete, false);
  assert.ok(
    server.chunkRequests.filter((i) => i === 1).length >= 2,
    "the refused chunk is sent again",
  );
  assert.equal(rig.queue()[0]?.status, "deferred", "the edit stays queued");
  assert.ok(rig.timers.includes("retry"));
  // After the retry timer the upload resumes and finishes.
  server.rejectChunk = null;
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls();
  assert.equal(server.complete, true);
});

test("FR-042: a failed transfer leaves the edit queued and the content staged", () => {
  const rig = Rig.synced({ chunkSize: 4 }).ready();
  rig.vault.userSave(A_MD, text(CONTENT));
  rig.deliverEvents();
  const [op] = rig.lastOps();
  rig.respondTransfer = () => null;
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: op?.operationId as never,
        outcome: "content-missing",
        missingContent: [hashOf(CONTENT)],
      },
    ]),
  });
  rig.answerPulls();
  assert.equal(rig.queue().length, 1);
  assert.ok(rig.store.readStaged(hashOf(CONTENT) as ContentHash) !== null);
});

test("FR-095: an upload refused with a reconcile rejection starts the reconcile, and the edit's content is offered", () => {
  const server = new UploadServer(10, 4);
  server.respond = () => ({ ...rejection(null, "epoch-mismatch"), epoch: E2 });
  const { rig } = missingRig(server);
  assert.equal(rig.state.phase.kind, "cold-start", "no retry of a transfer the epoch refuses");
  assert.equal(rig.transfers.length, 1, "the upload is not sent again");
  assert.equal(rig.lastSent().kind, "cold-start-begin");
  const frozen = rig.snapshot().state.coldStart?.frozenOffers ?? [];
  assert.deepEqual(
    frozen.map((offer) => [offer.hash, offer.fromQueuedOperation]),
    [[hashOf(CONTENT), true]],
    "FR-068: the queued edit becomes a frozen offer",
  );
});

test("FR-095: an upload refused with sync-unavailable waits for the retry timer, and the edit stays queued", () => {
  const server = new UploadServer(10, 4);
  const respond = server.respond;
  server.respond = () => rejection(null, "sync-unavailable");
  const { rig } = missingRig(server);
  assert.equal(rig.state.phase.kind, "running");
  assert.equal(rig.queue()[0]?.status, "deferred");
  assert.ok(rig.timers.includes("retry"));
  rig.respondTransfer = respond;
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls();
  assert.equal(server.complete, true);
});
