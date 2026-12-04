/**
 * FR-119, FR-054, FR-050, decisions X and AH (seed 2905): a queued create the user moved onto a path
 * and that the device then found absent there (`foundAbsent`) still has a recorded move naming the
 * path. The device writes a server file there because the path is empty. The bytes are that file's
 * for every reader of the path: a pulled folder move or move of it moves them, a pulled edit applies,
 * a save is its edit, a rename moves it and a folder rename takes it along, also after a restart.
 *
 * Near misses: a create not found absent holds the path its move names, and a server file itself
 * recorded missing there holds nothing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry, QueueItem, VaultPath } from "@obsidockd/protocol";
import {
  B_MD,
  binding,
  C2,
  C3,
  C9,
  entry,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const G = fileId("G");
const N_MD = path("inbox/n.md");
const OUT = path("archive/b.md");

/** A create whose recorded move names B_MD; `gone` while the device was down, unless told not to. */
function movedCreate(gone = true): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(N_MD, B_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "move"],
  );
  if (gone) rig.vault.evict(B_MD);
  rig.crash();
  rig.boot();
  later(rig);
  assert.equal(rig.queue()[0]?.foundAbsent === true, gone);
  return rig;
}

/** Everything the device sends is answered `retry-later`; pulls get an empty page. */
function later(rig: Rig): void {
  for (let guard = 0; guard < 20 && rig.state.awaiting !== null; guard++) {
    if (rig.state.awaiting.kind === "push") {
      const results = rig
        .lastOps()
        .map((op) => ({ operationId: op.operationId, outcome: "retry-later" as const }));
      const seen = rig.snapshot().state.seen ?? pos(100);
      rig.input({ kind: "response", response: pushResult(rig.counter(), results, seen) });
    } else rig.answerPulls();
  }
}

function pull(rig: Rig, one: PresentedEntry): void {
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  const start = rig.snapshot().state.cursor ?? pos(100);
  rig.input({ kind: "response", response: page(rig.counter(), [one], { start }) });
  later(rig);
}

const contents = serveContents(
  new Map([
    ["G1", C3],
    ["G2", C9],
  ]),
);

/** The server file G is written at B_MD, the path the absent create's move names. */
function written(): Rig {
  const rig = movedCreate();
  rig.respondTransfer = contents;
  pull(rig, entry({ kind: "create", seq: 101, file: G, revision: "G1", content: C3, path: B_MD }));
  assert.equal(rig.read(B_MD), C3);
  assert.equal(rig.bindingOf(G)?.path, B_MD);
  return rig;
}

function folderMove(at: number): PresentedEntry {
  return {
    ...entry({
      kind: "folder-move",
      seq: at,
      file: G,
      revision: "GM",
      content: C3,
      path: OUT,
      changes: ["path"],
    }),
    members: [{ file: G, revision: rev("GM"), fromPath: B_MD, toPath: OUT }],
  };
}

function movedTo(rig: Rig, at: VaultPath): void {
  assert.equal(rig.read(at), C3);
  assert.equal(rig.read(B_MD), null, "no stale copy stays");
  assert.equal(rig.bindingOf(G)?.path, at);
  assert.deepEqual(rig.snapshot().missing, []);
}

const recorded = (rig: Rig, content: string): unknown[] =>
  rig
    .queue()
    .filter((q) => q.contentHash === hashOf(content))
    .map((q) => [q.kind, q.target]);

const movesOf = (rig: Rig, kind: QueueItem["kind"]): unknown[] =>
  rig
    .queue()
    .filter((q) => q.kind === kind)
    .flatMap((q) => (q.target.kind === "members" ? q.target.members : []))
    .filter((m) => m.target.kind === "file")
    .map((m) => [m.target, m.toPath]);

test("seed 2905: a pulled folder move moves the server file written where an absent create's move points", () => {
  const rig = written();
  pull(rig, folderMove(102));
  movedTo(rig, OUT);
});

test("a pulled move of that file moves it", () => {
  const rig = written();
  pull(
    rig,
    entry({
      kind: "move",
      seq: 102,
      file: G,
      revision: "GM",
      content: C3,
      path: OUT,
      changes: ["path"],
    }),
  );
  movedTo(rig, OUT);
});

test("a pulled edit of that file is written", () => {
  const rig = written();
  pull(rig, entry({ seq: 102, file: G, revision: "G2", content: C9, path: B_MD }));
  assert.equal(rig.read(B_MD), C9);
  assert.equal(rig.bindingOf(G)?.needsCurrent, false);
});

