/**
 * FR-071, FR-085 (seed 5657): the server committed the device's file L and was then put back to a state
 * before it, with no restore evidence, so nothing in the journal names L. A pulled entry gives L's path
 * to another file FX. The server holds no two live files at one path and no entry moved or deleted L, so
 * the server no longer has L: its binding ends. The bytes at the path are FX's when they are FX's
 * content, else they are the user's own, and are sent again (the server has lost them).
 *
 * Near misses: whatever else may explain L's place leaves it bound.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { isLive } from "#src/core.js";
import {
  B_MD,
  binding,
  C1,
  C2,
  C9,
  entry,
  fileId,
  hashOf,
  page,
  path,
  pos,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const L = fileId("L");
const FX = fileId("FX");
const AWAY = path("notes/away.md");

type Fields = Partial<Parameters<typeof binding>[0]>;

const own = (fields: Fields = {}) =>
  binding({
    fileId: L,
    path: B_MD,
    base: rev("RL"),
    baseHash: hashOf(C2),
    heldContentSeq: seq(90),
    appliedSeq: seq(90),
    lastAck: { revisionId: "RL" as never, seq: seq(90) },
    ...fields,
  });

/** L, the device's own file, held at notes/b.md with content C2; FX's create there, with `content`. */
function pulled(content: string, fields: Fields = {}, seed: (rig: Rig) => void = () => {}): Rig {
  const rig = Rig.synced();
  rig.vault.seedFile(B_MD, text(C2));
  rig.store.commit({ putBindings: [own(fields)] });
  seed(rig);
  rig.boot();
  rig.respondTransfer = serveContents(new Map([["RX", content]]), {
    revision: rev("RX"),
    path: B_MD,
    content,
  });
  const created = entry({
    seq: 101,
    kind: "create",
    file: FX,
    revision: "RX",
    path: B_MD,
    content,
  });
  rig.input({ kind: "response", response: page(rig.counter(), [created]) });
  rig.deliverEvents();
  return rig;
}

const liveL = (rig: Rig): boolean => {
  const bound = rig.bindingOf(L);
  return bound !== undefined && isLive(bound);
};
const creates = (rig: Rig) =>
  rig
    .queue()
    .filter((q) => q.kind === "create")
    .map((q) => [q.target, q.contentHash] as const);

test("seed 5657: the other file takes over the same content, and the lost file's binding ends", () => {
  const rig = pulled(C2);
  assert.equal(liveL(rig), false);
  assert.equal(rig.bindingOf(FX)?.path, B_MD);
  assert.equal(rig.bindingOf(FX)?.needsCurrent, false);
  assert.equal(rig.read(B_MD), C2);
  assert.deepEqual(creates(rig), []);
  rig.answerPulls(pos(101));
  assert.equal(rig.bindingOf(L), undefined);
});

test("seed 5657: with other content the lost file's bytes are the user's and are sent as a new file", () => {
  const rig = pulled(C9);
  assert.equal(liveL(rig), false);
  assert.equal(rig.read(B_MD), C2, "nothing is written over them");
  assert.deepEqual(creates(rig), [[{ kind: "path", path: B_MD }, hashOf(C2)]]);
});

test("seed 5657: the same when the entry moves a file the device holds onto the path", () => {
  const rig = Rig.synced();
  rig.vault.seedFile(B_MD, text(C2));
  rig.store.commit({ putBindings: [own()] });
  rig.boot();
  const onto = entry({ seq: 101, kind: "move", path: B_MD, changes: ["path"] });
  rig.input({ kind: "response", response: page(rig.counter(), [onto]) });
  rig.deliverEvents();
  assert.equal(liveL(rig), false);
  assert.equal(rig.read(B_MD), C2);
  assert.deepEqual(creates(rig), [[{ kind: "path", path: B_MD }, hashOf(C2)]]);
});

test("near miss: a file held only from the server is left bound", () => {
  assert.equal(liveL(pulled(C9, { lastAck: null })), true);
});

test("near miss: a file whose last acknowledged change is later than the entry is left bound", () => {
  const rig = pulled(C9, { lastAck: { revisionId: "RL" as never, seq: seq(105) } });
  assert.equal(liveL(rig), true);
});

test("near miss: an acknowledged move whose entry is still to come leaves the file bound", () => {
  assert.equal(liveL(pulled(C9, { lastAck: { revisionId: "RM" as never, seq: seq(95) } })), true);
});

test("near miss: a file the server moved where this device cannot hold it keeps its place", () => {
  const rig = pulled(C9, {}, (r) =>
    r.store.commit({ putExclusions: [{ fileId: L, path: AWAY, kind: "quarantine" }] }),
  );
  assert.equal(liveL(rig), true);
});

test("near miss: a file with its own blocked item is left bound", () => {
  const rig = pulled(C9, {}, (r) =>
    r.store.commit({
      putBlocked: [
        {
          path: B_MD,
          reason: "path-collision",
          fileId: L,
          operationId: null,
          contentHash: null,
          targetPath: null,
        },
      ],
    }),
  );
  assert.equal(liveL(rig), true);
});

test("near miss: a missing file is left bound, and stays missing", () => {
  const rig = pulled(C9, {}, (r) => {
    r.vault.userDelete(B_MD);
    r.vault.takeEvents();
    r.store.commit({ putMissing: [{ fileId: L, path: B_MD, holdId: null }] });
  });
  assert.equal(liveL(rig), true);
  assert.equal(rig.snapshot().missing.length, 1);
});

test("near miss: an entry that itself says where the file went is applied to it", () => {
  const rig = Rig.synced();
  rig.vault.seedFile(B_MD, text(C2));
  rig.store.commit({ putBindings: [own()] });
  rig.boot();
  rig.respondTransfer = serveContents(new Map([["RX", C1]]), {
    revision: rev("RX"),
    path: B_MD,
    content: C1,
  });
  const both = entry({ seq: 101, kind: "create", file: FX, revision: "RX", path: B_MD });
  const other = entry({ seq: 101, file: L, revision: "RL2", path: AWAY, content: C2 });
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      { ...both, revisions: [...both.revisions, ...other.revisions] },
    ]),
  });
  rig.deliverEvents();
  assert.equal(liveL(rig), true);
  assert.equal(rig.bindingOf(L)?.path, AWAY);
  assert.equal(rig.read(AWAY), C2);
  assert.deepEqual(creates(rig), []);
});
