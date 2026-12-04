import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type DownloadNotHeldResponse,
  type DownloadResponse,
  type FileId,
  type Operation,
  type Response,
  type RevisionId,
  sha256ContentHash,
  utf8Encode,
} from "@obsidockd/protocol";
import { base64Decode, base64Encode } from "#src/base64.js";
import { type Device, Harness } from "./support/harness.js";
import { createOp, E1, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);

function download(device: Device, source: unknown, offset: number, length: number) {
  return {
    version: 1,
    kind: "download",
    vault: VAULT,
    epoch: device.sign.epoch(),
    lineage: device.sign.lineage(device.lineage),
    coldStartId: null,
    source,
    offset,
    length,
  };
}

function fetch(
  h: Harness,
  device: Device,
  source: unknown,
  offset = 0,
  length = 1000,
): DownloadResponse {
  const responses: Response[] = h.request(download(device, source, offset, length), device.token);
  assert.equal(responses.length, 1);
  const response = responses[0] as DownloadResponse;
  assert.equal(response.kind, "download", JSON.stringify(response));
  return response;
}

function refused(h: Harness, device: Device, source: unknown): DownloadNotHeldResponse {
  const responses: Response[] = h.request(download(device, source, 0, 1000), device.token);
  assert.equal(responses.length, 1);
  const response = responses[0] as DownloadNotHeldResponse;
  assert.equal(response.kind, "download-not-held", JSON.stringify(response));
  return response;
}

const bytesOf = (response: DownloadResponse) => base64Decode(response.bytes) ?? new Uint8Array(0);

function setup() {
  const h = new Harness({ chunkSize: 4 }).start();
  const a = h.device();
  const first = text("first version");
  const hash = h.hold(first);
  const created = a.push([createOp(opId(1), "a.md", hash, first.length)]).results[0];
  return {
    h,
    a,
    first,
    hash,
    file: created?.file as FileId,
    revision: created?.revision?.revision as RevisionId,
  };
}

test("base64 round-trips every remainder length", () => {
  for (const length of [0, 1, 2, 3, 4, 5, 255]) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 37) & 255);
    const encoded = base64Encode(bytes);
    assert.equal(encoded, Buffer.from(bytes).toString("base64"));
    assert.deepEqual(base64Decode(encoded), bytes);
  }
  assert.equal(base64Decode("not base64!"), null);
});

test("FR-101: content is read by hash in byte ranges, resuming from any offset", () => {
  const { h, a, first, hash } = setup();
  const start = fetch(h, a, { hash }, 0, 100);
  assert.equal(start.hash, hash);
  assert.equal(start.totalSize, first.length);
  assert.equal(start.offset, 0);
  assert.deepEqual(bytesOf(start), first.slice(0, 4), "a slice is at most the chunk size");
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < first.length; offset += 4) {
    const part = fetch(h, a, { hash }, offset, 4);
    assert.equal(part.offset, offset);
    parts.push(bytesOf(part));
  }
  assert.deepEqual(Buffer.concat(parts), Buffer.from(first));
  const past = fetch(h, a, { hash }, 500, 4);
  assert.equal(bytesOf(past).length, 0);
  assert.equal(past.totalSize, first.length);
});

test("FR-051: a retained revision's content is read by its reference", () => {
  const { h, a, first, file, revision } = setup();
  const second = text("second");
  a.push([editOp(opId(2), file, revision, h.hold(second), second.length)]);
  const old = fetch(h, a, { revision: { revision, epoch: E1 } }, 0, 4);
  assert.equal(old.hash, sha256ContentHash(first));
  assert.deepEqual(bytesOf(old), first.slice(0, 4));
  assert.equal(old.current, undefined);
});

test("FR-051: a file's current revision is read by file ID, with its revision, path and state", () => {
  const { h, a, file, revision } = setup();
  const second = text("second");
  const edited = a.push([editOp(opId(2), file, revision, h.hold(second), second.length)])
    .results[0];
  const current = fetch(h, a, { file, current: true }, 4, 4);
  assert.equal(current.hash, sha256ContentHash(second));
  assert.deepEqual(bytesOf(current), second.slice(4, 6));
  assert.deepEqual(current.current, {
    revision: { revision: edited?.revision?.revision, epoch: E1 },
    path: "a.md",
    state: "live",
  });
});

test("FR-049: content the vault does not hold is answered download-not-held, with no hash or bytes", () => {
  const { h, a } = setup();
  const sources = [
    { hash: sha256ContentHash(text("never stored")) },
    { hash: sha256ContentHash(new Uint8Array(0)) },
    { file: "AAAAAAAAAAAAAAAAAAAAAA", current: true },
    { revision: { revision: "AAAAAAAAAAAAAAAAAAAAAA", epoch: E1 } },
  ];
  for (const source of sources) {
    const answer = refused(h, a, source);
    assert.deepEqual(Object.keys(answer).sort(), [
      "epoch",
      "kind",
      "requestCounter",
      "signedEpoch",
      "version",
    ]);
  }
});

test("P3-C1: an unknown file's current revision never reads as the empty content", () => {
  const { h, a } = setup();
  const answer = h.request(
    download(a, { file: "AAAAAAAAAAAAAAAAAAAAAA", current: true }, 0, 1000),
    a.token,
  )[0];
  assert.equal(answer?.kind, "download-not-held");
  assert.ok(!("hash" in (answer as object)), "no hash, least of all the empty hash");
  assert.ok(!("totalSize" in (answer as object)));
});

/** The vault loses this content's bytes: every later read reports it not held. */
function lose(h: Harness, hash: string): void {
  const store = h.store;
  const read = store.readOpFacts.bind(store);
  store.readOpFacts = (query) => {
    const facts = read(query);
    return { ...facts, heldSizes: facts.heldSizes?.filter((entry) => entry.hash !== hash) };
  };
}

test("FR-049: a known file whose current content is gone is answered download-not-held", () => {
  const { h, a, file, hash } = setup();
  lose(h, hash);
  refused(h, a, { file, current: true });
});

test("FR-051: a deleted current revision is answered with its revision when no content is held", () => {
  const { h, a, file, hash, revision } = setup();
  const deleted = a.push([
    {
      operationId: opId(2),
      envelope: null,
      kind: "delete",
      file,
      base: { revision, epoch: E1 },
      movedOutOfSyncedSet: false,
    } as Operation,
  ]).results[0];
  lose(h, hash);
  const answer = fetch(h, a, { file, current: true });
  assert.equal(answer.totalSize, 0);
  assert.deepEqual(answer.current, {
    revision: { revision: deleted?.revision?.revision, epoch: E1 },
    path: "a.md",
    state: "deleted",
  });
});

test("FR-100: content held only in another vault never satisfies a download", () => {
  const { h, a } = setup();
  const elsewhere = text("other vault");
  h.store.storeContent({
    vault: "vault-2",
    hash: sha256ContentHash(elsewhere),
    size: elsewhere.length as never,
    source: { kind: "bytes", bytes: elsewhere },
  });
  refused(h, a, { hash: sha256ContentHash(elsewhere) });
});
