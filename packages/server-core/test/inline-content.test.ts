/** Content of small files inside the push that names them (`PushRequest.contents`). */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  canonicalRequest,
  decodeAnyRequest,
  encodeRequest,
  type InlineContent,
  type Operation,
  type PushRequest,
  type PushResponse,
  type SequencedRequest,
  sha256ContentHash,
  toSeq,
  utf8Encode,
} from "@obsidockd/protocol";
import { capabilitiesResponse } from "#src/capabilities.js";
import type { ServerEffect } from "#src/effects.js";
import { type Device, Harness } from "./support/harness.js";
import { createOp, E1, opId, VAULT } from "./support/requests.js";

const LIMITS = { maxContentBytes: 100, maxRequestBytes: 250 };
const bytesOf = (value: string) => utf8Encode(value);
const hashOf = (value: string): ContentHash => sha256ContentHash(bytesOf(value));
const inline = (value: string, hash = hashOf(value)): InlineContent => ({
  hash,
  bytes: Buffer.from(bytesOf(value)).toString("base64"),
});

/** A push with contents, as a device that was told it may sends it. */
function push(device: Device, operations: Operation[], contents: InlineContent[]): PushResponse {
  const body = device.pushBody(operations) as Record<string, unknown>;
  const response = device.send({ ...body, contents });
  assert.equal(response.kind, "push-result");
  return response as PushResponse;
}

const stored = (h: Harness, from = 0): ServerEffect[] =>
  h.effects.slice(from).filter((effect) => effect.kind === "store-content");
const outcomes = (response: PushResponse) => response.results.map((result) => result.outcome);
const journalKinds = (h: Harness) =>
  h.store
    .readPage({ vault: VAULT, after: toSeq(0n), memberOffset: null, pageSize: null })
    .entries.map((entry) => entry.kind);

test("a push that carries its small contents is committed with no upload and no second push", () => {
  const h = new Harness({ inlineContent: LIMITS }).start();
  const a = h.device();
  const answer = push(
    a,
    [createOp(opId(1), "one.md", hashOf("one"), 3), createOp(opId(2), "two.md", hashOf("two!"), 4)],
    [inline("one"), inline("two!")],
  );
  assert.deepEqual(outcomes(answer), ["committed", "committed"]);
  assert.deepEqual(journalKinds(h), ["create", "create"]);
  const effects = stored(h);
  assert.equal(effects.length, 2, "one store-content for each content");
  // The contents are kept before the first operation's facts are read.
  const begun = h.effects.indexOf(effects[0] as ServerEffect);
  const firstFacts = h.effects.findIndex(
    (effect, index) => index > begun && effect.kind === "read-op-facts",
  );
  assert.ok(h.effects.indexOf(effects[1] as ServerEffect) < firstFacts);
  // The first effect tells the store what the second brings; each names the device and the epoch.
  const [first, second] = effects.map((effect) =>
    effect.kind === "store-content" ? effect.command : null,
  );
  assert.ok(first?.source.kind === "bytes" && second?.source.kind === "bytes");
  assert.deepEqual(first.source.from, { device: a.name, epoch: E1 });
  assert.deepEqual(
    first.source.ahead?.map((content) => content.hash),
    [hashOf("two!")],
  );
  assert.equal(second.source.ahead, undefined);
});

test("the same push without its contents is answered content-missing, as it always was", () => {
  const h = new Harness({ inlineContent: LIMITS }).start();
  const a = h.device();
  const answer = a.push([createOp(opId(1), "one.md", hashOf("one"), 3)]);
  assert.deepEqual(outcomes(answer), ["content-missing"]);
  assert.equal(stored(h).length, 0);
});

test("a server that takes no content inside a push leaves it unread", () => {
  const h = new Harness().start();
  const a = h.device();
  const answer = push(a, [createOp(opId(1), "one.md", hashOf("one"), 3)], [inline("one")]);
  assert.deepEqual(outcomes(answer), ["content-missing"]);
  assert.equal(stored(h).length, 0);
  assert.deepEqual(journalKinds(h), []);
});

