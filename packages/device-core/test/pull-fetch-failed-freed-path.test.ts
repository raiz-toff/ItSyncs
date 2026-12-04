/**
 * Rule 2a, seed 290 (owner decisions B and Q): a file skipped because a file the device holds
 * stands at its own server path waits, with an item naming that path, for the next pull. When the
 * file standing there moves away through an applied intent, the path is free and the waiting file
 * is fetched again; it is not left bound with no local file. A path a kept file still occupies
 * keeps the waiting file waiting.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { neverHeld } from "#src/core.js";
import {
  binding,
  C1,
  C2,
  fileId,
  hashOf,
  path,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const X1 = fileId("A0");
const F2 = fileId("F2");
const F3 = fileId("F3");
const A1 = path("a/1.md");
const A2 = path("a/2.md");
const A3 = path("a/3.md");
const A4 = path("a/4.md");

const C3 = "third content";

/**
 * X1 (never held, an older entry) is tried first for A1, where the server holds it and where F2
 * (held, content C1, a newer entry) stands. F2 needs its
 * current revision, which the server holds at A2 with new content; F3 is held at A3 in step.
 */
function waiting(): Rig {
  const rig = new Rig();
  rig.seed([
    binding({
      fileId: X1,
      path: A1,
      base: rev("RX1"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(0),
      appliedSeq: seq(90),
      needsCurrent: true,
    }),
    binding({
      fileId: F2,
      path: A1,
      base: rev("RF2"),
      baseHash: hashOf(C1),
      lastAck: { revisionId: "RF2" as never, seq: seq(90) },
      needsCurrent: true,
    }),
    binding({ fileId: F3, path: A3, baseHash: hashOf(C1) }),
  ]);
  rig.vault.seedFile(A1, text(C1));
  rig.vault.seedFile(A3, text(C1));
  const forX1 = serveContents(new Map(), { revision: rev("RX2"), path: A1, content: C2 });
  const forF2 = serveContents(new Map(), { revision: rev("RF3"), path: A2, content: C3 });
  rig.respondTransfer = (request) => {
    const source = request.kind === "download" ? request.source : null;
    const file = source !== null && "file" in source ? source.file : null;
    return (file === F2 ? forF2 : forX1)(request);
  };
  rig.boot();
  rig.answerPulls();
  return rig;
}

const downloadsOf = (rig: Rig, file: typeof X1): number =>
  rig.transfers.filter((t) => t.kind === "download" && "file" in t.source && t.source.file === file)
    .length;

test("rule 2a, seed 290: a file waiting for its server path is fetched once the file standing there moves off it in its own fetch", () => {
  const rig = waiting();
  assert.equal(rig.read(A2), C3, "F2 was fetched and moved to its server path");
  assert.equal(rig.read(A1), C2, "X1 is written at its own path once the path is free");
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && !x.needsCurrent && !neverHeld(x), "X1 holds its file");
  assert.deepEqual(
    rig.snapshot().blocked.filter((b) => b.fileId === X1),
    [],
  );
});

test("rule 2a, seed 290 near miss: a path a kept file still occupies keeps the waiting file waiting", () => {
  // F2 stays at X1's path in step with the server, and F3 moves elsewhere in its own fetch.
  const kept = new Rig();
  kept.seed([
    binding({
      fileId: X1,
      path: A1,
      base: rev("RX1"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(0),
      appliedSeq: seq(90),
      needsCurrent: true,
    }),
    binding({ fileId: F2, path: A1, baseHash: hashOf(C1) }),
    binding({
      fileId: F3,
      path: A3,
      base: rev("RF3"),
      baseHash: hashOf(C1),
      lastAck: { revisionId: "RF3" as never, seq: seq(90) },
      needsCurrent: true,
    }),
  ]);
  kept.vault.seedFile(A1, text(C1));
  kept.vault.seedFile(A3, text(C1));
  const forX1 = serveContents(new Map(), { revision: rev("RX2"), path: A1, content: C2 });
  const forF3 = serveContents(new Map(), { revision: rev("RF4"), path: A4, content: C3 });
  kept.respondTransfer = (request) => {
    const source = request.kind === "download" ? request.source : null;
    const file = source !== null && "file" in source ? source.file : null;
    return (file === F3 ? forF3 : forX1)(request);
  };
  kept.boot();
  kept.answerPulls();
  assert.equal(kept.read(A4), C3, "F3 was fetched and moved off its own path");
  assert.equal(kept.read(A1), C1, "F2's file at X1's path is untouched");
  assert.ok(neverHeld(kept.bindingOf(X1) as never), "X1 still waits");
  assert.equal(downloadsOf(kept, X1), 1, "and is not downloaded again");
  assert.deepEqual(
    kept
      .snapshot()
      .blocked.filter((b) => b.fileId === X1)
      .map((b) => [b.reason, b.targetPath]),
    [["local-obstacle", A1]],
  );
});
