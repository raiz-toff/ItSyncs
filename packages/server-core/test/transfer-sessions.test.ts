import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type DeviceId,
  type Rejection,
  type Response,
  sha256ContentHash,
  toByteSize,
  toSeq,
  toServerTimeMs,
  type UploadChunkResponse,
  type UploadStatusResponse,
  utf8Encode,
} from "@obsidockd/protocol";
import type { OpenUpload, UploadStatus } from "#src/ports/index.js";
import { type Device, Harness, LINEAGE_B } from "./support/harness.js";
import { createOp, E1, E9, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const DAY_MS = 24 * 60 * 60 * 1000;
const LIFETIME_MS = 7 * DAY_MS;

function transfer(
  device: Device,
  kind: string,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  return {
    version: 1,
    kind,
    vault: VAULT,
    epoch: device.sign.epoch(),
    lineage: device.sign.lineage(device.lineage),
    coldStartId: null,
    ...fields,
  };
}

function one(responses: readonly Response[]): Response {
  assert.equal(responses.length, 1);
  return responses[0] as Response;
}

function status(h: Harness, device: Device, hash: ContentHash, size: number, chunkSize = 4) {
  const body = transfer(device, "upload-status", { hash, size, chunkSize });
  const answer = one(h.request(body, device.token)) as UploadStatusResponse;
  assert.equal(answer.kind, "upload-status", JSON.stringify(answer));
  return answer;
}

function chunkBody(device: Device, hash: ContentHash, index: number, bytes: Uint8Array) {
  return transfer(device, "upload-chunk", {
    hash,
    index,
    chunkHash: sha256ContentHash(bytes),
    bytes: Buffer.from(bytes).toString("base64"),
  });
}

function chunk(h: Harness, device: Device, hash: ContentHash, index: number, bytes: Uint8Array) {
  const answer = one(h.request(chunkBody(device, hash, index, bytes), device.token));
  assert.equal(answer.kind, "upload-chunk", JSON.stringify(answer));
  return answer as UploadChunkResponse;
}

/** Ten bytes in chunks of 4: indexes 0, 1 and 2. */
function content() {
  const bytes = text("abcdefghij");
  return {
    bytes,
    hash: sha256ContentHash(bytes),
    part: (i: number) => bytes.slice(i * 4, i * 4 + 4),
  };
}

test("FR-098: an upload session is opened for this vault, device, content hash and the current epoch", () => {
  const h = new Harness().start();
  const a = h.device();
  const { hash } = content();
  const mark = h.effects.length;
  status(h, a, hash, 10);
  const opened = h.effects.slice(mark).find((e) => e.kind === "open-upload");
  assert.ok(opened !== undefined && opened.kind === "open-upload");
  const { vault, device, hash: named, epoch } = opened.command;
  assert.deepEqual([vault, device, named, epoch], [VAULT, "device-a", hash, E1]);
  const recorded = h.store.openUpload(opened.command);
  assert.deepEqual(
    [
      recorded.session?.vaultId,
      recorded.session?.deviceId,
      recorded.session?.contentHash,
      recorded.session?.epoch,
    ],
    [VAULT, "device-a", hash, E1],
  );
});

test("FR-098: two devices uploading the same content each have their own session", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b", LINEAGE_B);
  const { hash, part } = content();
  status(h, a, hash, 10);
  chunk(h, a, hash, 0, part(0));
  assert.deepEqual(status(h, b, hash, 10).receivedChunks, [], "A's chunk is not B's");
  chunk(h, b, hash, 1, part(1));
  assert.deepEqual(status(h, a, hash, 10).receivedChunks, [0], "B's chunk is not A's");
  assert.deepEqual(status(h, b, hash, 10).receivedChunks, [1]);
});

test("FR-098: a session reported for another device, hash or epoch is never used", () => {
  const h = new Harness().start();
  const a = h.device();
  const { hash } = content();
  const real = h.store.openUpload.bind(h.store);
  const others: ((c: OpenUpload) => OpenUpload)[] = [
    (c) => ({ ...c, device: "device-b" as DeviceId }),
    (c) => ({ ...c, hash: sha256ContentHash(text("other")) }),
    (c) => ({ ...c, epoch: E9 }),
    (c) => ({ ...c, vault: "vault-2" }),
  ];
  for (const other of others) {
    h.store.openUpload = (command: OpenUpload): UploadStatus => {
      const status = real(other(command));
      const session = status.session;
      return session === null ? status : { ...status, receivedChunks: [0 as never] };
    };
    const answer = status(h, a, hash, 10);
    assert.deepEqual([answer.state, answer.receivedChunks], ["open", []]);
  }
  h.store.openUpload = real;
  assert.deepEqual(status(h, a, hash, 10).receivedChunks, []);
});

