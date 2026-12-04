import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type Rejection,
  type Response,
  sha256ContentHash,
  toServerTimeMs,
  type UploadChunkResponse,
  type UploadStatusResponse,
  utf8Encode,
} from "@obsidockd/protocol";
import { type Device, Harness } from "./support/harness.js";
import { createOp, E0, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);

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

function status(device: Device, hash: ContentHash, size: number, chunkSize: number) {
  return transfer(device, "upload-status", { hash, size, chunkSize });
}

function chunk(
  device: Device,
  hash: ContentHash,
  index: number,
  bytes: Uint8Array,
  claimed = bytes,
) {
  return transfer(device, "upload-chunk", {
    hash,
    index,
    chunkHash: sha256ContentHash(claimed),
    bytes: Buffer.from(bytes).toString("base64"),
  });
}

function one(responses: readonly Response[]): Response {
  assert.equal(responses.length, 1);
  return responses[0] as Response;
}

test("FR-096: an upload session opens, takes verified chunks, and reports what it holds", () => {
  const h = new Harness().start();
  const a = h.device();
  const bytes = text("abcdefghij");
  const hash = sha256ContentHash(bytes);
  const opened = one(h.request(status(a, hash, 10, 4), a.token)) as UploadStatusResponse;
  assert.deepEqual(
    [opened.kind, opened.state, opened.receivedChunks],
    ["upload-status", "open", []],
  );
  assert.equal(opened.requestCounter, null, "a transfer carries no counter");
  const first = one(
    h.request(chunk(a, hash, 0, bytes.slice(0, 4)), a.token),
  ) as UploadChunkResponse;
  assert.deepEqual([first.accepted, first.state, first.receivedChunks], [true, "open", [0]]);
  const resumed = one(h.request(status(a, hash, 10, 4), a.token)) as UploadStatusResponse;
  assert.deepEqual(resumed.receivedChunks, [0], "the device sends only the rest");
  one(h.request(chunk(a, hash, 2, bytes.slice(8)), a.token));
  const last = one(h.request(chunk(a, hash, 1, bytes.slice(4, 8)), a.token)) as UploadChunkResponse;
  assert.deepEqual([last.accepted, last.state, last.receivedChunks], [true, "complete", [0, 1, 2]]);
  assert.equal(h.store.contentHeld(VAULT, hash), true);
  assert.equal(a.push([createOp(opId(1), "a.md", hash, 10)]).results[0]?.outcome, "committed");
});

test("FR-097: a chunk whose bytes do not match its hash is refused and not received", () => {
  const h = new Harness().start();
  const a = h.device();
  const bytes = text("abcdefgh");
  const hash = sha256ContentHash(bytes);
  one(h.request(status(a, hash, 8, 4), a.token));
  const bad = one(
    h.request(chunk(a, hash, 0, text("zzzz"), bytes.slice(0, 4)), a.token),
  ) as UploadChunkResponse;
  assert.equal(bad.accepted, false);
  assert.deepEqual(bad.receivedChunks, []);
  const after = one(h.request(status(a, hash, 8, 4), a.token)) as UploadStatusResponse;
  assert.deepEqual(after.receivedChunks, []);
});

test("FR-097: assembled content that does not match its hash never completes", () => {
  const h = new Harness().start();
  const a = h.device();
  const claimed = sha256ContentHash(text("abcdefgh"));
  one(h.request(status(a, claimed, 8, 4), a.token));
  one(h.request(chunk(a, claimed, 0, text("abcd")), a.token));
  const last = one(h.request(chunk(a, claimed, 1, text("WXYZ")), a.token)) as UploadChunkResponse;
  assert.equal(last.state, "assembled-hash-mismatch");
  assert.equal(h.store.contentHeld(VAULT, claimed), false);
});

