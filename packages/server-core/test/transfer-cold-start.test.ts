import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ColdStartBeginResponse,
  type ColdStartId,
  type DownloadResponse,
  type EpochId,
  type Rejection,
  type Response,
  type SignedLineage,
  sha256ContentHash,
  toServerTimeMs,
  type UploadChunkResponse,
  type UploadStatusResponse,
  utf8Encode,
} from "@obsidockd/protocol";
import { type Device, Harness } from "./support/harness.js";
import { begin, COLD, E0, E1, E9, VAULT, wire } from "./support/requests.js";

const OTHER_COLD = "BAQEBAQEBAQEBAQEBAQEBA" as ColdStartId;

function show(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}` : v));
}

function one(responses: readonly Response[]): Response {
  assert.equal(responses.length, 1);
  return responses[0] as Response;
}

/** The server's epoch moved on from E0 while the device holds it (SP-298's E1, here E0). */
function recordEarlier(h: Harness): void {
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
}

/** A cold-start begin with this ID, naming the lineage the device holds. Returns the new one. */
function beginWith(h: Harness, a: Device, id: ColdStartId, holds: SignedLineage): SignedLineage {
  const body = wire(begin(a.sign, { lineage: holds, priorLineage: holds, coldStartId: id }));
  const answer = one(h.request(body, a.token)) as ColdStartBeginResponse;
  assert.equal(answer.kind, "cold-start-begun", show(answer));
  return answer.lineage;
}

interface Envelope {
  readonly epoch: EpochId;
  readonly lineage: SignedLineage;
  readonly coldStartId: ColdStartId | null;
}

function transfer(a: Device, env: Envelope, kind: string): Record<string, unknown> {
  return {
    version: 1,
    kind,
    vault: VAULT,
    epoch: a.sign.epoch(env.epoch),
    lineage: env.lineage,
    coldStartId: env.coldStartId,
  };
}

function status(a: Device, env: Envelope, bytes: Uint8Array): Record<string, unknown> {
  return {
    ...transfer(a, env, "upload-status"),
    hash: sha256ContentHash(bytes),
    size: bytes.length,
    chunkSize: bytes.length,
  };
}

function chunk(a: Device, env: Envelope, bytes: Uint8Array): Record<string, unknown> {
  return {
    ...transfer(a, env, "upload-chunk"),
    hash: sha256ContentHash(bytes),
    index: 0,
    chunkHash: sha256ContentHash(bytes),
    bytes: Buffer.from(bytes).toString("base64"),
  };
}

function rejected(response: Response): Rejection {
  assert.equal(response.kind, "rejection", show(response));
  return response as Rejection;
}

test("FR-095, SP-298: a valid cold-start ID stands in for the epoch, so an upload carrying the earlier epoch is accepted", () => {
  const h = new Harness().start();
  const a = h.device();
  const l2 = beginWith(h, a, COLD, a.sign.lineage(a.lineage));
  recordEarlier(h);
  const bytes = utf8Encode("reconcile content");
  const env = { epoch: E0, lineage: l2, coldStartId: COLD };
  const opened = one(h.request(status(a, env, bytes), a.token)) as UploadStatusResponse;
  assert.equal(opened.kind, "upload-status", show(opened));
  assert.equal(opened.epoch, E1, "answered in the current epoch");
  const done = one(h.request(chunk(a, env, bytes), a.token)) as UploadChunkResponse;
  assert.deepEqual([done.kind, done.accepted, done.state], ["upload-chunk", true, "complete"]);
  assert.equal(h.store.contentHeld(VAULT, sha256ContentHash(bytes)), true);
});

test("FR-095: a valid cold-start ID serves a download carrying the earlier epoch", () => {
  const h = new Harness().start();
  const a = h.device();
  const bytes = utf8Encode("server content");
  const hash = h.hold(bytes);
  const l2 = beginWith(h, a, COLD, a.sign.lineage(a.lineage));
  recordEarlier(h);
  const body = {
    ...transfer(a, { epoch: E0, lineage: l2, coldStartId: COLD }, "download"),
    source: { hash },
    offset: 0,
    length: bytes.length,
  };
  const answer = one(h.request(body, a.token)) as DownloadResponse;
  assert.equal(answer.kind, "download", show(answer));
  assert.equal(answer.hash, hash);
});

test("FR-095, SP-298: a cold-start ID whose record names a different lineage is evaluated as absent", () => {
  const h = new Harness().start();
  const a = h.device();
  const l2 = beginWith(h, a, COLD, a.sign.lineage(a.lineage));
  // A second reconcile issues L3 under a new ID, so COLD's record still names L2.
  const l3 = beginWith(h, a, OTHER_COLD, l2);
  recordEarlier(h);
  const bytes = utf8Encode("x");
  const stale = rejected(
    one(h.request(status(a, { epoch: E0, lineage: l3, coldStartId: COLD }, bytes), a.token)),
  );
  assert.equal(stale.code, "epoch-mismatch", "the record names L2, not the request's L3");
  const superseded = rejected(
    one(h.request(status(a, { epoch: E0, lineage: l2, coldStartId: COLD }, bytes), a.token)),
  );
  assert.equal(superseded.code, "epoch-mismatch", "L2 is no longer the device's current lineage");
  const current = one(
    h.request(status(a, { epoch: E0, lineage: l3, coldStartId: OTHER_COLD }, bytes), a.token),
  );
  assert.equal(current.kind, "upload-status", "the current reconcile's ID is valid");
});

test("FR-095: another device's cold-start ID, or one never issued, is evaluated as absent", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const l2 = beginWith(h, a, COLD, a.sign.lineage(a.lineage));
  beginWith(h, b, OTHER_COLD, b.sign.lineage(b.lineage));
  recordEarlier(h);
  const bytes = utf8Encode("x");
  for (const id of [OTHER_COLD, "BQUFBQUFBQUFBQUFBQUFBQ" as ColdStartId]) {
    const answer = rejected(
      one(h.request(status(a, { epoch: E0, lineage: l2, coldStartId: id }, bytes), a.token)),
    );
    assert.equal(answer.code, "epoch-mismatch", show(id));
  }
});

test("FR-095, FR-080: a valid cold-start ID skips check 4b, and any other ID meets it", () => {
  const h = new Harness().start();
  const a = h.device();
  const l2 = beginWith(h, a, COLD, a.sign.lineage(a.lineage));
  const bytes = utf8Encode("x");
  // E9 has no record at all: without a valid ID it suggests a restore (check 4b).
  const valid = one(
    h.request(status(a, { epoch: E9, lineage: l2, coldStartId: COLD }, bytes), a.token),
  );
  assert.equal(valid.kind, "upload-status", show(valid));
  assert.equal(h.store.loadBoot().meta.syncHold, null, "no hold");
  const invalid = rejected(
    one(h.request(status(a, { epoch: E9, lineage: l2, coldStartId: OTHER_COLD }, bytes), a.token)),
  );
  assert.equal(invalid.code, "cursor-outside-history");
  assert.equal(h.store.loadBoot().meta.syncHold?.reason, "restore-suspected");
});

test("FR-095: a valid cold-start ID skips only 4b and 5, so an invalid token is still not-authorized", () => {
  const h = new Harness().start();
  const a = h.device();
  const l2 = beginWith(h, a, COLD, a.sign.lineage(a.lineage));
  const body = status(a, { epoch: E1, lineage: l2, coldStartId: COLD }, utf8Encode("x"));
  assert.equal(rejected(one(h.request(body, "no-such-token"))).code, "not-authorized");
  const version = rejected(one(h.request({ ...body, version: 3 }, a.token)));
  assert.equal(version.code, "version-unsupported");
});