test("bytes that are not the content named are not kept, and their operation waits for an upload", () => {
  const h = new Harness({ inlineContent: LIMITS }).start();
  const a = h.device();
  const answer = push(
    a,
    [
      createOp(opId(1), "wrong.md", hashOf("right"), 5),
      createOp(opId(2), "short.md", hashOf("four"), 9),
      createOp(opId(3), "good.md", hashOf("good"), 4),
    ],
    [
      // Other bytes under the hash of the operation, a size that differs, and a good one.
      inline("wrong", hashOf("right")),
      inline("four"),
      inline("good"),
    ],
  );
  assert.deepEqual(outcomes(answer), ["content-missing", "content-missing", "committed"]);
  assert.equal(stored(h).length, 1);
  assert.equal(h.store.contentHeld(VAULT, hashOf("right")), false);
});

test("content no operation of the push names is not kept", () => {
  const h = new Harness({ inlineContent: LIMITS }).start();
  const a = h.device();
  const answer = push(
    a,
    [createOp(opId(1), "one.md", hashOf("one"), 3)],
    [inline("stray"), inline("one"), inline("one")],
  );
  assert.deepEqual(outcomes(answer), ["committed"]);
  assert.equal(stored(h).length, 1, "the named content, once");
});

test("the limits hold: a content too large, and contents beyond the push's total, are left out", () => {
  const h = new Harness({ inlineContent: LIMITS }).start();
  const a = h.device();
  const large = "x".repeat(101);
  const parts = ["a".repeat(100), "b".repeat(100), "c".repeat(100)];
  const answer = push(
    a,
    [
      createOp(opId(1), "large.md", hashOf(large), 101),
      ...parts.map((part, index) => createOp(opId(2 + index), `p${index}.md`, hashOf(part), 100)),
    ],
    [inline(large), ...parts.map((part) => inline(part))],
  );
  // 250 bytes of content in one push: the first two parts fit, the third does not.
  assert.deepEqual(outcomes(answer), [
    "content-missing",
    "committed",
    "committed",
    "content-missing",
  ]);
  assert.equal(stored(h).length, 2);
});

test("a push that is rejected keeps none of its contents", () => {
  const h = new Harness({ inlineContent: LIMITS }).start();
  const a = h.device();
  const body = a.pushBody([createOp(opId(1), "one.md", hashOf("one"), 3)]) as Record<
    string,
    unknown
  >;
  const responses = h.request({ ...body, contents: [inline("one")] }, "not-a-token");
  assert.equal(responses[0]?.kind, "rejection");
  assert.equal(stored(h).length, 0);
});

test("a push sent again after its answer was lost is answered from its records, contents or not", () => {
  const h = new Harness({ inlineContent: LIMITS }).start();
  const a = h.device();
  const operations = [createOp(opId(1), "one.md", hashOf("one"), 3)];
  const first = push(a, operations, [inline("one")]);
  const before = h.effects.length;
  const again = push(a, operations, [inline("one")]);
  assert.deepEqual(outcomes(again), ["committed"]);
  assert.deepEqual(again.results[0]?.revision, first.results[0]?.revision);
  assert.deepEqual(journalKinds(h), ["create"]);
  // The content is held already: it is handed to the store again, which keeps what it has.
  assert.equal(stored(h, before).length, 1);
});

test("the capabilities name the limits only on a server that takes content inside a push", () => {
  const base = { requestedVersion: 1, versions: { current: 1, previous: null }, epoch: E1 };
  const without = capabilitiesResponse({ ...base, chunkSize: 65_536 });
  assert.equal("inlineContent" in without, false);
  assert.equal("downloadMany" in without, false);
  const withIt = capabilitiesResponse({ ...base, chunkSize: 65_536, inlineContent: LIMITS });
  assert.deepEqual(withIt.inlineContent, LIMITS);
});

test("a push without contents has the canonical bytes it had before contents existed", () => {
  const h = new Harness().start();
  const a = h.device();
  const body = a.pushBody([createOp(opId(1), "one.md", hashOf("one"), 3)]);
  const decoded = decodeAnyRequest(body);
  assert.ok(decoded.ok && decoded.value.kind === "push");
  const request = decoded.value as PushRequest;
  assert.equal("contents" in request, false);
  const plain = canonicalRequest(request as SequencedRequest);
  const carrying = canonicalRequest({ ...request, contents: [inline("one")] } as SequencedRequest);
  // With contents the bytes go on after the ones of the push without: nothing before them moved.
  assert.ok(carrying.length > plain.length);
  assert.deepEqual(carrying.subarray(0, plain.length), plain);
  // And the wire form round-trips.
  const sent = decodeAnyRequest(encodeRequest({ ...request, contents: [inline("one")] }));
  assert.ok(sent.ok && sent.value.kind === "push");
  assert.deepEqual((sent.value as PushRequest).contents, [inline("one")]);
});