test("a pulled folder move meets an unrecorded save of that file: it is recorded and moves with the file", () => {
  const rig = written();
  // The save's vault event never arrives: the member's hash finds it.
  rig.vault.seedFile(B_MD, text(C9));
  pull(rig, folderMove(102));
  assert.deepEqual(recorded(rig, C9), [["edit", { kind: "file", file: G }]]);
  assert.equal(rig.read(OUT), C9);
  assert.equal(rig.read(B_MD), null);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("a save, a rename and a delete there are that file's", () => {
  const rig = written();
  rig.vault.userSave(B_MD, text(C9));
  rig.deliverEvents();
  assert.deepEqual(recorded(rig, C9), [["edit", { kind: "file", file: G }]]);
  rig.vault.userRename(B_MD, OUT);
  rig.deliverEvents();
  assert.deepEqual(movesOf(rig, "move"), [[{ kind: "file", file: G }, OUT]]);
  rig.vault.userDelete(OUT);
  rig.deliverEvents();
  assert.deepEqual(
    rig
      .queue()
      .filter((q) => q.kind === "delete")
      .map((q) => q.target),
    [{ kind: "file", file: G }],
  );
});

test("a folder rename takes that file along and not the absent create", () => {
  const rig = written();
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
  const members = movesOf(rig, "folder-move");
  assert.ok(
    members.some((m) => JSON.stringify(m) === JSON.stringify([{ kind: "file", file: G }, OUT])),
  );
  assert.equal(
    rig
      .queue()
      .filter((q) => q.kind === "folder-move")
      .flatMap((q) => (q.target.kind === "members" ? q.target.members : []))
      .some((m) => m.target.kind === "queued"),
    false,
  );
});

test("the same pulled folder move after a restart", () => {
  const rig = written();
  rig.crash();
  rig.boot();
  later(rig);
  rig.respondTransfer = contents;
  pull(rig, folderMove(102));
  movedTo(rig, OUT);
});

test("the create's later acknowledgement still binds a missing file and leaves the moved file alone", () => {
  const rig = written();
  pull(rig, folderMove(102));
  rig.input({ kind: "timer", purpose: "retry" });
  const create = rig.queue()[0] as QueueItem;
  assert.ok(create.status === "sent");
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      rig.lastOps().map((op) =>
        op.operationId === create.operationId
          ? {
              operationId: op.operationId,
              outcome: "committed" as const,
              revision: rev("RN"),
              contentHash: hashOf(C2),
              position: pos(103),
              file: fileId("N"),
              currentPath: N_MD,
            }
          : { operationId: op.operationId, outcome: "retry-later" as const },
      ),
      pos(103),
    ),
  });
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.holdId]),
    [["N", null]],
  );
  assert.equal(rig.read(OUT), C3);
  assert.equal(rig.bindingOf(G)?.path, OUT);
});

test("near miss: a moved create not found absent holds the path, and a pulled folder move of another file bound there leaves its bytes", () => {
  const rig = movedCreate(false);
  rig.store.commit({
    putBindings: [binding({ fileId: G, path: B_MD, base: rev("G1"), baseHash: hashOf(C3) })],
  });
  rig.crash();
  rig.boot();
  later(rig);
  rig.respondTransfer = contents;
  pull(rig, folderMove(102));
  assert.equal(rig.read(B_MD), C2, "the user's file stays where the user put it");
  assert.equal(rig.read(OUT) === C2, false);
});

test("near miss: a server file recorded missing at the path holds nothing there, and content the user saves is a new file", () => {
  const rig = written();
  rig.store.commit({ putMissing: [{ fileId: G, path: B_MD, holdId: null }] });
  rig.crash();
  rig.vault.evict(B_MD);
  rig.boot();
  later(rig);
  rig.vault.userSave(B_MD, text(C9));
  rig.deliverEvents();
  assert.deepEqual(recorded(rig, C9), [["create", { kind: "path", path: B_MD }]]);
});

test("near miss: with no server file there, content the user saves at the absent create's path is a new file", () => {
  const rig = movedCreate();
  rig.vault.userSave(B_MD, text(C9));
  rig.deliverEvents();
  assert.deepEqual(recorded(rig, C9), [["create", { kind: "path", path: B_MD }]]);
});

// Seed 2339, device A: the user deletes the server file while the device runs, and a scan records
// it missing before the delete event, already waiting, is handled. As in seed 370.
test("FR-045 (seed 2339): a delete event that arrived before the server file over an absent create was found missing deletes that file", () => {
  const rig = written();
  rig.crash();
  rig.boot((effect) => effect.kind === "vault-list");
  rig.vault.userDelete(B_MD);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.run();
  later(rig);
  assert.deepEqual(
    rig.queue().flatMap((q) => (q.kind === "delete" ? [q.target] : [])),
    [{ kind: "file", file: G }],
  );
});

test("FR-045 near miss: a delete event at the path of a server file already missing there deletes nothing", () => {
  const rig = written();
  rig.vault.evict(B_MD);
  rig.crash();
  rig.boot();
  later(rig);
  assert.deepEqual(
    rig.snapshot().missing.map((m) => m.fileId),
    [G],
  );
  rig.vault.userSave(B_MD, text(C9));
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  later(rig);
  assert.deepEqual(
    rig.queue().filter((q) => q.kind === "delete"),
    [],
  );
});
