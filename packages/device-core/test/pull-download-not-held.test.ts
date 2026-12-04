/**
 * P3-C1: a "not held" answer is a failed attempt, never content (FR-049, FR-053, FR-136).
 *
 * The server answers `download-not-held` when it does not hold what a download names. A
 * current-revision answer that names no current revision is also a failed attempt, so an answer
 * with no bytes can never be read as the empty content and written over the local file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DownloadResponse, Response, TransferRequest } from "@obsidockd/protocol";
import {
  currentDownload,
  expectedHash,
  onDownloadResponse,
  revisionDownload,
} from "#src/pull/download.js";
import {
  A_MD,
  binding,
  C1,
  C2,
  C3,
  E1,
  entry,
  F1,
  hashOf,
  notHeld,
  page,
  Rig,
  rev,
  serveContents,
} from "./harness.js";

const EMPTY = hashOf("");

/** What the server sent for a not-held download before P3-C1: the empty hash and no bytes. */
function emptyAnswer(): DownloadResponse {
  return {
    kind: "download",
    version: 1,
    epoch: E1,
    signedEpoch: null,
    requestCounter: null,
    hash: EMPTY,
    offset: 0,
    totalSize: 0,
    bytes: "",
  };
}

/** Answers every download with `answer`, and records which source each one named. */
function serving(answer: () => Response) {
  const served: string[] = [];
  const respond = (request: TransferRequest): Response | null => {
    if (request.kind !== "download") return null;
    served.push("current" in request.source ? "current" : "revision");
    return answer();
  };
  return { served, respond };
}

function pullEntry(answer: () => Response): { rig: Rig; served: string[] } {
  const server = serving(answer);
  const rig = Rig.synced();
  rig.respondTransfer = server.respond;
  rig.boot();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
  });
  return { rig, served: server.served };
}

function assertKeptAndBlocked(rig: Rig, served: readonly string[]): void {
  assert.deepEqual(served, ["revision", "revision", "revision", "current"]);
  assert.equal(rig.read(A_MD), C1, "the local file is kept");
  const b = rig.bindingOf(F1);
  assert.deepEqual(b?.base, rev("R1"), "the base still names content the device holds");
  assert.equal(b?.baseHash, hashOf(C1));
  assert.equal(b?.needsCurrent, true, "the current revision is still needed");
  assert.equal(rig.snapshot().blocked[0]?.reason, "verification-failed");
  assert.equal(rig.snapshot().state.cursor?.seq, 101n, "the cursor passes the entry");
  assert.ok(rig.notices.includes("blocked-item"), "the error is reported");
  assert.equal(rig.store.readStaged(EMPTY), null, "nothing is staged");
}

test("P3-C1, FR-049: the server's not-held answer keeps the file and records a blocked item", () => {
  const { rig, served } = pullEntry(notHeld);
  assertKeptAndBlocked(rig, served);
});

test("P3-C1, FR-053: an empty answer naming no current revision never replaces the file", () => {
  const { rig, served } = pullEntry(emptyAnswer);
  assertKeptAndBlocked(rig, served);
});

test("P3-C1, FR-049: a not-held answer to a fetch of the current revision keeps the file", () => {
  for (const answer of [notHeld, emptyAnswer]) {
    const rig = Rig.synced();
    rig.store.commit({ putBindings: [binding({ fileId: F1, path: A_MD, needsCurrent: true })] });
    rig.respondTransfer = answer;
    rig.ready();
    assert.equal(rig.read(A_MD), C1, answer.name);
    const b = rig.bindingOf(F1);
    assert.deepEqual(b?.base, rev("R1"), answer.name);
    assert.equal(b?.needsCurrent, true, answer.name);
    assert.equal(rig.snapshot().blocked[0]?.reason, "verification-failed", answer.name);
  }
});

test("P3-C1: once the current revision is served intact, the fetch writes it and clears the block", () => {
  const rig = Rig.synced();
  rig.store.commit({ putBindings: [binding({ fileId: F1, path: A_MD, needsCurrent: true })] });
  rig.respondTransfer = notHeld;
  rig.ready();
  assert.equal(rig.snapshot().blocked.length, 1);
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R7"),
    path: A_MD,
    content: C3,
  });
  rig.input({
    kind: "hint",
    hint: { kind: "hint", vault: "vault-1", epoch: E1, head: 1n as never },
  });
  rig.answerPulls();
  assert.equal(rig.read(A_MD), C3);
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("R7"));
  assert.deepEqual(rig.snapshot().blocked, []);
});

test("P3-C1: download-not-held is a failed attempt for every source", () => {
  const sources = [
    revisionDownload(F1, rev("R101"), hashOf(C2)),
    currentDownload(F1),
    { ...currentDownload(F1), source: { hash: hashOf(C2) }, expected: hashOf(C2) },
  ];
  for (const download of sources) {
    assert.deepEqual(onDownloadResponse(download, notHeld()), { kind: "failed" });
  }
});

test("P3-C1: a current-revision answer must name the current revision", () => {
  const download = currentDownload(F1);
  assert.deepEqual(onDownloadResponse(download, emptyAnswer()), { kind: "failed" });
  assert.equal(expectedHash({ ...download, statedHash: EMPTY }), null);
  // A file whose current content really is empty is still read, because the revision is named.
  const named = { ...emptyAnswer(), current: { revision: rev("R7"), path: A_MD, state: "live" } };
  const step = onDownloadResponse(download, named as DownloadResponse);
  assert.equal(step.kind, "complete");
  assert.ok(step.kind === "complete");
  assert.equal(expectedHash(step.download), EMPTY);
});
