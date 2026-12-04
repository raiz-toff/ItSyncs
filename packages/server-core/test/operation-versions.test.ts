import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type JournalEntryDraft,
  type Operation,
  type OperationId,
  type PushResponse,
  type Response,
  type RevisionId,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { OperationRecord } from "#src/ports/index.js";
import { representableAtEvery, unrepresentableVersions } from "#src/versions.js";
import { type Device, Harness } from "./support/harness.js";
import { createOp, E1, opId, VAULT } from "./support/requests.js";
import { zeroAndOne } from "./support/version-zero.js";

/** A version 0 body: version 0, and operations with no `envelope` field. */
function atZero(body: unknown): Record<string, unknown> {
  const raw = body as Record<string, unknown>;
  const ops = raw.operations as Record<string, unknown>[] | undefined;
  return {
    ...raw,
    version: 0,
    ...(ops === undefined ? {} : { operations: ops.map(({ envelope: _e, ...op }) => op) }),
  };
}

function pushAtZero(device: Device, operations: Operation[]): PushResponse {
  const response = device.send(atZero(device.pushBody(operations))) as Response;
  assert.equal(response.kind, "push-result");
  return response as PushResponse;
}

function head(h: Harness): bigint | undefined {
  return h.store.loadBoot().vaults[0]?.head;
}

function record(h: Harness, operationId: OperationId): OperationRecord | null {
  return h.store.readOpFacts({
    vault: VAULT,
    operationId,
    file: null,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
  }).operation;
}

function moveOp(id: OperationId, file: FileId, base: RevisionId, toPath: string): Operation {
  return {
    operationId: id,
    envelope: null,
    kind: "move",
    file,
    base: { revision: base, epoch: E1 },
    toPath: toPath as VaultPath,
  };
}

const NON_ASCII = "notes/café.md";

test("unrepresentableVersions names each supported version whose codec refuses the entry", () => {
  const draft = (path: string): JournalEntryDraft =>
    ({
      epoch: E1,
      kind: "create",
      file: null,
      revisions: [{ path }],
      members: [],
      operationId: opId(1),
      autoMerged: false,
      holdId: null,
      envelope: null,
    }) as unknown as JournalEntryDraft;
  assert.deepEqual(unrepresentableVersions(zeroAndOne(), draft("a.md")), []);
  assert.deepEqual(unrepresentableVersions(zeroAndOne(), draft(NON_ASCII)), [0]);
  assert.equal(representableAtEvery(zeroAndOne(), draft(NON_ASCII)), false);
});

test("FR-090: an operation whose entry the previous version cannot represent is not-representable and adds no entry", () => {
  const h = new Harness({ versions: zeroAndOne() }).start();
  const a = h.device();
  const hash = h.hold(utf8Encode("café"));
  const before = head(h);
  const result = a.push([createOp(opId(1), NON_ASCII, hash, 5)]).results[0];
  assert.equal(result?.outcome, "not-representable");
  assert.equal(result?.revision, undefined, "no revision is acknowledged");
  assert.equal(head(h), before, "no entry was added");
  assert.equal(record(h, opId(1))?.outcome, "not-representable", "the outcome is recorded");
});

test("FR-090: a move onto a path the previous version cannot represent is refused the same way", () => {
  const h = new Harness({ versions: zeroAndOne() }).start();
  const a = h.device();
  const hash = h.hold(utf8Encode("one"));
  const created = a.push([createOp(opId(1), "notes/a.md", hash, 3)]).results[0];
  const before = head(h);
  const moved = a.push([
    moveOp(opId(2), created?.file as FileId, created?.revision?.revision as RevisionId, NON_ASCII),
  ]).results[0];
  assert.equal(moved?.outcome, "not-representable");
  assert.equal(head(h), before);
});

test("FR-087, FR-090: with the current version alone the same operation commits", () => {
  const h = new Harness().start();
  const a = h.device();
  const hash = h.hold(utf8Encode("café"));
  assert.equal(a.push([createOp(opId(1), NON_ASCII, hash, 5)]).results[0]?.outcome, "committed");
});

test("FR-091: an operation committed at the previous version and retried at the current one gets the original outcome", () => {
  const h = new Harness({ versions: zeroAndOne() }).start();
  const a = h.device();
  const hash = h.hold(utf8Encode("one"));
  const first = pushAtZero(a, [createOp(opId(5), "notes/a.md", hash, 3)]).results[0];
  assert.equal(first?.outcome, "committed");
  const after = head(h);
  const retried = a.push([createOp(opId(5), "notes/a.md", hash, 3)]);
  assert.equal(retried.version, 1);
  assert.deepEqual(retried.results[0], first, "the original outcome, in the current version");
  assert.equal(head(h), after, "no entry is added");
});

test("FR-091: a not-representable outcome is returned again on a retry at either version", () => {
  const h = new Harness({ versions: zeroAndOne() }).start();
  const a = h.device();
  const hash = h.hold(utf8Encode("café"));
  const first = a.push([createOp(opId(6), NON_ASCII, hash, 5)]).results[0];
  const before = head(h);
  const again = pushAtZero(a, [createOp(opId(6), NON_ASCII, hash, 5)]).results[0];
  assert.deepEqual(again, first);
  assert.equal(head(h), before);
});

test("FR-091: the stored result is version-neutral: bare revision IDs and no version", () => {
  const h = new Harness({ versions: zeroAndOne() }).start();
  const a = h.device();
  const hash = h.hold(utf8Encode("one"));
  pushAtZero(a, [createOp(opId(7), "notes/a.md", hash, 3)]);
  const stored = record(h, opId(7));
  assert.ok(stored !== null);
  assert.equal(typeof stored.result.revision, "string", "a revision ID, not a reference");
  assert.ok(!("version" in stored), "the record names no version");
  assert.ok(!("version" in stored.result), "the result names no version");
  assert.ok(!("epoch" in stored.result), "the response qualifies references, not the record");
});