test("FR-124: transfers run in their own lanes and write only upload state", () => {
  const h = new Harness().start();
  const a = h.device();
  const bytes = text("abcd");
  const hash = sha256ContentHash(bytes);
  const mark = h.effects.length;
  one(h.request(status(a, hash, 4, 4), a.token));
  one(h.request(chunk(a, hash, 0, bytes), a.token));
  const effects = h.effects.slice(mark);
  assert.ok(
    effects.every((e) => e.lane !== "write"),
    "nothing in the write lane",
  );
  const durable = effects.filter((e) => ["open-upload", "put-chunk", "commit"].includes(e.kind));
  assert.deepEqual(
    durable.map((e) => e.kind),
    ["open-upload", "put-chunk"],
  );
});

test("FR-095: transfers pass checks 1 to 6", () => {
  const h = new Harness().start();
  const a = h.device();
  const hash = sha256ContentHash(text("x"));
  const invalid = one(h.request(status(a, hash, 1, 1), "no-such-token")) as Rejection;
  assert.equal(invalid.code, "not-authorized");
  const version = one(h.request({ ...status(a, hash, 1, 1), version: 3 }, a.token)) as Rejection;
  assert.equal(version.code, "version-unsupported");
  h.store.commit({
    vault: VAULT,
    expect: { head: h.store.loadBoot().vaults[0]?.head ?? (0n as never), files: [] },
    epochs: [
      {
        epoch: E0,
        status: "earlier",
        origin: "issued",
        cause: "first-start",
        createdAt: toServerTimeMs(0),
      },
    ],
  });
  const old = one(
    h.request({ ...status(a, hash, 1, 1), epoch: a.sign.epoch(E0) }, a.token),
  ) as Rejection;
  assert.equal(old.code, "epoch-mismatch");
  const lineage = one(
    h.request(
      { ...status(a, hash, 1, 1), lineage: a.sign.lineage(h.device("device-b").lineage) },
      a.token,
    ),
  ) as Rejection;
  assert.equal(lineage.code, "identity-conflict", "another device's lineage (check 6)");
  assert.equal(lineage.reason, "superseded-lineage");
});

test("FR-080: a transfer that fails check 4b hands its hold to the write lane", () => {
  const h = new Harness().start();
  const a = h.device();
  const unknown = "AgICAgICAgICAgICAgICAg" as never;
  const body = {
    ...status(a, sha256ContentHash(text("x")), 1, 1),
    lineage: a.sign.lineage(unknown),
  };
  const answer = one(h.request(body, a.token)) as Rejection;
  assert.equal(answer.code, "cursor-outside-history");
  assert.equal(h.store.loadBoot().meta.syncHold?.reason, "restore-suspected");
  const hold = h.effects.find(
    (e) =>
      e.kind === "commit" &&
      e.transaction.meta?.syncHold !== null &&
      e.transaction.meta !== undefined,
  );
  assert.equal(hold?.lane, "write", "only the write lane commits");
  assert.deepEqual(h.alerts(), [{ kind: "restore-suspected", vault: VAULT }]);
  assert.equal(h.state.phase.kind, "held");
  const later = one(h.request(status(a, sha256ContentHash(text("y")), 1, 1), a.token)) as Rejection;
  assert.equal(later.code, "sync-unavailable");
});

test("FR-099: a session idle for more than 7 days is reported expired, and the edit stays queued", () => {
  const h = new Harness().start();
  const a = h.device();
  const bytes = text("abcdefgh");
  const hash = sha256ContentHash(bytes);
  one(h.request(status(a, hash, 8, 4), a.token));
  one(h.request(chunk(a, hash, 0, bytes.slice(0, 4)), a.token));
  h.advanceClock(7 * 24 * 60 * 60 * 1000 + 1);
  const expired = one(h.request(status(a, hash, 8, 4), a.token)) as UploadStatusResponse;
  assert.equal(expired.state, "expired");
  const missing = a.push([createOp(opId(1), "a.md", hash, 8)]).results[0];
  assert.equal(missing?.outcome, "content-missing");
});
