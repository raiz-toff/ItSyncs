/**
 * A rename that waited while the core was busy moves the file the user's action was about, never a
 * file the device itself put at the rename's source while the event waited (FR-136, FR-018,
 * FR-002, FR-130; seeds 183 and 951).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, QueueItem, VaultPath } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C9,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;

const X = fileId("X1");
const Y = fileId("Y1");
const X_MD = path("x.md");
const Y_MD = path("y.md");
const INBOX = path("inbox.md");
const NOTES = path("notes");
const DAILY = path("daily");
const DAILY_A = path("daily/a.md");
const OTHER = path("other.md");

/** Hands every due vault event to the core as an input, without performing anything. */
function eventsWait(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

/** A server file the device was told about at x.md and has never written (rule 2a). */
const toldAboutX = () =>
  binding({ fileId: X, path: X_MD, needsCurrent: true, heldContentSeq: seq(0) });

/**
 * The start pull's page moves X to `at` with new content. The device, which never held X, fetches
 * it: the run stops with that download in flight, before anything is written.
 */
function fetchingXFor(rig: Rig, at: VaultPath): void {
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  const moved = entry({ seq: 101, file: X, path: at, content: C2, changes: ["content", "path"] });
  const stopped = rig.input(
    { kind: "response", response: page(rig.counter(), [moved]) },
    isKind("transfer"),
  );
  assert.equal(stopped?.kind, "transfer", "X's download is in flight");
}

/** A synced device stopped in the download of Y, a server file that touches no other path. */
function fetchingY(rig: Rig): void {
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  const created = entry({ seq: 101, file: Y, path: Y_MD, content: C2, kind: "create" });
  const stopped = rig.input(
    { kind: "response", response: page(rig.counter(), [created]) },
    isKind("transfer"),
  );
  assert.equal(stopped?.kind, "transfer", "Y's download is in flight");
}

/** Performs everything that waits, then every echo and event the work left. */
function catchUp(rig: Rig): void {
  rig.run();
  rig.deliverEvents();
  rig.deliverEvents();
}

function refs(item: QueueItem): (FileId | "queued")[] {
  const target = item.target;
  if (target.kind === "file") return [target.file];
  if (target.kind === "queued") return ["queued"];
  if (target.kind !== "members") return [];
  return target.members.map((m) => (m.target.kind === "file" ? m.target.file : "queued"));
}

const namesFile = (rig: Rig, file: FileId): QueueItem[] =>
  rig.queue().filter((item) => refs(item).includes(file));

test("FR-136, FR-018 (seed 183): a waiting rename of the user's new file moves that file, not the server file the device then wrote at the path it left", () => {
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: A_MD }), toldAboutX()]);
  rig.vault.seedFile(A_MD, text(C1));
  // The user's own new file at notes/b.md: the startup scan records its create.
  rig.vault.seedFile(B_MD, text(C9));
  fetchingXFor(rig, B_MD);
  const create = rig.queue().find((q) => q.kind === "create");
  assert.ok(
    create !== undefined && create.contentHash === hashOf(C9),
    "the user's create is queued",
  );
  // The user moves their file away while the download runs. The event waits.
  rig.vault.userRename(B_MD, INBOX);
  eventsWait(rig);
  catchUp(rig);
  assert.equal(rig.read(B_MD), C2, "X's write found the path empty and landed");
  assert.equal(rig.read(INBOX), C9, "the user's file is where the user put it");
  assert.equal(rig.bindingOf(X)?.path, B_MD, "X stays bound where the device wrote it");
  assert.deepEqual(namesFile(rig, X), [], "nothing is recorded for the server file");
  const moves = rig.queue().filter((q) => q.kind === "move");
  assert.equal(moves.length, 1, "the user's rename is one move");
  const target = (moves[0] as QueueItem).target;
  assert.ok(target.kind === "members");
  assert.deepEqual(
    target.members.map((m) => [m.target, m.toPath, m.derivedFromPath]),
    [[{ kind: "queued", operationId: create.operationId }, INBOX, B_MD]],
    "the move is of the user's queued create",
  );
});

