/**
 * Seed 3004 (crash-heavy, device C), FR-026, FR-045, FR-074, Table C row 3.
 *
 * A new file's create is queued and its bytes are not uploaded yet. The user deletes the file (in
 * the seed: moves it into an excluded folder, which is a delete), so a delete waits behind the
 * create, and then puts a file holding the same bytes back at the path: a new file, queued as a
 * create of its own.
 *
 * Before the fix both creates went in one push. The first committed and the second was answered
 * `already-present` naming the first's file, so the device took the user's file for that server file
 * and then sent the queued delete of it: the user's note was deleted on the server, and came back
 * only as a conflict copy after a later scan.
 *
 * The rule: a create waits while an earlier queued delete of a file that stands at the create's
 * path, or will once its own create commits, is not sent before it, when the create carries content
 * queued on that file. Near misses are sent as before: another path, other content, a delete sent in
 * the same batch before the create, a refused delete.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type QueueItem, type SequencedRequest, toSafeCount } from "@obsidockd/protocol";
import { fileKey, sendableItems } from "#src/queue/base-resolution.js";
import { C2, C3, F1, fileId, hashOf, path, pos, pushResult, Rig, rev, text } from "./harness.js";

type Op = Extract<SequencedRequest, { kind: "push" }>["operations"][number];

const NEW = path("daily/c.md");
const OTHER = path("daily/d.md");
const FC = fileId("FC");

function pushedOps(rig: Rig, from: number): Op[] {
  return rig.sent.slice(from).flatMap((r) => (r.kind === "push" ? r.operations : []));
}

function answer(rig: Rig, result: Parameters<typeof pushResult>[1][number], seq: number): void {
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [result], pos(seq)),
  });
  rig.answerPulls(pos(seq));
}

test("seed 3004: the new file at the path waits behind the delete of the file before it", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(NEW, text(C2));
  rig.deliverEvents();
  const create = rig.queue().find((q) => q.kind === "create");
  assert.ok(create !== undefined);
  rig.vault.userDelete(NEW);
  rig.deliverEvents();
  rig.vault.userSave(NEW, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.status]),
    [
      ["create", "sent"],
      ["delete", "recorded"],
      ["create", "recorded"],
    ],
  );
  const asked = rig.sent.length;
  answer(
    rig,
    {
      operationId: create.operationId,
      outcome: "content-missing",
      missingContent: [hashOf(C2)],
    },
    100,
  );
  assert.deepEqual(
    pushedOps(rig, asked).filter((o) => o.operationId !== create.operationId),
    [],
    "only the first create goes while the delete waits for it",
  );
});

function item(overrides: Partial<QueueItem> & { readonly id: string }): QueueItem {
  const { id, ...rest } = overrides;
  return {
    kind: "create",
    status: "recorded",
    target: { kind: "path", path: NEW },
    base: null,
    contentHash: null,
    contentSize: null,
    deviceVersionHash: null,
    derivedFromHash: null,
    derivedFromPath: null,
    position: toSafeCount(0),
    ...rest,
    operationId: id,
  } as QueueItem;
}

const first = item({ id: "OC", status: "sent", contentHash: hashOf(C2) });
const queuedDelete = item({
  id: "OX",
  kind: "delete",
  target: { kind: "queued", operationId: first.operationId },
});
const again = item({ id: "OD", contentHash: hashOf(C2) });

function order(queue: readonly QueueItem[], deletedAt?: ReadonlyMap<string, typeof NEW>): string[] {
  const options = { deferredDue: false, ...(deletedAt === undefined ? {} : { deletedAt }) };
  return sendableItems(queue, options as Parameters<typeof sendableItems>[1]).map(
    (i) => i.operationId as string,
  );
}

test("send order: a create waits behind an unsent delete of the queued file at its path", () => {
  assert.deepEqual(order([first, queuedDelete, again]), ["OC"]);
});

test("send order: a create waits behind an unsent delete of a bound file at its path", () => {
  const target = { kind: "file", file: F1 } as const;
  const edit = item({
    id: "OE",
    kind: "edit",
    status: "deferred",
    target,
    base: rev("R1"),
    contentHash: hashOf(C2),
  });
  const del = item({ id: "OX", kind: "delete", target });
  const at = new Map([[fileKey(F1), NEW]]);
  assert.deepEqual(order([edit, del, again], at), []);
  assert.deepEqual(order([edit, del, { ...again, contentHash: hashOf(C3) }], at), ["OD"]);
  assert.deepEqual(order([edit, del, again], new Map([[fileKey(F1), OTHER]])), ["OD"]);
});

test("near miss: a create at another path is sent", () => {
  const other = item({ id: "OD", target: { kind: "path", path: OTHER }, contentHash: hashOf(C2) });
  assert.deepEqual(order([first, queuedDelete, other]), ["OC", "OD"]);
});

test("near miss: a create with other content at the path is sent", () => {
  assert.deepEqual(order([first, queuedDelete, { ...again, contentHash: hashOf(C3) }]), [
    "OC",
    "OD",
  ]);
});

test("near miss: a create behind a delete sent before it in the same batch is sent", () => {
  const sent = item({
    id: "OX",
    kind: "delete",
    target: { kind: "file", file: FC },
    base: rev("RC"),
    derivedFromHash: hashOf(C2),
  });
  assert.deepEqual(order([sent, again], new Map([[fileKey(FC), NEW]])), ["OX", "OD"]);
});

test("near miss: a refused (blocked) delete holds nothing back", () => {
  assert.deepEqual(order([first, { ...queuedDelete, status: "blocked" }, again]), ["OC", "OD"]);
});
