/**
 * Many small contents in the answer to one download (`DownloadRequest.more`): what the device asks
 * for, that it uses what it got only after the same check as downloaded bytes, and that a device or
 * a server that knows nothing of it sees the traffic it always saw.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  CapabilitiesResponse,
  ContentHash,
  DownloadRequest,
  FileId,
  PresentedEntry,
  Response,
  TransferRequest,
} from "@obsidockd/protocol";
import { E1, entry, hashOf, page, path, Rig, serveContents, text } from "./harness.js";

const MANY = { maxContents: 10, maxBytes: 1_000 };
const file = (n: number): FileId => `G${n}` as FileId;
const body = (n: number): string => `content of new file ${n}`;
const at = (n: number) => path(`notes/new-${n}.md`);

/** Three new files of the server, one entry each. */
function entries(count = 3): PresentedEntry[] {
  return Array.from({ length: count }, (_, i) =>
    entry({
      seq: 101 + i,
      file: file(i),
      revision: `N${i}`,
      content: body(i),
      path: at(i),
      kind: "create",
    }),
  );
}

const contents = (count = 3) =>
  new Map(Array.from({ length: count }, (_, i) => [`N${i}`, body(i)] as const));

const downloads = (rig: Rig): DownloadRequest[] =>
  rig.transfers.filter((request): request is DownloadRequest => request.kind === "download");

/** A server that adds to its answer every further content asked for, or other bytes under its hash. */
function servingMore(
  known: ReadonlyMap<string, string>,
  wrong: ReadonlySet<ContentHash> = new Set(),
): (request: TransferRequest) => Response | null {
  const single = serveContents(known);
  return (request) => {
    const answer = single(request);
    if (request.kind !== "download" || answer === null || answer.kind !== "download") return answer;
    const more = (request.more ?? []).flatMap((hash) => {
      const found = [...known.values()].find((value) => hashOf(value) === hash);
      if (found === undefined) return [];
      const bytes = wrong.has(hash) ? text("not what was asked for") : text(found);
      return [{ hash, bytes: Buffer.from(bytes).toString("base64") }];
    });
    return more.length === 0 ? answer : { ...answer, more };
  };
}

function capabilities(extra: Partial<CapabilitiesResponse>): CapabilitiesResponse {
  return {
    version: 1,
    epoch: E1,
    currentVersion: 1,
    previousVersion: null,
    chunkSize: 65_536,
    singleHost: true,
    ...extra,
  };
}

/** Boots a device, tells it what the server can do, and answers its start pull with the entries. */
function pull(
  options: { batching: boolean; server?: Partial<CapabilitiesResponse> },
  respond: (request: TransferRequest) => Response | null,
  list = entries(),
): Rig {
  const rig = Rig.synced({ batching: options.batching });
  rig.respondTransfer = respond;
  rig.boot();
  if (options.batching) {
    rig.input({ kind: "capabilities", capabilities: capabilities(options.server ?? {}) });
  }
  rig.input({ kind: "response", response: page(rig.counter(), list) });
  return rig;
}

function assertAllArrived(rig: Rig, count = 3): void {
  for (let i = 0; i < count; i++) {
    assert.equal(rig.read(at(i)), body(i), `file ${i} holds its content`);
    assert.equal(rig.bindingOf(file(i))?.baseHash, hashOf(body(i)));
  }
  assert.equal(rig.snapshot().state.cursor?.seq, BigInt(100 + count));
  assert.equal(rig.snapshot().blocked.length, 0);
}

test("one download brings the contents of the entries that follow, and each file is written", () => {
  const rig = pull({ batching: true, server: { downloadMany: MANY } }, servingMore(contents()));
  const asked = downloads(rig);
  assert.equal(asked.length, 1, "one request for three files");
  assert.deepEqual(asked[0]?.more, [hashOf(body(1)), hashOf(body(2))]);
  assertAllArrived(rig);
  // Each content went through the same check as a downloaded one: hashed before it was staged.
  const hashed = rig.emitted.filter((effect) => effect.kind === "hash-content").length;
  assert.ok(hashed >= 3, "every content was hashed");
  assert.deepEqual(rig.state.work.moreContents ?? [], [], "nothing is kept once it is used");
});

test("a device that may not batch, or a server that says nothing, downloads one by one as before", () => {
  for (const options of [{ batching: false }, { batching: true, server: {} }]) {
    const rig = pull(options, servingMore(contents()));
    const asked = downloads(rig);
    assert.equal(asked.length, 3);
    for (const request of asked) assert.equal("more" in request, false);
    assertAllArrived(rig);
  }
});

test("a server that states the capability and brings nothing is asked for each content alone", () => {
  const rig = pull({ batching: true, server: { downloadMany: MANY } }, serveContents(contents()));
  assert.equal(downloads(rig).length, 3);
  assertAllArrived(rig);
});

test("bytes that are not the content of their hash are never written: the content is asked for alone", () => {
  const wrong = new Set([hashOf(body(1))]);
  const rig = pull(
    { batching: true, server: { downloadMany: MANY } },
    servingMore(contents(), wrong),
  );
  const asked = downloads(rig);
  // The first request brought file 1 with other bytes. Its check failed, as a download's would, and
  // the second attempt asked the server for that revision alone.
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[1]?.source, { revision: { revision: "N1", epoch: E1 } });
  assert.equal(rig.store.readStaged(hashOf("not what was asked for")), null);
  assertAllArrived(rig);
});

test("the limits hold: no more contents than the server allows, none larger than one slice", () => {
  const list = entries(6);
  const rig = pull(
    { batching: true, server: { downloadMany: { maxContents: 2, maxBytes: 1_000 } } },
    servingMore(contents(6)),
    list,
  );
  const asked = downloads(rig);
  assert.deepEqual(
    asked.map((request) => request.more?.length ?? 0),
    [2, 2],
    "six files in two requests of three",
  );
  assertAllArrived(rig, 6);
  const small = pull(
    { batching: true, server: { downloadMany: { maxContents: 10, maxBytes: 30 } } },
    servingMore(contents()),
  );
  // 30 bytes of further content hold one content of 21 bytes, not two.
  assert.deepEqual(
    downloads(small).map((request) => request.more?.length ?? 0),
    [1, 0],
  );
  assertAllArrived(small);
});

test("what an answer brought is lost with a crash, and asked for again", () => {
  const rig = pull({ batching: true, server: { downloadMany: MANY } }, servingMore(contents()), []);
  // Stop at the first write, with two contents kept in memory.
  rig.input({ kind: "response", response: page(rig.counter(), []) });
  const fresh = Rig.synced({ batching: true });
  fresh.respondTransfer = servingMore(contents());
  fresh.boot();
  fresh.input({ kind: "capabilities", capabilities: capabilities({ downloadMany: MANY }) });
  const stopped = fresh.input(
    { kind: "response", response: page(fresh.counter(), entries()) },
    (effect) => effect.kind === "vault-apply",
  );
  assert.ok(stopped !== null);
  assert.equal(fresh.state.work.moreContents?.length, 2);
  fresh.crash();
  fresh.boot();
  fresh.input({ kind: "capabilities", capabilities: capabilities({ downloadMany: MANY }) });
  fresh.input({ kind: "response", response: page(fresh.counter(), entries()) });
  assertAllArrived(fresh);
});