test("FR-098, data-model 5.7: after the epoch changes, a chunk carrying the old epoch is epoch-mismatch and records nothing", () => {
  const h = new Harness().start();
  const a = h.device();
  const { hash, part } = content();
  status(h, a, hash, 10);
  chunk(h, a, hash, 0, part(0));
  const meta = h.store.loadBoot().meta;
  h.store.commit({
    vault: VAULT,
    expect: { head: h.store.loadBoot().vaults[0]?.head ?? toSeq(0n), files: [] },
    meta: { ...meta, currentEpoch: E9 },
    epochs: [
      {
        epoch: E1,
        status: "earlier",
        origin: "issued",
        cause: "first-start",
        createdAt: toServerTimeMs(1),
      },
      {
        epoch: E9,
        status: "current",
        origin: "issued",
        cause: "restore-confirmed",
        createdAt: toServerTimeMs(2),
      },
    ],
  });
  const mark = h.effects.length;
  const answer = one(h.request(chunkBody(a, hash, 1, part(1)), a.token)) as Rejection;
  assert.equal(answer.kind, "rejection");
  assert.equal(answer.code, "epoch-mismatch");
  assert.equal(
    h.effects.slice(mark).some((e) => e.kind === "put-chunk" || e.kind === "open-upload"),
    false,
    "the chunk reaches no session",
  );
  // A session under the new epoch is a different session and starts with nothing received.
  const command = {
    vault: VAULT,
    device: "device-a" as DeviceId,
    hash,
    size: toByteSize(10),
    chunkSize: toByteSize(4),
  };
  assert.deepEqual(h.store.openUpload({ ...command, epoch: E9 }).receivedChunks, []);
  assert.deepEqual(h.store.openUpload({ ...command, epoch: E1 }).receivedChunks, [0]);
});

test("FR-099: a session stays valid for 7 days after its last chunk, and each chunk starts the 7 days again", () => {
  const h = new Harness().start();
  const a = h.device();
  const { hash, part } = content();
  status(h, a, hash, 10);
  chunk(h, a, hash, 0, part(0));
  h.advanceClock(6 * DAY_MS);
  assert.equal(chunk(h, a, hash, 1, part(1)).accepted, true);
  h.advanceClock(LIFETIME_MS);
  const exactly = status(h, a, hash, 10);
  assert.deepEqual(
    [exactly.state, exactly.receivedChunks],
    ["open", [0, 1]],
    "7 days exactly is still valid",
  );
  assert.equal(h.store.contentHeld(VAULT, hash), false);
  const last = chunk(h, a, hash, 2, part(2));
  assert.deepEqual([last.accepted, last.state], [true, "complete"]);
  assert.equal(h.store.contentHeld(VAULT, hash), true);
});

test("FR-099: a chunk sent to an expired session is reported expired, and a new session then takes the whole upload", () => {
  const h = new Harness().start();
  const a = h.device();
  const { hash, part } = content();
  status(h, a, hash, 10);
  chunk(h, a, hash, 0, part(0));
  chunk(h, a, hash, 1, part(1));
  h.advanceClock(LIFETIME_MS + 1);
  const late = chunk(h, a, hash, 2, part(2));
  assert.deepEqual([late.accepted, late.state, late.receivedChunks], [false, "expired", []]);
  assert.equal(
    h.store.contentHeld(VAULT, hash),
    false,
    "nothing completes from an expired session",
  );
  assert.equal(status(h, a, hash, 10).state, "expired", "the expiry is reported to the device");
  const fresh = status(h, a, hash, 10);
  assert.deepEqual([fresh.state, fresh.receivedChunks], ["open", []], "a new session starts empty");
  // The edit stays queued: until the content arrives, an operation naming it cannot commit.
  assert.equal(
    a.push([createOp(opId(1), "a.md", hash, 10)]).results[0]?.outcome,
    "content-missing",
  );
  for (const index of [0, 1, 2]) chunk(h, a, hash, index, part(index));
  assert.equal(a.push([createOp(opId(1), "a.md", hash, 10)]).results[0]?.outcome, "committed");
});

test("FR-100: content the same vault holds needs no upload: the status is complete and an operation commits", () => {
  const h = new Harness().start();
  const a = h.device();
  const bytes = text("held already");
  const hash = h.hold(bytes);
  const mark = h.effects.length;
  const answer = status(h, a, hash, bytes.length);
  assert.deepEqual([answer.state, answer.receivedChunks], ["complete", []]);
  assert.equal(
    h.effects.slice(mark).some((e) => e.kind === "put-chunk"),
    false,
  );
  assert.equal(
    a.push([createOp(opId(1), "a.md", hash, bytes.length)]).results[0]?.outcome,
    "committed",
  );
});

test("FR-100: content held only by another vault never skips an upload or satisfies an operation", () => {
  const h = new Harness().start();
  const a = h.device();
  const bytes = text("other vault");
  const hash = sha256ContentHash(bytes);
  h.store.storeContent({
    vault: "vault-2",
    hash,
    size: toByteSize(bytes.length),
    source: { kind: "bytes", bytes },
  });
  const answer = status(h, a, hash, bytes.length);
  assert.deepEqual([answer.state, answer.receivedChunks], ["open", []]);
  assert.equal(
    a.push([createOp(opId(1), "a.md", hash, bytes.length)]).results[0]?.outcome,
    "content-missing",
  );
  assert.equal(h.store.contentHeld(VAULT, hash), false);
});
