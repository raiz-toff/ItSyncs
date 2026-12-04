/**
 * The rename echo of a move the device applied itself, checked after later events (FR-130, FR-136;
 * case R6 of the delete audit, notes/delete-audit.md on branch cloud/delete-audit).
 *
 * The echo reaches the core only when the move's source was filled again before it arrived. The
 * core checks the source later, and by then the user may have renamed or deleted the file that
 * filled it. While the device still holds the moved file at the move's target, an empty source is
 * then no sign of a user's rename: the user's own event, waiting behind the echo, explains it.
 *
 * The first tests fail without that rule: each queued a move of the file at the source onto the
 * path of the file the device moved. The tests named "near miss" pass before and after it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, QueueItem, VaultPath } from "@obsidockd/protocol";
import {
  A_MD,
  binding,
  C1,
  C2,
  C3,
  C9,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const D = fileId("D");
const G = fileId("G");
const K = fileId("K");
const Q_MD = path("notes/q.md");
const X_MD = path("notes/x.md");
const Y_MD = path("notes/y.md");
const Z_MD = path("notes/z.md");
const K_MD = path("notes/k.md");

function moveOf(seq: number, file: FileId, to: VaultPath) {
  return { ...entry({ seq, file, path: to, changes: ["path"] }), kind: "move" as const };
}

function createOfG(seq: number) {
  return { ...entry({ seq, file: G, path: A_MD, content: C2 }), kind: "create" as const };
}

/** The revision of a moved file that holds C2 rather than the default C1. */
function withC2<R extends { hash: unknown; size: number }>(revision: R): R {
  return { ...revision, hash: hashOf(C2), size: text(C2).length };
}

/** The events due reach the core, and nothing the core then asks of the vault is answered yet. */
function arrive(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

function names(item: QueueItem, file: FileId): boolean {
  const target = item.target;
  if (target.kind === "file") return target.file === file;
  if (target.kind === "members") {
    return target.members.some((m) => m.target.kind === "file" && m.target.file === file);
  }
  return false;
}

/** Each queued item as its kind, the files it names and, for a move, where it takes them. */
function queued(rig: Rig): string[] {
  return rig.queue().map((item) => {
    const target = item.target;
    if (target.kind === "members") {
      const members = target.members.map((m) => {
        const who = m.target.kind === "file" ? m.target.file : "new";
        return `${who} ${m.derivedFromPath} -> ${m.toPath}`;
      });
      return `${item.kind} ${members.join(", ")}`;
    }
    if (target.kind === "file") return `${item.kind} ${target.file}`;
    if (target.kind === "path") return `${item.kind} at ${target.path}`;
    return `${item.kind} of a queued create`;
  });
}

/** The moves queued onto `to`, whatever file they name. */
function movesOnto(rig: Rig, to: VaultPath): QueueItem[] {
  return rig
    .queue()
    .filter((q) => q.target.kind === "members" && q.target.members.some((m) => m.toPath === to));
}

/** F1 is bound at notes/q.md, the device holds its content there, and nothing is queued for it. */
function assertF1Untouched(rig: Rig): void {
  const f1 = rig.bindingOf(F1);
  assert.equal(f1?.path, Q_MD, "F1 stays bound where the device moved it");
  assert.equal(f1?.needsCurrent, false, "F1 is still held");
  assert.equal(f1?.baseHash, hashOf(C1));
  assert.deepEqual(
    rig.queue().filter((q) => names(q, F1)),
    [],
    "nothing is queued for F1",
  );
  assert.equal(rig.read(Q_MD), C1, "F1's bytes are untouched");
}

/**
 * One page moves F1 from notes/a.md to notes/q.md and creates G at notes/a.md. Every echo is held,
 * so the rename echo of the device's own move can only arrive after G filled its source.
 */
function movedThenRefilled(extra: readonly ReturnType<typeof binding>[] = []): Rig {
  const rig = Rig.synced({}, extra);
  rig.respondTransfer = serveContents(new Map([["R102", C2]]));
  rig.boot();
  rig.vault.holdEchoes();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [moveOf(101, F1, Q_MD), createOfG(102)]),
  });
  assert.equal(rig.bindingOf(F1)?.path, Q_MD);
  assert.equal(rig.bindingOf(G)?.path, A_MD);
  assert.equal(rig.read(Q_MD), C1);
  assert.equal(rig.read(A_MD), C2);
  assert.deepEqual(rig.queue(), []);
  return rig;
}

// The echo checked after a later event of the user's emptied its source.

