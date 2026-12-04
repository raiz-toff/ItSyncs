/**
 * FR-071, FR-085 (as seed 5657, `pull-own-file-lost-by-server.test.ts`, for a folder move): the server
 * committed the device's file L and was then put back to a state before it, with no restore evidence.
 * A pulled folder move gives L's path to a member. Kept bound, L held that path for ever: the member
 * waited behind a file the server does not have. L's binding ends, and its bytes are the user's own.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, PresentedEntry, VaultPath } from "@obsidockd/protocol";
import { isLive } from "#src/core.js";
import { binding, C1, C2, fileId, hashOf, page, path, Rig, rev, seq, text } from "./harness.js";

const F1 = fileId("F1");
const L = fileId("L");
const FROM = path("notes/a.md");
const TO = path("archive/a.md");

type Member = readonly [FileId, VaultPath, VaultPath, string];

function folderEntry(members: readonly Member[]): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(101),
    file: null,
    revisions: members.map(([file, , to, content]) => ({
      file,
      revision: rev(`M${file}`),
      hash: hashOf(content),
      size: text(content).length,
      path: to,
      state: "live" as const,
      changes: ["path" as const],
      role: "current" as const,
    })),
    members: members.map(([file, from, to]) => ({
      file,
      revision: rev(`M${file}`),
      fromPath: from,
      toPath: to,
    })),
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

type Fields = Partial<Parameters<typeof binding>[0]>;

/** F1 is moved to `TO` with its folder, where the device holds its own file L. */
function pulled(fields: Fields = {}, more: readonly Member[] = []): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: FROM }),
    binding({
      fileId: L,
      path: TO,
      base: rev("RL"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(90),
      appliedSeq: seq(90),
      lastAck: { revisionId: "RL" as never, seq: seq(90) },
      ...fields,
    }),
  ]);
  rig.vault.seedFile(FROM, text(C1));
  rig.vault.seedFile(TO, text(C2));
  rig.boot();
  const entry = folderEntry([[F1, FROM, TO, C1], ...more]);
  rig.input({ kind: "response", response: page(rig.counter(), [entry]) });
  rig.deliverEvents();
  return rig;
}

const liveL = (rig: Rig): boolean => {
  const bound = rig.bindingOf(L);
  return bound !== undefined && isLive(bound);
};

test("FR-071: the device's own file at a path a folder move gives to a member ends, and its bytes are sent again", () => {
  const rig = pulled();
  assert.equal(liveL(rig), false);
  assert.equal(rig.read(TO), C2, "nothing is written over them");
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target, q.contentHash]),
    [["create", { kind: "path", path: TO }, hashOf(C2)]],
  );
  assert.equal(rig.read(FROM), C1, "the member waits at its path");
});

test("near miss: a file held only from the server stays bound (rule 2a)", () => {
  const rig = pulled({ lastAck: null });
  assert.equal(liveL(rig), true);
  assert.deepEqual(rig.queue(), []);
});

test("near miss: a file whose own acknowledged change is later than the entry stays bound", () => {
  assert.equal(liveL(pulled({ lastAck: { revisionId: "RL" as never, seq: seq(105) } })), true);
});

test("near miss: a file the same folder move takes elsewhere moves there", () => {
  const rig = pulled({}, [[L, TO, path("shelf/l.md"), C2]]);
  assert.equal(rig.bindingOf(L)?.path, path("shelf/l.md"));
  assert.equal(rig.bindingOf(F1)?.path, TO);
  assert.deepEqual(rig.queue(), []);
});
