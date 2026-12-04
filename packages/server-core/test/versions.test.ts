import assert from "node:assert/strict";
import { test } from "node:test";
import {
  defaultVersionRegistry,
  PROTOCOL_VERSION_CURRENT,
  type PushResponse,
  type Rejection,
  type Response,
  utf8Encode,
} from "@obsidockd/protocol";
import {
  codecAt,
  decodeAtVersion,
  responseVersion,
  servedVersion,
  supportedVersionsOf,
} from "#src/versions.js";
import { type Device, Harness } from "./support/harness.js";
import { createOp, opId } from "./support/requests.js";
import { zeroAndOne } from "./support/version-zero.js";

/** A version 0 body: version 0, and operations with no `envelope` field. */
function atZero(body: unknown): Record<string, unknown> {
  const raw = body as Record<string, unknown>;
  const ops = raw.operations as Record<string, unknown>[] | undefined;
  return {
    ...raw,
    version: 0,
    ...(ops === undefined ? {} : { operations: ops.map(({ envelope: _envelope, ...op }) => op) }),
  };
}

function head(h: Harness): bigint | undefined {
  return h.store.loadBoot().vaults[0]?.head;
}

function only(device: Device, body: unknown): Response {
  return device.send(body);
}

test("servedVersion serves exactly the versions the registry holds (check 1)", () => {
  const registry = zeroAndOne();
  assert.equal(servedVersion(registry, 0), 0);
  assert.equal(servedVersion(registry, 1), 1);
  assert.equal(servedVersion(registry, 2), null);
  assert.equal(servedVersion(registry, null), null);
  assert.equal(servedVersion(defaultVersionRegistry(), 0), null);
  assert.deepEqual(supportedVersionsOf(registry), [0, 1]);
  assert.equal(codecAt(registry, 0)?.version, 0);
  assert.equal(codecAt(registry, 7), null);
});

test("FR-086: a response states the request's version when served, else the current one", () => {
  assert.equal(responseVersion([0, 1], 0), 0);
  assert.equal(responseVersion([0, 1], 1), 1);
  assert.equal(responseVersion([0, 1], 2), PROTOCOL_VERSION_CURRENT);
  assert.equal(responseVersion([1], 0), PROTOCOL_VERSION_CURRENT);
  assert.equal(responseVersion([1], null), PROTOCOL_VERSION_CURRENT);
});

test("decodeAtVersion decodes stage 2 with the codec of the stated version, and no other", () => {
  const h = new Harness().start();
  const a = h.device();
  const v1 = a.pullBody();
  const registry = zeroAndOne();
  assert.equal(decodeAtVersion(registry, 1, v1)?.kind, "request");
  assert.equal(decodeAtVersion(registry, 0, atZero(v1))?.kind, "request");
  // A version 1 codec does not read a body that states version 0.
  assert.equal(decodeAtVersion(registry, 1, atZero(v1))?.kind, "malformed");
  assert.equal(decodeAtVersion(registry, 2, v1), null);
  const zero = decodeAtVersion(registry, 0, atZero(v1));
  assert.equal(zero?.kind === "request" ? zero.request.version : null, 0);
});

test("FR-086, FR-087: a request at the current version is served and the response states it", () => {
  const h = new Harness({ versions: zeroAndOne() }).start();
  const a = h.device();
  const hash = h.hold(utf8Encode("one"));
  const pushed = a.push([createOp(opId(1), "a.md", hash, 3)]);
  assert.equal(pushed.version, 1);
  assert.equal(pushed.results[0]?.outcome, "committed");
  assert.equal(a.pull().version, 1);
});

test("FR-087: a request at the previous version is served at that version and says so", () => {
  const h = new Harness({ versions: zeroAndOne() }).start();
  const a = h.device();
  const hash = h.hold(utf8Encode("one"));
  const pushed = only(a, atZero(a.pushBody([createOp(opId(2), "a.md", hash, 3)])));
  assert.equal(pushed.kind, "push-result");
  assert.equal(pushed.version, 0);
  assert.equal((pushed as PushResponse).results[0]?.outcome, "committed");
  const page = only(a, atZero(a.pullBody()));
  assert.equal(page.kind, "pull-page");
  assert.equal(page.version, 0);
});

test("FR-088: a request at any other version is rejected naming the supported versions, and nothing is applied", () => {
  const h = new Harness({ versions: zeroAndOne() }).start();
  const a = h.device();
  const hash = h.hold(utf8Encode("one"));
  const before = head(h);
  for (const version of [2, 7, -1]) {
    const body = { ...(a.pushBody([createOp(opId(3), "b.md", hash, 3)]) as object), version };
    const answer = only(a, body) as Rejection;
    assert.equal(answer.kind, "rejection");
    assert.equal(answer.code, "version-unsupported");
    assert.deepEqual(answer.supportedVersions, [0, 1]);
    assert.equal(answer.version, PROTOCOL_VERSION_CURRENT);
  }
  assert.equal(head(h), before, "no entry was added");
});

test("FR-087: until a previous version ships the server serves the current version alone", () => {
  const h = new Harness().start();
  const a = h.device();
  const answer = only(a, atZero(a.pullBody())) as Rejection;
  assert.equal(answer.code, "version-unsupported");
  assert.deepEqual(answer.supportedVersions, [PROTOCOL_VERSION_CURRENT]);
});
