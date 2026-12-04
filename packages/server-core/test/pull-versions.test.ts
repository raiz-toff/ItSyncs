import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type JournalEntry,
  type Operation,
  type OperationId,
  type PresentedEntry,
  type PullPage,
  type PushResponse,
  presentEntryV1,
  type Response,
  type RevisionId,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { presentEntry } from "#src/pull.js";
import { type Device, Harness } from "./support/harness.js";
import { createOp, E1, editOp, L2, opId } from "./support/requests.js";
import { presentZero, zeroAndOne } from "./support/version-zero.js";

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

function pullAtZero(device: Device): PullPage {
  const page = device.send(atZero(device.pullBody())) as PullPage;
  assert.equal(page.kind, "pull-page");
  if (page.continuation === null) device.cursor = page.end;
  return page;
}

function pushAtZero(device: Device, operations: Operation[]): PushResponse {
  const response = device.send(atZero(device.pushBody(operations))) as Response;
  assert.equal(response.kind, "push-result");
  return response as PushResponse;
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

/** A third device, paired with a lineage of its own. */
function deviceC(h: Harness): Device {
  h.pair("device-c", L2);
  return h.device("device-c", L2);
}

interface Zero {
  readonly seq: string;
  readonly kind: string;
  readonly epoch: string;
  readonly revisions: { revisionId: string; deleted: boolean; path: string }[];
}

/** A journal with a create, an edit, a move and a delete, written by a version 1 device. */
function history(h: Harness, a: Device): void {
  const one = h.hold(utf8Encode("one"));
  const two = h.hold(utf8Encode("two"));
  const created = a.push([createOp(opId(1), "notes/a.md", one, 3)]).results[0];
  const file = created?.file as FileId;
  const r1 = created?.revision?.revision as RevisionId;
  const edited = a.push([editOp(opId(2), file, r1, two, 3)]).results[0];
  const r2 = edited?.revision?.revision as RevisionId;
  const moved = a.push([moveOp(opId(3), file, r2, "notes/b.md")]).results[0];
  const r3 = moved?.revision?.revision as RevisionId;
  a.push([
    {
      operationId: opId(4),
      envelope: null,
      kind: "delete",
      file,
      base: { revision: r3, epoch: E1 },
      movedOutOfSyncedSet: false,
    },
  ]);
}

test("FR-089: entries come in the same order with the same positions at either version", () => {
  const h = new Harness({ versions: zeroAndOne() }).start();
  const a = h.device();
  history(h, a);
  const current = h.device("device-b").pull();
  const previous = pullAtZero(deviceC(h));
  assert.equal(current.version, 1);
  assert.equal(previous.version, 0);
  const zero = previous.entries as unknown as Zero[];
  assert.deepEqual(
    zero.map((e) => [BigInt(e.seq), e.kind]),
    current.entries.map((e) => [e.seq, e.kind]),
    "the same entries in the same order",
  );
  assert.deepEqual(
    [previous.start.seq, previous.end.seq, previous.head.seq, previous.remainingBeforePage],
    [current.start.seq, current.end.seq, current.head.seq, current.remainingBeforePage],
  );
  assert.equal(previous.more, current.more);
});

test("FR-089: each entry is presented in the form of the version that requested it", () => {
  const h = new Harness({ versions: zeroAndOne() }).start();
  const a = h.device();
  history(h, a);
  const current = h.device("device-b").pull().entries;
  const previous = pullAtZero(deviceC(h)).entries as unknown as Zero[];
  for (const [index, v1] of current.entries()) {
    const v0 = previous[index] as Zero;
    assert.equal(v1.envelope, null, "version 1 reserves the envelope field");
    assert.ok(!("envelope" in v0), "version 0 has no envelope field");
    assert.equal(v0.epoch, E1, "version 0 states the epoch once per entry");
    for (const [r, revision] of v1.revisions.entries()) {
      const old = v0.revisions[r];
      assert.equal(old?.revisionId, revision.revision.revision);
      assert.equal(old?.deleted, revision.state === "deleted");
      assert.equal(old?.path, revision.path);
    }
  }
  assert.equal(previous.at(-1)?.revisions[0]?.deleted, true, "the delete reads as deleted");
});

test("presentEntry uses the codec of the requesting version and the response's epoch", () => {
  const ctx = { config: { versions: zeroAndOne() } } as Parameters<typeof presentEntry>[0];
  const entry: JournalEntry = {
    epoch: "00000000-0000-4000-8000-000000000000" as JournalEntry["epoch"],
    seq: 7n as JournalEntry["seq"],
    kind: "create",
    file: null,
    revisions: [],
    members: [],
    operationId: opId(9),
    autoMerged: false,
    holdId: null,
    envelope: null,
  };
  const at1 = presentEntry(ctx, 1, E1, entry);
  const at0 = presentEntry(ctx, 0, E1, entry);
  assert.deepEqual(at1, presentEntryV1({ ...entry, epoch: E1 }) satisfies PresentedEntry);
  assert.deepEqual(at0, presentZero({ ...entry, epoch: E1 }));
});

test("FR-089: outcomes and acknowledgements are the same at either version", () => {
  const h = new Harness({ versions: zeroAndOne() }).start();
  const a = h.device();
  const b = h.device("device-b");
  const one = h.hold(utf8Encode("one"));
  const two = h.hold(utf8Encode("two"));
  const three = h.hold(utf8Encode("three"));
  // B creates at version 0 and is acknowledged with a revision as a version 1 device would be.
  const created = pushAtZero(b, [createOp(opId(11), "x.md", one, 3)]).results[0];
  assert.equal(created?.outcome, "committed");
  assert.ok(created?.revision !== undefined);
  const file = created?.file as FileId;
  const r1 = created?.revision?.revision as RevisionId;
  // A edits at version 1 with base R1 and commits R2.
  assert.equal(a.push([editOp(opId(12), file, r1, two, 3)]).results[0]?.outcome, "committed");
  // B's edit with base R1 at version 0 is stale, as it is at version 1.
  const atZeroResult = pushAtZero(b, [editOp(opId(13), file, r1, three, 5)]).results[0];
  const atOneResult = deviceC(h).push([editOp(opId(14), file, r1, three, 5)]).results[0];
  assert.equal(atZeroResult?.outcome, "stale");
  assert.equal(atOneResult?.outcome, "stale");
  const { operationId: _zero, ...zeroRest } = atZeroResult ?? {};
  const { operationId: _one, ...oneRest } = atOneResult ?? {};
  assert.deepEqual(zeroRest, oneRest, "the same result apart from the operation ID");
});