test("FR-130 (audit R6): the echo of the device's own move, checked after the user renamed the file written at its source, records only the user's rename of that file", () => {
  const rig = movedThenRefilled();
  rig.vault.releaseEchoes();
  arrive(rig);
  rig.vault.userRename(A_MD, X_MD);
  arrive(rig);
  rig.run();
  rig.deliverEvents();
  assert.deepEqual(movesOnto(rig, Q_MD), [], "no move onto F1's path");
  assert.deepEqual(queued(rig), [`move G ${A_MD} -> ${X_MD}`], "the user's one rename of G");
  assert.equal(rig.bindingOf(G)?.path, X_MD, "G is bound where the user put it");
  assert.equal(rig.read(X_MD), C2);
  assertF1Untouched(rig);
});

test("FR-130, FR-045 (audit R6): the echo of the device's own move, checked after the user deleted the file written at its source, records only the user's delete of that file", () => {
  const rig = movedThenRefilled();
  rig.vault.releaseEchoes();
  arrive(rig);
  rig.vault.userDelete(A_MD);
  arrive(rig);
  rig.run();
  rig.deliverEvents();
  assert.deepEqual(movesOnto(rig, Q_MD), [], "no move onto F1's path");
  assert.deepEqual(queued(rig), ["delete G"], "the user's one delete of G");
  assert.equal(rig.bindingOf(G)?.path, A_MD);
  assertF1Untouched(rig);
});

test("FR-130, FR-018 (audit R6): the echo of the device's own move, checked after the user renamed the folder of its source, records only the user's folder move", () => {
  const rig = movedThenRefilled();
  rig.vault.releaseEchoes();
  arrive(rig);
  rig.vault.userRenameFolder(path("notes"), path("kept"));
  arrive(rig);
  rig.run();
  rig.deliverEvents();
  assert.deepEqual(movesOnto(rig, Q_MD), [], "no move onto F1's old path");
  const moves = rig.queue();
  assert.deepEqual(
    moves.map((q) => q.kind),
    ["folder-move"],
    "the user's one folder rename",
  );
  const target = (moves[0] as QueueItem).target;
  assert.ok(target.kind === "members");
  assert.deepEqual(
    target.members
      .map((m) => `${m.target.kind === "file" ? m.target.file : "new"} -> ${m.toPath}`)
      .sort(),
    ["F1 -> kept/q.md", "G -> kept/a.md"],
    "each file moves with the folder from where the device holds it",
  );
  assert.equal(rig.bindingOf(F1)?.path, "kept/q.md");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false, "F1 is still held");
  assert.equal(rig.bindingOf(G)?.path, "kept/a.md");
});

test("FR-130 (audit R6): the echo of the device's own move whose source another move of the device's own filled, checked after the user renamed the file moved there, records only the user's rename of that file", () => {
  const rig = Rig.synced({}, [
    binding({ fileId: K, path: K_MD, base: rev("RK"), baseHash: hashOf(C2) }),
  ]);
  rig.vault.seedFile(K_MD, text(C2));
  rig.boot();
  rig.vault.holdEchoes();
  // One page moves F1 away from notes/a.md and K onto it: a chain of the device's own moves.
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      moveOf(101, F1, Q_MD),
      { ...moveOf(102, K, A_MD), revisions: moveOf(102, K, A_MD).revisions.map(withC2) },
    ]),
  });
  assert.equal(rig.bindingOf(F1)?.path, Q_MD);
  assert.equal(rig.bindingOf(K)?.path, A_MD);
  assert.equal(rig.read(A_MD), C2);
  // Both rename echoes arrive late; the second, onto the first one's source, is the device's too.
  rig.vault.releaseEchoes();
  arrive(rig);
  rig.vault.userRename(A_MD, X_MD);
  arrive(rig);
  rig.run();
  rig.deliverEvents();
  assert.deepEqual(movesOnto(rig, Q_MD), [], "no move onto F1's path");
  assert.deepEqual(queued(rig), [`move K ${A_MD} -> ${X_MD}`], "the user's one rename of K");
  assert.equal(rig.bindingOf(K)?.path, X_MD, "K is bound where the user put it");
  assertF1Untouched(rig);
});

// Near misses: the same before and after the rule above.

test("FR-130 (near miss): the echo of the device's own move arrives with its source filled and nothing else happens: it is dropped and nothing is queued", () => {
  const rig = movedThenRefilled();
  rig.vault.releaseEchoes();
  rig.deliverEvents();
  rig.deliverEvents();
  assert.deepEqual(queued(rig), [], "the echo records nothing");
  assert.equal(rig.bindingOf(G)?.path, A_MD);
  assert.equal(rig.read(A_MD), C2);
  assertF1Untouched(rig);
});

