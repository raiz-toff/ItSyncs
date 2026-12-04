/**
 * Small contents inside the push that names them (`PushRequest.contents`): which contents the
 * machine lets the driver attach, and that a device or a server that knows nothing of it sees the
 * traffic it always saw.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CapabilitiesResponse,
  type ContentHash,
  type Operation,
  type OperationResult,
  type PushRequest,
  sha256ContentHash,
} from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import { withAttachedContents } from "#src/push/attach.js";
import { C1, E1, page, path, pos, pushResult, Rig, text } from "./harness.js";

type Send = Extract<DeviceEffect, { kind: "send" }>;

const LIMITS = { maxContentBytes: 40, maxRequestBytes: 100 };

function capabilities(extra: Partial<CapabilitiesResponse> = {}): CapabilitiesResponse {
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

const hashOf = (value: string): ContentHash => sha256ContentHash(text(value));
const pushSends = (rig: Rig): Send[] =>
  rig.emitted.filter((e): e is Send => e.kind === "send" && e.request.kind === "push");
const asked = (rig: Rig): number =>
  rig.emitted.filter((e) => e.kind === "send-capabilities").length;

/** A synced device that may batch, told what the server can take, idle after its start pull. */
function batching(server: Partial<CapabilitiesResponse>): Rig {
  const rig = Rig.synced({ batching: true });
  rig.boot();
  assert.equal(asked(rig), 1, "it asks the server before its first request");
  assert.equal(rig.sent.length, 0, "and sends nothing until the answer is in");
  rig.input({ kind: "capabilities", capabilities: capabilities(server) });
  const pull = rig.lastSent();
  assert.equal(pull.kind, "pull");
  rig.input({ kind: "response", response: page(pull.nonce.counter, []) });
  return rig;
}

function save(rig: Rig, files: readonly (readonly [string, string])[]): void {
  for (const [name, body] of files) rig.vault.userSave(path(name), text(body));
  rig.deliverEvents();
}

test("a device that may not batch asks nothing and attaches nothing", () => {
  const rig = Rig.synced().ready();
  save(rig, [["notes/n1.md", "one"]]);
  assert.equal(asked(rig), 0);
  const [send] = pushSends(rig);
  assert.ok(send !== undefined);
  assert.equal("attach" in send, false);
});

test("with a server that says nothing of it, a batching device pushes as it always did", () => {
  const rig = batching({});
  save(rig, [["notes/n1.md", "one"]]);
  const [send] = pushSends(rig);
  assert.ok(send !== undefined);
  assert.equal("attach" in send, false);
});

test("limits that do not read as two positive numbers are no limits", () => {
  const rig = batching({ inlineContent: { maxContentBytes: 0, maxRequestBytes: 100 } });
  save(rig, [["notes/n1.md", "one"]]);
  assert.equal("attach" in (pushSends(rig)[0] as Send), false);
});

test("the push names its small contents for the driver, each once, inside the server's limits", () => {
  const rig = batching({ inlineContent: LIMITS });
  const large = "L".repeat(41);
  save(rig, [
    ["notes/n1.md", "a".repeat(40)],
    ["notes/n2.md", large],
    ["notes/n3.md", "b".repeat(40)],
    ["notes/n4.md", "a".repeat(40)],
    ["notes/n5.md", "c".repeat(40)],
    ["notes/n6.md", "tiny"],
    // The content F1 is bound with: the server holds it.
    ["notes/n7.md", C1],
  ]);
  const [send] = pushSends(rig);
  assert.ok(send !== undefined);
  const operations = (send.request as PushRequest).operations;
  assert.equal(operations.length, 7, "every operation is in the push, attached or not");
  // 40 + 40 fit in 100; the same content again is not named twice; the third 40 does not fit;
  // the 4 bytes after it still do. The large one and the one the server holds are left out.
  assert.deepEqual(send.attach, [hashOf("a".repeat(40)), hashOf("b".repeat(40)), hashOf("tiny")]);
});

test("an operation answered content-missing has its content uploaded, not attached again", () => {
  const rig = batching({ inlineContent: LIMITS });
  save(rig, [["notes/n1.md", "one"]]);
  const first = pushSends(rig)[0] as Send;
  assert.deepEqual(first.attach, [hashOf("one")]);
  const [operation] = (first.request as PushRequest).operations as [Operation];
  const missing: OperationResult = {
    operationId: operation.operationId,
    outcome: "content-missing",
    missingContent: [hashOf("one")],
  };
  rig.respondTransfer = (request) =>
    request.kind === "upload-status"
      ? { ...statusBase(), kind: "upload-status", state: "complete", receivedChunks: [] }
      : null;
  rig.input({ kind: "response", response: pushResult(rig.counter(), [missing], pos(100)) });
  rig.answerPulls();
  assert.ok(
    rig.transfers.some((request) => request.kind === "upload-status"),
    "the upload began",
  );
  const again = pushSends(rig).at(-1) as Send;
  assert.notEqual(again, first, "the operation is pushed again after its upload");
  assert.equal("attach" in again, false);
});

const statusBase = () => ({ version: 1, epoch: E1, signedEpoch: null, requestCounter: null });

test("the driver's part: staged contents go inside the push, and a missing one is left out", async () => {
  const rig = batching({ inlineContent: LIMITS });
  save(rig, [
    ["notes/n1.md", "one"],
    ["notes/n2.md", "two"],
  ]);
  const send = pushSends(rig)[0] as Send;
  const request = await withAttachedContents(send, (hash) =>
    hash === hashOf("two") ? null : rig.store.readStaged(hash),
  );
  assert.equal(request.kind, "push");
  assert.deepEqual((request as PushRequest).contents, [
    { hash: hashOf("one"), bytes: Buffer.from("one").toString("base64") },
  ]);
  assert.deepEqual((request as PushRequest).operations, (send.request as PushRequest).operations);
  // Nothing staged at all: the request leaves as the machine made it.
  assert.equal(await withAttachedContents(send, () => null), send.request);
  // A request that is not a push is never touched.
  const pull = rig.emitted.find((e): e is Send => e.kind === "send" && e.request.kind === "pull");
  assert.ok(pull !== undefined);
  assert.equal(
    await withAttachedContents({ ...pull, attach: [hashOf("one")] }, () => text("x")),
    pull.request,
  );
});
