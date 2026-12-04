/** Resumable downloads (T240: FR-053, FR-101). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Response, TransferRequest } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  currentDownload,
  keepPartial,
  resumeDownload,
  revisionDownload,
  revisionDownloadByStatedHash,
} from "#src/pull/download.js";
import { A_MD, C1, entry, F1, hashOf, page, Rig, rev, serveContents, text } from "./harness.js";

/** 20 bytes: 5 ranges of 4. */
const C2 = "0123456789abcdefghij";
const contents = new Map([["R101", C2]]);

/** Serves R101, recording the offset of every download, and lets a test drop or damage answers. */
class Server {
  readonly offsets: number[] = [];
  /** Offsets whose next request gets no answer, as when the connection drops. */
  readonly drop = new Set<number>();
  /** Answers from this offset on carry other bytes of the same length. */
  damageFrom: number | null = null;
  readonly #serve = serveContents(contents);

  respond = (request: TransferRequest): Response | null => {
    if (request.kind !== "download") return null;
    this.offsets.push(request.offset);
    if (this.drop.delete(request.offset)) return null;
    const answer = this.#serve(request);
    if (this.damageFrom === null || request.offset < this.damageFrom) return answer;
    if (answer?.kind !== "download") return answer;
    this.damageFrom = null;
    const bytes = Buffer.from(answer.bytes, "base64").map((b) => b ^ 0xff);
    return { ...answer, bytes: Buffer.from(bytes).toString("base64") };
  };
}

/** A synced device with 4-byte downloads, answering its start pull with R101 of F1. */
function pulling(server: Server): Rig {
  const rig = Rig.synced({ chunkSize: 4 });
  rig.respondTransfer = server.respond;
  rig.boot();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
  });
  return rig;
}

/** The next pull, here the periodic one, is answered with the same entry again. */
function retry(rig: Rig): void {
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(rig.lastSent().kind, "pull");
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
  });
}

const vaultWrites = (rig: Rig, from = 0) =>
  rig.emitted.slice(from).filter((e) => e.kind === "vault-apply").length;

test("FR-101, SP-192: after the connection drops at 40%, the device requests only the remainder", () => {
  const server = new Server();
  server.drop.add(8);
  const rig = pulling(server);
  assert.deepEqual(server.offsets, [0, 4, 8], "8 of 20 bytes arrived, then no answer");
  assert.equal(rig.read(A_MD), C1, "nothing is written from part of the content");
  assert.equal(rig.snapshot().state.cursor?.seq, 100n, "the cursor does not pass the entry");
  const mark = server.offsets.length;
  retry(rig);
  assert.deepEqual(server.offsets.slice(mark), [8, 12, 16], "only the remainder is requested");
  assert.equal(rig.read(A_MD), C2, "the assembled content matches the hash and is written");
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C2));
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
  assert.equal(rig.state.work.partialDownload, undefined, "the kept bytes were used once");
});

test("FR-101, FR-145: a range with no answer within the reply timer keeps what arrived, and the download resumes", () => {
  const server = new Server();
  const rig = Rig.synced({ chunkSize: 4 });
  rig.respondTransfer = server.respond;
  rig.boot();
  const isRange = (offset: number) => (e: DeviceEffect) =>
    e.kind === "transfer" && e.request.kind === "download" && e.request.offset === offset;
  const stalled = rig.input(
    { kind: "response", response: page(rig.counter(), [entry({ seq: 101, content: C2 })]) },
    isRange(12),
  );
  assert.ok(stalled !== null && stalled.kind === "transfer");
  assert.equal(stalled.replyTimeoutMs, 30_000, "the reply timer guards each range");
  // The driver delivers the expiry; the range in flight is never answered.
  rig.open = null;
  rig.input({ kind: "timer", purpose: "reply", effect: stalled.id });
  assert.equal(rig.state.work.partialDownload?.offset, 12);
  assert.equal(rig.read(A_MD), C1);
  const mark = server.offsets.length;
  retry(rig);
  assert.deepEqual(server.offsets.slice(mark), [12, 16]);
  assert.equal(rig.read(A_MD), C2);
});

test("FR-053: a resumed download whose assembled bytes do not match is a failed attempt; the next starts from 0 and nothing wrong is written", () => {
  const server = new Server();
  server.drop.add(8);
  const rig = pulling(server);
  server.damageFrom = 8;
  const mark = server.offsets.length;
  const writes = rig.emitted.length;
  retry(rig);
  assert.deepEqual(
    server.offsets.slice(mark),
    [8, 12, 16, 0, 4, 8, 12, 16],
    "the resumed attempt fails verification, and the second attempt reads everything",
  );
  assert.equal(rig.read(A_MD), C2);
  const staged = rig.emitted
    .slice(writes)
    .filter(
      (e): e is Extract<DeviceEffect, { kind: "stage-content" }> => e.kind === "stage-content",
    );
  assert.deepEqual(
    staged.map((e) => e.hash),
    [hashOf(C2)],
    "only verified bytes are staged",
  );
  assert.equal(vaultWrites(rig, writes), 1, "one vault write, of the verified content");
});

test("FR-101: bytes kept from a download of other content are not used", () => {
  const server = new Server();
  server.drop.add(8);
  const rig = pulling(server);
  const other = revisionDownload(F1, rev("R7"), hashOf("other content"));
  assert.equal(resumeDownload(rig.state, other).download.offset, 0);
  assert.equal(resumeDownload(rig.state, other).state, rig.state, "the kept bytes stay kept");
  const same = revisionDownload(F1, rev("R101"), hashOf(C2));
  const resumed = resumeDownload(rig.state, same);
  assert.equal(resumed.download.offset, 8);
  assert.equal(resumed.state.work.partialDownload, undefined);
  const later = { ...same, attempt: 2 };
  assert.equal(resumeDownload(rig.state, later).download.offset, 0, "a later attempt starts at 0");
});

test("FR-101: a current-revision download or one with no known hash is never resumed, since its content can change", () => {
  const rig = Rig.synced({ chunkSize: 4 }).ready();
  const progress = (download: ReturnType<typeof currentDownload>) => ({
    ...download,
    offset: 4,
    parts: [text("0123")],
    totalSize: 20,
    statedHash: hashOf(C2),
  });
  for (const download of [currentDownload(F1), revisionDownloadByStatedHash(F1, rev("R101"))]) {
    assert.equal(keepPartial(rig.state, progress(download)), rig.state);
  }
  const kept = keepPartial(rig.state, progress(revisionDownload(F1, rev("R101"), hashOf(C2))));
  assert.equal(kept.work.partialDownload?.offset, 4);
});