test("FR-130, FR-018 (near miss): after the device's own move from a path where it then wrote nothing, the user's renames of another file onto that path and on to a different target are the user's moves", () => {
  const rig = Rig.synced({}, [
    binding({ fileId: K, path: K_MD, base: rev("RK"), baseHash: hashOf(C1) }),
  ]);
  rig.boot();
  rig.input({ kind: "response", response: page(rig.counter(), [moveOf(101, F1, Q_MD)]) });
  rig.deliverEvents();
  assert.equal(rig.bindingOf(F1)?.path, Q_MD);
  assert.equal(rig.read(A_MD), null, "the device wrote nothing at the source of its move");
  assert.deepEqual(queued(rig), []);
  // Both renames wait together: the second is from the source of the device's own move.
  rig.vault.userRename(K_MD, A_MD);
  rig.vault.userRename(A_MD, Y_MD);
  rig.deliverEvents();
  assert.deepEqual(
    queued(rig),
    [`move K ${K_MD} -> ${A_MD}`, `move K ${A_MD} -> ${Y_MD}`],
    "each rename is the user's move of K",
  );
  assert.equal(rig.bindingOf(K)?.path, Y_MD);
  assertF1Untouched(rig);
});

test("FR-130, FR-018 (near miss): once the page is done and the echo was dropped, the user's own rename of the file written at the source onto the freed target is a move of that file", () => {
  const rig = movedThenRefilled();
  rig.vault.releaseEchoes();
  rig.deliverEvents();
  rig.deliverEvents();
  assert.deepEqual(queued(rig), [], "the echo was dropped");
  // The user frees notes/q.md and then really renames G along the paths of the device's move.
  rig.vault.userRename(Q_MD, Z_MD);
  rig.deliverEvents();
  rig.vault.userRename(A_MD, Q_MD);
  rig.deliverEvents();
  assert.deepEqual(queued(rig), [`move F1 ${Q_MD} -> ${Z_MD}`, `move G ${A_MD} -> ${Q_MD}`]);
  assert.equal(rig.bindingOf(G)?.path, Q_MD, "G is bound where the user put it");
  assert.equal(rig.bindingOf(F1)?.path, Z_MD);
  assert.equal(rig.read(Q_MD), C2);
});

test("FR-130, FR-018 (near miss): with the echo never delivered, so the device still remembers its move, the user's rename of the file written at the source onto the freed target is a move of that file", () => {
  const rig = movedThenRefilled();
  // The platform never delivers the rename echo: the device keeps its record of the move.
  rig.vault.loseEchoes(Q_MD);
  rig.vault.releaseEchoes();
  rig.deliverEvents();
  assert.deepEqual(queued(rig), []);
  // Both of the user's renames wait together; the second matches the remembered move.
  rig.vault.userRename(Q_MD, Z_MD);
  rig.vault.userRename(A_MD, Q_MD);
  rig.deliverEvents();
  assert.deepEqual(queued(rig), [`move F1 ${Q_MD} -> ${Z_MD}`, `move G ${A_MD} -> ${Q_MD}`]);
  assert.equal(rig.bindingOf(G)?.path, Q_MD, "G is bound where the user put it");
  assert.equal(rig.bindingOf(F1)?.path, Z_MD);
});

test("FR-130, FR-032 (near miss): a user's rename along a remembered own move onto the path of the moved file, gone with no event, followed by the user's renames of another file onto its source and away again, all waiting, is still the user's move", () => {
  const rig = movedThenRefilled([
    binding({ fileId: K, path: K_MD, base: rev("RK"), baseHash: hashOf(C1) }),
  ]);
  rig.vault.loseEchoes(Q_MD);
  rig.vault.releaseEchoes();
  rig.deliverEvents();
  assert.deepEqual(queued(rig), []);
  // F1's local file goes with no event, so the device still holds F1 bound at notes/q.md. The
  // source is empty at the check because the user's rename emptied it: the rename onto it that
  // follows shows it was free, and the rename away after that took the other file.
  rig.vault.evict(Q_MD);
  rig.vault.userRename(A_MD, Q_MD);
  rig.vault.userRename(K_MD, A_MD);
  rig.vault.userRename(A_MD, Y_MD);
  rig.deliverEvents();
  assert.deepEqual(queued(rig), [
    `move G ${A_MD} -> ${Q_MD}`,
    `move K ${K_MD} -> ${A_MD}`,
    `move K ${A_MD} -> ${Y_MD}`,
  ]);
  assert.deepEqual(
    rig.queue().filter((q) => names(q, F1)),
    [],
    "nothing is recorded under F1",
  );
  assert.equal(rig.bindingOf(G)?.path, Q_MD, "G is bound where the user put it");
  assert.equal(rig.bindingOf(K)?.path, Y_MD);
  assert.equal(rig.read(Q_MD), C2);
});

