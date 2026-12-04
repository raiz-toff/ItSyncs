/** Sending (T093: FR-014, FR-043, FR-058, FR-104). */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  base64UrlEncode,
  decodeAnyRequest,
  encodeRequest,
  type SequencedRequest,
} from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  binding,
  C2,
  E1,
  F1,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  syncState,
  text,
} from "./harness.js";

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;

function editRig(): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.equal(rig.lastSent().kind, "push");
  return rig;
}

test("FR-058: the counter and the outstanding request are committed in one step before the send", () => {
  const rig = editRig();
  const sendIndex = rig.emitted.findLastIndex(isKind("send"));
  const commit = rig.emitted[sendIndex - 1];
  assert.ok(commit?.kind === "device-commit");
  const request = rig.lastSent();
  assert.equal(commit.transaction.state?.counter, request.nonce.counter);
  assert.deepEqual(commit.transaction.state?.outstanding, {
    counter: request.nonce.counter,
    kind: "push",
    operationIds: rig.lastOps().map((op) => op.operationId),
  });
  assert.equal(
    commit.transaction.putQueue?.[0]?.status,
    "sent",
    "the items freeze as sent in that step",
  );
  assert.ok(request.nonce.counter > 6n, "each request uses a higher counter than the last");
});

test("FR-014: one sequenced request is outstanding at a time", () => {
  const rig = editRig();
  const sent = rig.sent.length;
  rig.input({
    kind: "hint",
    hint: { kind: "hint", vault: "vault-1", epoch: E1, head: 200n as never },
  });
  rig.vault.userSave(path("notes/n.md"), text("new"));
  rig.deliverEvents();
  assert.equal(rig.sent.length, sent, "nothing is sent while the push is outstanding");
  assert.equal(rig.queue().length, 2, "local recording continues meanwhile");
});

test("FR-104: every sequenced request reports the device's counts and versions", () => {
  const rig = Rig.synced();
  rig.store.commit({
    putBlocked: [
      {
        path: path("x.md"),
        reason: "path-rejected",
        fileId: null,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
    putMissing: [{ fileId: "F9" as never, path: path("gone.md"), holdId: null }],
  });
  rig.ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  for (const request of rig.sent) {
    assert.equal(request.report.protocolVersion, 1);
    assert.equal(request.report.softwareVersion, "0.0.0");
    assert.equal(request.report.blockedCount, 1);
    assert.equal(request.report.missingCount, 1);
    assert.equal(request.report.heldCount, 0);
  }
  assert.equal(rig.lastSent().report.queueLength, 1);
});

test("the requests the device sends survive the wire codec unchanged", () => {
  const id = (byte: number, length: number): string =>
    base64UrlEncode(new Uint8Array(length).fill(byte));
  const tag = id(9, 32) as never;
  const position = (n: bigint) => ({
    seq: n as never,
    check: id(Number(n % 200n), 32) as never,
    epoch: E1,
    tag,
  });
  const file = id(1, 16) as never;
  const rig = new Rig();
  rig.seed(
    [binding({ fileId: file, path: A_MD, base: { revision: id(2, 16) as never, epoch: E1 } })],
    syncState({
      epoch: { epoch: E1, tag },
      lineage: { lineage: id(3, 16) as never, epoch: E1, tag },
      cursor: position(100n),
      seen: position(100n),
    }),
  );
  rig.vault.seedFile(A_MD, text("content one"));
  rig.boot();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [], { start: position(100n), end: position(100n) }),
  });
  rig.vault.userSave(A_MD, text(C2));
  rig.vault.userSave(path("notes/n.md"), text("new"));
  rig.deliverEvents();
  assert.deepEqual(
    rig.sent.map((r) => r.kind),
    ["pull", "push"],
  );
  for (const request of rig.sent) {
    const decoded = decodeAnyRequest(JSON.parse(JSON.stringify(encodeRequest(request))));
    assert.equal(decoded.ok, true, decoded.ok ? "" : decoded.reason);
    assert.deepEqual((decoded as { value: SequencedRequest }).value, request);
  }
});

test("SP-008: after no response, the next request retries the push with the same IDs and a higher counter", () => {
  const rig = editRig();
  const first = rig.lastSent();
  rig.input({ kind: "connection-lost" });
  rig.input({ kind: "app-state", state: "network-regained" });
  const retry = rig.lastSent();
  assert.equal(retry.kind, "push");
  assert.deepEqual(
    rig.lastOps().map((op) => op.operationId),
    (first as Extract<SequencedRequest, { kind: "push" }>).operations.map((op) => op.operationId),
  );
  assert.ok(retry.nonce.counter > first.nonce.counter);
  // No pull is sent before the retry has a response.
  assert.equal(rig.sent.filter((r) => r.kind === "pull").length, 1);
});

test("SP-026: after a restart the first request retries the outstanding push, before any pull", () => {
  const rig = editRig();
  const first = rig.lastSent();
  const ids = rig.lastOps().map((op) => op.operationId);
  rig.crash();
  const before = rig.sent.length;
  rig.boot();
  const after = rig.sent.slice(before);
  assert.equal(after.length, 1, "the retry is outstanding, so nothing else is sent");
  const retry = after[0];
  assert.equal(retry?.kind, "push");
  assert.deepEqual(
    rig.lastOps().map((op) => op.operationId),
    ids,
  );
  assert.ok((retry?.nonce.counter ?? 0n) > first.nonce.counter);
  // The original result arrives for the retry, and the edit clears once.
  const [op] = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: op?.operationId as never,
        outcome: "committed",
        revision: rev("R2"),
        contentHash: hashOf(C2),
        position: pos(101),
        file: F1,
        currentPath: A_MD,
      },
    ]),
  });
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.lastSent().kind, "pull", "the pull comes after the retry's response");
});

test("SP-025: an operation recorded and never sent is sent after a restart with the same ID and content", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [item] = rig.queue();
  assert.equal(item?.status, "recorded");
  rig.crash();
  rig.boot();
  const push = rig.sent.find((r) => r.kind === "push");
  assert.ok(push !== undefined, "the queued operation is retried at start, before the pull");
  const ops = (push as Extract<SequencedRequest, { kind: "push" }>).operations;
  assert.equal(ops[0]?.operationId, item?.operationId);
  assert.ok(ops[0]?.kind === "edit" && ops[0].content.hash === hashOf(C2));
  assert.equal(rig.sent.at(-1), push);
});

test("SP-027: a result received but not recorded before a crash leaves the edit queued for retry", () => {
  const rig = editRig();
  const [op] = rig.lastOps();
  rig.step({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: op?.operationId as never,
        outcome: "committed",
        revision: rev("R2"),
        contentHash: hashOf(C2),
        position: pos(101),
        file: F1,
        currentPath: A_MD,
      },
    ]),
  });
  rig.run(isKind("device-commit"));
  rig.crash();
  assert.equal(rig.queue().length, 1);
  rig.boot();
  assert.deepEqual(
    rig.lastOps().map((o) => o.operationId),
    [op?.operationId],
  );
});

test("FR-057: a pull follows a finished push", () => {
  const rig = editRig();
  const [op] = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: op?.operationId as never,
        outcome: "committed",
        revision: rev("R2"),
        contentHash: hashOf(C2),
        position: pos(101),
        file: F1,
        currentPath: A_MD,
      },
    ]),
  });
  assert.equal(rig.lastSent().kind, "pull");
  rig.input({ kind: "response", response: page(rig.counter(), [], { end: pos(101) }) });
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
});
