/** Every message kind, once, over real HTTP against the core. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeCapabilitiesResponse, REQUEST_KINDS, sha256ContentHash } from "@obsidockd/protocol";
import { CHUNK_SIZE } from "#src/server.js";
import { post, startApp } from "./support/app.js";
import { newOperationId, RawDevice } from "./support/raw-device.js";

test("each message kind makes a round trip", async (t) => {
  const app = await startApp(t);
  const device = new RawDevice(app.url, await app.pair());
  const spoken = new Set<string>();
  const bytes = new TextEncoder().encode("first\n");

  const capabilities = await post(`${app.url}/sync/capabilities`, {
    kind: "capabilities",
    version: 1,
  });
  assert.equal(capabilities.status, 200);
  const stated = decodeCapabilitiesResponse(capabilities.body);
  assert.ok(stated.ok);
  assert.equal(stated.value.chunkSize, CHUNK_SIZE);
  assert.equal(stated.value.singleHost, true);
  spoken.add("capabilities");

  await device.begin();
  assert.ok(device.lineage !== null && device.epoch !== null);
  assert.equal(stated.value.epoch, device.epoch.epoch);
  assert.deepEqual(app.storage.tokens.boundLineages(device.paired.device), [
    device.lineage.lineage,
  ]);
  spoken.add("cold-start-begin");

  const manifest = await device.ask("manifest", "manifest-page", {
    coldStartId: device.coldStart,
    pageToken: null,
  });
  assert.equal(manifest.totalFiles, 0);
  device.cursor = manifest.snapshot;
  spoken.add("manifest");

  const hash = await device.upload(bytes, 4);
  assert.equal(hash, sha256ContentHash(bytes));
  spoken.add("upload-status").add("upload-chunk");

  const offered = await device.ask("offer", "offer-result", {
    coldStartId: device.coldStart,
    offers: [
      {
        kind: "reconcile-offer",
        operationId: newOperationId(),
        envelope: null,
        path: "offered.md",
        content: { hash, size: bytes.length },
        fromQueuedOperation: false,
      },
    ],
  });
  assert.equal(offered.results[0]?.outcome, "committed");
  spoken.add("offer");

  const page = await device.pull();
  device.coldStart = null;
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0]?.revisions[0]?.path, "offered.md");
  spoken.add("pull");

  const made = await device.create("pushed.md", "second\n");
  assert.equal(made.result?.outcome, "committed");
  spoken.add("push");

  const report = await device.ask("report", "report-accepted");
  assert.equal(report.requestCounter, device.counter);
  spoken.add("report");

  const confirmed = await device.ask("confirm-held", "held-confirmation", { hashes: [hash] });
  assert.deepEqual(confirmed.results, [{ hash, state: "held" }]);
  spoken.add("confirm-held");

  const download = await device.askTransfer("download", "download", {
    source: { hash },
    offset: 2,
    length: 3,
  });
  assert.equal(Buffer.from(download.bytes, "base64").toString(), "rst");
  assert.equal(download.totalSize, bytes.length);
  const missing = await device.askTransfer("download", "download-not-held", {
    source: { hash: sha256ContentHash(new Uint8Array([9])) },
    offset: 0,
    length: 10,
  });
  assert.equal(missing.kind, "download-not-held");
  spoken.add("download");

  assert.deepEqual([...spoken].sort(), [...REQUEST_KINDS].sort());
  assert.equal(app.crashes.count, 0);
});

test("a long answer is compressed, and an answer is never cached", async (t) => {
  const app = await startApp(t);
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  await device.create("long.md", "x".repeat(5_000));
  const { hash } = await device.create("long2.md", "y".repeat(5_000));
  const request = {
    ...device.transferEnvelope(),
    kind: "download",
    source: { hash },
    offset: 0,
    length: 5_000,
  };
  const plain = await post(`${app.url}/sync/download`, request, {
    token: device.paired.token,
    headers: { "accept-encoding": "gzip;q=0" },
  });
  assert.equal(plain.headers.get("content-encoding"), null);
  const packed = await post(`${app.url}/sync/download`, request, {
    token: device.paired.token,
    headers: { "accept-encoding": "br, gzip" },
  });
  assert.equal(packed.headers.get("content-encoding"), "gzip");
  assert.deepEqual(packed.body, plain.body);
  assert.equal(packed.headers.get("cache-control"), "no-store");
  assert.equal(packed.headers.get("access-control-allow-origin"), null);
});

test("an upload resumes after a break, and a wrong chunk is refused", async (t) => {
  const app = await startApp(t);
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  const bytes = new TextEncoder().encode("abcdefghij");
  const hash = sha256ContentHash(bytes);
  const open = { hash, size: bytes.length, chunkSize: 4 };
  await device.askTransfer("upload-status", "upload-status", open);
  const chunk = (index: number, content: string, of: string = content) =>
    device.askTransfer("upload-chunk", "upload-chunk", {
      hash,
      index,
      chunkHash: sha256ContentHash(new TextEncoder().encode(of)),
      bytes: Buffer.from(content).toString("base64"),
    });
  assert.equal((await chunk(2, "ij")).accepted, true);
  assert.equal((await chunk(0, "abcX", "abcd")).accepted, false);
  const resumed = await device.askTransfer("upload-status", "upload-status", open);
  assert.deepEqual(resumed.receivedChunks, [2]);
  assert.equal((await chunk(0, "abcd")).state, "open");
  assert.equal((await chunk(1, "efgh")).state, "complete");
  const again = await device.askTransfer("upload-status", "upload-status", open);
  assert.equal(again.state, "complete");
});

test("the health check needs no login and names nothing", async (t) => {
  const app = await startApp(t);
  const answer = await fetch(`${app.url}/healthz`);
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), { status: "ok" });
  const head = await fetch(`${app.url}/healthz`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal((await fetch(`${app.url}/healthz`, { method: "POST" })).status, 405);
});