test("FR-130, FR-018 (near miss): with the target of a remembered own move freed by the user's recorded move, the user's rename along it, a new file saved at its source and that file's rename, all waiting, are recorded as the user made them", () => {
  const rig = movedThenRefilled();
  rig.vault.loseEchoes(Q_MD);
  rig.vault.releaseEchoes();
  rig.deliverEvents();
  rig.vault.userRename(Q_MD, Z_MD);
  rig.deliverEvents();
  assert.deepEqual(queued(rig), [`move F1 ${Q_MD} -> ${Z_MD}`]);
  // The device knows notes/q.md is free, so the rename onto it is the user's whatever follows.
  rig.vault.userRename(A_MD, Q_MD);
  rig.vault.userSave(A_MD, text(C9));
  rig.vault.userRename(A_MD, X_MD);
  rig.deliverEvents();
  assert.deepEqual(queued(rig), [
    `move F1 ${Q_MD} -> ${Z_MD}`,
    `move G ${A_MD} -> ${Q_MD}`,
    `create at ${X_MD}`,
  ]);
  assert.equal(rig.bindingOf(G)?.path, Q_MD, "G is bound where the user put it");
  assert.equal(rig.read(Q_MD), C2);
  assert.equal(rig.read(X_MD), C9);
});

test("FR-130, FR-045 (near miss): with the target of a remembered own move freed by the user's recorded delete, the user's rename along it, a new file saved at its source and that file's delete, all waiting, send no delete of the renamed file", () => {
  const rig = movedThenRefilled();
  rig.vault.loseEchoes(Q_MD);
  rig.vault.releaseEchoes();
  rig.deliverEvents();
  rig.vault.userDelete(Q_MD);
  rig.deliverEvents();
  assert.deepEqual(queued(rig), ["delete F1"]);
  rig.vault.userRename(A_MD, Q_MD);
  rig.vault.userSave(A_MD, text(C9));
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(queued(rig), ["delete F1", `move G ${A_MD} -> ${Q_MD}`]);
  assert.equal(rig.bindingOf(G)?.path, Q_MD, "G is bound where the user put it");
  assert.equal(rig.read(Q_MD), C2);
});

test("FR-130, FR-144 (near miss): a user's rename along a remembered own move, with the late echo of the device's own earlier removal at its source arriving behind it, is still the user's move", () => {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(
    new Map([
      ["R102", C3],
      ["R104", C2],
    ]),
  );
  rig.boot();
  rig.vault.holdEchoes();
  // One page moves F1 away, creates and deletes D at its old path, and creates G there.
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      moveOf(101, F1, Q_MD),
      { ...entry({ seq: 102, file: D, path: A_MD, content: C3 }), kind: "create" as const },
      entry({ seq: 103, file: D, path: A_MD, content: C3, state: "deleted" }),
      createOfG(104),
    ]),
  });
  assert.equal(rig.bindingOf(F1)?.path, Q_MD);
  assert.equal(rig.bindingOf(G)?.path, A_MD);
  assert.equal(rig.read(A_MD), C2);
  // The rename echo is never delivered, and the delete echo of D's removal is the last to come.
  rig.vault.loseEchoes(Q_MD);
  rig.vault.releaseEchoes();
  rig.vault.settle();
  const echoes = rig.vault.takeEvents();
  const lateDelete = echoes.filter((e) => e.kind === "delete");
  assert.deepEqual(
    lateDelete.map((e) => e.path),
    [A_MD],
    "the echo of the device's removal of D",
  );
  for (const event of echoes.filter((e) => e.kind !== "delete")) {
    rig.step({ kind: "vault-event", event });
  }
  rig.run();
  assert.deepEqual(queued(rig), []);
  // F1's local file goes with no event, and the user renames G onto its path.
  rig.vault.evict(Q_MD);
  rig.vault.userRename(A_MD, Q_MD);
  arrive(rig);
  for (const event of lateDelete) rig.step({ kind: "vault-event", event });
  rig.run();
  rig.deliverEvents();
  assert.deepEqual(
    queued(rig),
    [`move G ${A_MD} -> ${Q_MD}`],
    "the rename is the user's move of G",
  );
  assert.equal(rig.bindingOf(G)?.path, Q_MD, "G is bound where the user put it");
  assert.equal(rig.read(Q_MD), C2);
});

test("FR-130 (near miss): the echo of the device's own move, with a user's save waiting behind it at each path, is dropped and each save is an edit of its own file", () => {
  const rig = movedThenRefilled();
  rig.vault.releaseEchoes();
  arrive(rig);
  rig.vault.userSave(A_MD, text(C9));
  rig.vault.userSave(Q_MD, text(C3));
  arrive(rig);
  rig.run();
  rig.deliverEvents();
  assert.deepEqual(queued(rig), ["edit G", "edit F1"]);
  assert.equal(rig.bindingOf(G)?.path, A_MD);
  assert.equal(rig.bindingOf(F1)?.path, Q_MD);
});
