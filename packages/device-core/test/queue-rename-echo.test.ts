/** Telling a late rename echo of the device's own move from a user's rename (FR-130, FR-032, FR-002). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import {
  A_MD,
  binding,
  C1,
  C2,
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

const G = fileId("G");
const G_MD = path("notes/g.md");

/** F at notes/a.md holding C1 and G at notes/g.md holding C2, both synced. */
function rigFG(): Rig {
  const rig = Rig.synced({}, []);
  rig.seed([binding({ fileId: G, path: G_MD, base: rev("RG"), baseHash: hashOf(C2) })]);
  rig.vault.seedFile(G_MD, text(C2));
  return rig.ready();
}

function onFile(rig: Rig, file: typeof F1): QueueItem[] {
  return rig.queue().filter((item) => {
    const target = item.target;
    if (target.kind === "file") return target.file === file;
    if (target.kind === "members") {
      return target.members.some((m) => m.target.kind === "file" && m.target.file === file);
    }
    return false;
  });
}

/** G's move onto notes/a.md is recorded, and nothing is ever recorded under F. */
function assertUserMoveOfG(rig: Rig, nothingUnderF = true): void {
  if (nothingUnderF) {
    assert.deepEqual(onFile(rig, F1), [], "no content is recorded under F, whose local file went");
  }
  const moves = onFile(rig, G).filter((item) => item.kind === "move");
  assert.equal(moves.length, 1, "the user's rename is recorded as a move of G");
  const target = (moves[0] as QueueItem).target;
  assert.ok(target.kind === "members");
  assert.equal(target.members[0]?.toPath, A_MD);
  assert.equal(rig.bindingOf(G)?.path, A_MD, "G is bound where the user put it");
  assert.equal(rig.read(A_MD), C2);
}

function restart(rig: Rig): void {
  rig.crash();
  rig.boot();
  rig.answerPulls();
  rig.deliverEvents();
}

test("FR-130, FR-032, FR-002: a rename onto the path of a file evicted with no event is the user's move of G, never an edit of F", () => {
  const rig = rigFG();
  rig.input({ kind: "connection-lost" });
  rig.vault.evict(A_MD);
  rig.vault.userRename(G_MD, A_MD);
  rig.deliverEvents();
  assertUserMoveOfG(rig);
  // The startup scan finds G's content at the path F is still bound to.
  restart(rig);
  assertUserMoveOfG(rig);
  // A later save at the path is an edit of G, the file the user put there.
  rig.vault.userSave(A_MD, text("G edited"));
  rig.deliverEvents();
  assert.deepEqual(onFile(rig, F1), []);
  assert.ok(
    onFile(rig, G).some((item) => item.kind === "edit" && item.contentHash === hashOf("G edited")),
  );
});

test("FR-130, FR-045, decision AI: a delete whose check finds G already renamed onto the path is the delete of F, and G's rename is a move of G", () => {
  const rig = rigFG();
  rig.input({ kind: "connection-lost" });
  rig.vault.userDelete(A_MD);
  rig.vault.userRename(G_MD, A_MD);
  rig.deliverEvents();
  // Until decision AI (2026-11-24) the delete was dropped and nothing was recorded under F.
  const assertDeleteOfF = (): void => {
    assert.deepEqual(
      onFile(rig, F1).map((item) => item.kind),
      ["delete"],
      "the user's delete of F is recorded, and no content is recorded under F",
    );
    assertUserMoveOfG(rig, false);
  };
  assertDeleteOfF();
  restart(rig);
  assertDeleteOfF();
});

const X = fileId("X");
const N_A = path("n/a.md");
const N_B = path("n/b.md");

/**
 * One page moves X from n/a.md to n/b.md and then creates G at n/a.md, with every echo held, so
 * X's rename echo can only arrive after G filled its source.
 */
function movedThenRefilled(): Rig {
  const rig = new Rig();
  rig.seed([binding({ fileId: X, path: N_A, baseHash: hashOf(C1) })]);
  rig.vault.seedFile(N_A, text(C1));
  rig.boot();
  rig.vault.holdEchoes();
  rig.respondTransfer = serveContents(new Map([["RG", C2]]));
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({
        seq: 101,
        kind: "move",
        file: X,
        path: N_B,
        content: C1,
        changes: ["path"],
        revision: "MX",
      }),
      entry({ seq: 102, kind: "create", file: G, path: N_A, content: C2, revision: "RG" }),
    ]),
  });
  rig.deliverEvents();
  assert.equal(rig.read(N_A), C2, "G was written at X's old path");
  assert.equal(rig.bindingOf(X)?.path, N_B);
  assert.equal(rig.bindingOf(G)?.path, N_A);
  return rig;
}

test("FR-130: a late echo of the device's own move is dropped even when the user saved at both paths while it waited", () => {
  const rig = movedThenRefilled();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_A, text("G saved"));
  rig.vault.userSave(N_B, text("X saved"));
  rig.deliverEvents();
  rig.vault.releaseEchoes();
  rig.deliverEvents();
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((item) => [item.kind, item.target.kind === "file" ? item.target.file : null]),
    [
      ["edit", G],
      ["edit", X],
    ],
    "each save is an edit of its own file, and the echo records no move",
  );
  assert.equal(rig.bindingOf(X)?.path, N_B);
  assert.equal(rig.bindingOf(G)?.path, N_A);
});

test("FR-130, FR-032: a user's rename along the same paths as a remembered own move is recorded once its source is empty", () => {
  const rig = movedThenRefilled();
  // X's echo is never delivered, so the device still remembers its move from n/a.md to n/b.md.
  rig.vault.loseEchoes(N_B);
  rig.vault.releaseEchoes();
  rig.deliverEvents();
  rig.input({ kind: "connection-lost" });
  // X's local file goes with no event, and the user renames G onto its path.
  rig.vault.evict(N_B);
  rig.vault.userRename(N_A, N_B);
  rig.deliverEvents();
  assert.deepEqual(onFile(rig, X), [], "nothing is recorded under X");
  const [move] = onFile(rig, G);
  assert.equal(move?.kind, "move", "the rename is the user's move of G");
  assert.equal(rig.bindingOf(G)?.path, N_B);
});

test("FR-130, FR-144: a late echo of the device's own move, arriving after the user deleted its target, records no move", () => {
  const rig = movedThenRefilled();
  rig.input({ kind: "connection-lost" });
  // The user deletes X at its new path while the echo of the device's move still waits.
  rig.vault.userDelete(N_B);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((item) => [item.kind, item.target.kind === "file" ? item.target.file : null]),
    [["delete", X]],
    "the user's delete of X is queued",
  );
  // The echo of the device's own move from n/a.md to n/b.md now arrives: n/b.md is gone and n/a.md
  // holds G. It is the device's echo, never the user's move of G.
  rig.vault.releaseEchoes();
  rig.deliverEvents();
  rig.deliverEvents();
  assert.deepEqual(onFile(rig, G), [], "nothing is recorded under G");
  assert.equal(rig.bindingOf(G)?.path, N_A, "G stays bound at n/a.md");
  assert.equal(rig.read(N_A), C2);
  assert.deepEqual(
    rig.queue().map((item) => item.kind),
    ["delete"],
  );
});