test("FR-136, FR-018 (seed 951): a server file the device wrote under a folder after the user renamed the folder is no member of the waiting folder move", () => {
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: A_MD }), toldAboutX()]);
  rig.vault.seedFile(A_MD, text(C1));
  // The server moved X to notes/a.md, where the user's F1 is. X is being fetched.
  fetchingXFor(rig, A_MD);
  // The user renames the folder, taking F1 to daily/a.md. The event waits for the download, whose
  // write then finds notes/a.md empty and puts X there.
  rig.vault.userRenameFolder(NOTES, DAILY);
  eventsWait(rig);
  catchUp(rig);
  assert.equal(rig.read(A_MD), C2, "X was written at the path F1 left");
  assert.equal(rig.read(DAILY_A), C1, "F1's file is where the user's folder rename put it");
  assert.equal(rig.bindingOf(F1)?.path, DAILY_A);
  assert.equal(rig.bindingOf(X)?.path, A_MD, "X stays bound where the device wrote it");
  assert.deepEqual(namesFile(rig, X), [], "no move of X is recorded: the user never moved it");
  const moves = rig.queue().filter((q) => q.kind === "move" || q.kind === "folder-move");
  assert.equal(moves.length, 1, "the folder rename is recorded once");
  const target = (moves[0] as QueueItem).target;
  assert.ok(target.kind === "members");
  assert.deepEqual(
    target.members.map((m) => [m.target, m.toPath]),
    [[{ kind: "file", file: F1 }, DAILY_A]],
    "F1 is the only member",
  );
  assert.deepEqual(rig.snapshot().missing, [], "and X is not reported missing");
});

test("FR-136, FR-130: a new file the user saves at the source after renaming, before the device catches up, is its own create and the rename still moves the original", () => {
  const rig = Rig.synced();
  fetchingY(rig);
  rig.vault.userRename(A_MD, INBOX);
  rig.vault.userSave(A_MD, text(C9));
  eventsWait(rig);
  catchUp(rig);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, refs(q), q.contentHash]),
    [
      ["move", [F1], null],
      ["create", [], hashOf(C9)],
    ],
    "F1's move, then the new file's create",
  );
  const create = rig.queue()[1] as QueueItem;
  assert.deepEqual(create.target, { kind: "path", path: A_MD });
  assert.equal(rig.bindingOf(F1)?.path, INBOX);
  assert.equal(rig.read(INBOX), C1);
  assert.equal(rig.read(A_MD), C9);
});

test("FR-130: the late echo of the device's own move, waiting behind a download, is still not a user rename", () => {
  const G = fileId("G");
  const N_A = path("n/a.md");
  const N_B = path("n/b.md");
  const rig = new Rig();
  rig.seed([binding({ fileId: X, path: N_A, baseHash: hashOf(C1) })]);
  rig.vault.seedFile(N_A, text(C1));
  rig.boot();
  rig.vault.holdEchoes();
  rig.respondTransfer = serveContents(new Map([["RG", C2]]));
  // One page moves X from n/a.md to n/b.md and creates G at n/a.md, with every echo held, so X's
  // rename echo can only arrive after G filled its source.
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, kind: "move", file: X, path: N_B, changes: ["path"], revision: "MX" }),
      entry({ seq: 102, kind: "create", file: G, path: N_A, content: C2, revision: "RG" }),
    ]),
  });
  rig.deliverEvents();
  assert.equal(rig.bindingOf(X)?.path, N_B);
  assert.equal(rig.bindingOf(G)?.path, N_A);
  // The user's save of another file keeps the core busy: its read is in flight when the echo
  // arrives, so the echo waits.
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(OTHER, text(C9));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  assert.equal(rig.open?.kind, "vault-read", "the save's read is in flight");
  rig.vault.releaseEchoes();
  eventsWait(rig);
  assert.ok(
    rig.state.events.some((e) => e.kind === "rename" && e.path === N_A && e.toPath === N_B),
    "the echo of the device's own move waits in the list",
  );
  catchUp(rig);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [["create", { kind: "path", path: OTHER }]],
    "the save is recorded and the echo records nothing",
  );
  assert.equal(rig.bindingOf(X)?.path, N_B);
  assert.equal(rig.bindingOf(G)?.path, N_A);
  assert.equal(rig.read(N_A), C2);
  assert.equal(rig.read(N_B), C1);
});

test("FR-136, FR-018: a rename that waited while nothing touched its paths is recorded as the plain move of its file", () => {
  const rig = Rig.synced();
  fetchingY(rig);
  rig.vault.userRename(A_MD, INBOX);
  eventsWait(rig);
  catchUp(rig);
  const queue = rig.queue();
  assert.equal(queue.length, 1);
  const move = queue[0] as QueueItem;
  assert.equal(move.kind, "move");
  assert.deepEqual(move.base, rev("R1"));
  assert.equal(move.derivedFromPath, A_MD);
  assert.equal(move.derivedFromHash, null);
  assert.equal(move.contentHash, null);
  assert.deepEqual(move.target, {
    kind: "members",
    members: [
      { target: { kind: "file", file: F1 }, base: rev("R1"), toPath: INBOX, derivedFromPath: A_MD },
    ],
  });
  assert.equal(rig.bindingOf(F1)?.path, INBOX);
  assert.equal(rig.bindingOf(Y)?.path, Y_MD);
  assert.equal(rig.read(INBOX), C1);
});
