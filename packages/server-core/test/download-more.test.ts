/** Many small contents in the answer to one download (`DownloadRequest.more`). */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type DownloadResponse,
  type Response,
  sha256ContentHash,
  utf8Encode,
} from "@obsidockd/protocol";
import { type Device, Harness } from "./support/harness.js";
import { VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const b64 = (value: string) => Buffer.from(text(value)).toString("base64");
const MANY = { maxContents: 3, maxBytes: 20 };

function ask(h: Harness, device: Device, hash: ContentHash, more?: unknown): DownloadResponse {
  const body = {
    version: 1,
    kind: "download",
    vault: VAULT,
    epoch: device.sign.epoch(),
    lineage: device.sign.lineage(device.lineage),
    coldStartId: null,
    source: { hash },
    offset: 0,
    length: 1000,
    ...(more === undefined ? {} : { more }),
  };
  const responses: Response[] = h.request(body, device.token);
  assert.equal(responses.length, 1);
  const response = responses[0] as DownloadResponse;
  assert.equal(response.kind, "download", JSON.stringify(response));
  return response;
}

function world(options: ConstructorParameters<typeof Harness>[0] = { downloadMany: MANY }) {
  const h = new Harness({ chunkSize: 8, ...options }).start();
  const a = h.device();
  const held = (value: string): ContentHash => h.hold(text(value));
  return { h, a, held };
}

const reads = (h: Harness, from: number) =>
  h.effects.slice(from).filter((effect) => effect.kind === "read-content").length;

test("a download brings the further contents asked for, each whole, beside the one it names", () => {
  const { h, a, held } = world();
  const [one, two, three] = ["one", "two", "three"].map(held) as [
    ContentHash,
    ContentHash,
    ContentHash,
  ];
  const before = h.effects.length;
  const answer = ask(h, a, one, [two, three]);
  assert.equal(answer.hash, one);
  assert.equal(answer.bytes, b64("one"));
  assert.deepEqual(answer.more, [
    { hash: two, bytes: b64("two") },
    { hash: three, bytes: b64("three") },
  ]);
  assert.equal(reads(h, before), 3, "one read-content for each content");
});

test("without more, and on a server that answers one at a time, the answer is what it always was", () => {
  const { h, a, held } = world();
  const [one, two] = ["one", "two"].map(held) as [ContentHash, ContentHash];
  const plain = ask(h, a, one);
  assert.equal("more" in plain, false);
  const single = world({});
  const [first, second] = ["one", "two"].map(single.held) as [ContentHash, ContentHash];
  const answer = ask(single.h, single.a, first, [second]);
  assert.equal(answer.bytes, b64("one"));
  assert.equal("more" in answer, false);
  assert.equal(two, second);
});

test("content the vault lacks, content larger than one slice and content past the limits are left out", () => {
  const { h, a, held } = world();
  const one = held("one");
  const large = held("123456789");
  const [p1, p2, p3, p4] = ["aaaaaaaa", "bbbbbbbb", "cccccccc", "dd"].map(held) as ContentHash[];
  const absent = sha256ContentHash(text("nobody sent this"));
  // Three contents may be asked for: the absent one, the large one and the first part.
  const answer = ask(h, a, one, [absent, large, p1, p2, p3, p4]);
  assert.deepEqual(
    answer.more?.map((content) => content.hash),
    [p1],
    "the limit of three contents asked for is counted before the vault is looked at",
  );
  // 20 bytes of further content: two of eight fit, the third of eight does not, the two bytes do.
  const wide = world({ downloadMany: { maxContents: 10, maxBytes: 20 } });
  const again = ["one", "123456789", "aaaaaaaa", "bbbbbbbb", "cccccccc", "dd"].map(wide.held);
  const [w1, wLarge, w2, w3, w4, w5] = again as ContentHash[];
  const second = ask(wide.h, wide.a, w1 as ContentHash, [absent, wLarge, w2, w3, w4, w5, w2, w1]);
  assert.deepEqual(
    second.more?.map((content) => content.hash),
    [w2, w3, w5],
  );
});

test("a list that is no list of hashes is read as no list", () => {
  const { h, a, held } = world();
  const one = held("one");
  for (const more of [["not a hash"], [42], "x", { hash: one }]) {
    const responses: Response[] = h.request(
      {
        version: 1,
        kind: "download",
        vault: VAULT,
        epoch: a.sign.epoch(),
        lineage: a.sign.lineage(a.lineage),
        coldStartId: null,
        source: { hash: one },
        offset: 0,
        length: 1000,
        more,
      },
      a.token,
    );
    assert.equal(responses.length, 1);
    // Malformed at the codec: a rejection, as for any malformed transfer. Never a crash.
    assert.ok(["rejection", "download"].includes(responses[0]?.kind ?? ""));
    if (responses[0]?.kind === "download") assert.equal("more" in responses[0], false);
  }
});

test("a download refused by the checks brings nothing, with more or without", () => {
  const { h, a, held } = world();
  const [one, two] = ["one", "two"].map(held) as [ContentHash, ContentHash];
  const responses: Response[] = h.request(
    {
      version: 1,
      kind: "download",
      vault: VAULT,
      epoch: a.sign.epoch(),
      lineage: a.sign.lineage(a.lineage),
      coldStartId: null,
      source: { hash: one },
      offset: 0,
      length: 1000,
      more: [two],
    },
    "not-a-token",
  );
  assert.equal(responses[0]?.kind, "rejection");
});
