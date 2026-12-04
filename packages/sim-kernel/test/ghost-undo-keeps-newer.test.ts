/**
 * FR-128 with SP-322, in the ledger (seed 510, mixed). The owner undoes a whole-vault restore that
 * changed file F. Before the server applies the undo (in the seed it restarted first) a web edit of
 * F commits. The undo then commits F's undo-point content and, in the same commit, a conflict copy
 * of the content it replaced: "If a file's current content matches neither its undo-point content
 * nor its content at the restore position, the undo MUST preserve the current content as a
 * conflict copy in the same atomic step as the revision that replaces it." So the undo overwrote
 * nothing, although the web edit is newer than the owner's action.
 *
 * Still reported: the same undo with no copy, with a copy of other content, with the copy made in
 * another commit, an undo whose restore never changed the file, and a `restore-file` or a
 * `restore-vault` from a stale base whatever copy comes with it (R3-C4, owner decision V).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, FileId, RevisionOrigin, Seq, VaultPath } from "@obsidockd/protocol";
import { GhostLedger } from "#src/ghost/ledger.js";
import { checkInv11 } from "#src/invariants/device.js";
import { check, E1, F, file, h, op, P, path, rev } from "./invariant-fixtures.js";

const COPY = file("COPY");
const Q = path("notes/a-copy.md");
const C1 = h("one");
const C2 = h("two");
const C3 = h("three");

interface Made {
  readonly rev: string;
  readonly hash: ContentHash;
  readonly file?: FileId;
  readonly path?: VaultPath;
  readonly origin?: RevisionOrigin;
  readonly conflictCopyOf?: FileId;
}

class Line {
  readonly ledger = new GhostLedger();
  #seq = 0n;

  /** One commit of one or more revisions. A commit that is not a restore stands for seeded work. */
  commit(name: string, kind: "create" | "edit" | "restore", ...revisions: Made[]): void {
    this.#seq += 1n;
    if (kind !== "restore") this.ledger.identity.seedOperation(op(name));
    this.ledger.recordCommit({
      epoch: E1,
      seq: this.#seq as Seq,
      check: check(`c-${name}`),
      kind,
      operationId: op(name),
      revisions: revisions.map((made) => ({
        revisionId: rev(made.rev),
        file: made.file ?? F,
        ordinal: 1,
        contentHash: made.hash,
        path: made.path ?? P,
        state: "live" as const,
        origin: made.origin ?? (kind === "restore" ? "restore" : "device"),
        role: "current" as const,
        conflictCopyOf: made.conflictCopyOf ?? null,
      })),
      plainChangePaths: [],
    });
  }

  explained(name: string): boolean {
    return this.ledger.identity.explanationOf(rev(name)) !== null;
  }

  clauses(): string[] {
    return this.ledger.identity.findings.map((finding) => finding.clause);
  }

  inv11(): string[] {
    return checkInv11({} as never, this.ledger).map((finding) => finding.clause);
  }
}

const copyOf = (hash: ContentHash): Made => ({
  rev: "RC",
  hash,
  file: COPY,
  path: Q,
  conflictCopyOf: F,
});

/** F holds C1 then C2; a whole-vault restore to position 1 returns it to C1 (undo point U1). */
function restored(changes = true): Line {
  const l = new Line();
  l.commit("O1", "create", { rev: "R1", hash: C1 });
  l.commit("O2", "edit", { rev: "R2", hash: C2 });
  l.ledger.recordOwnerAction({ action: "restore-vault", target: "1" });
  l.ledger.recordUndoPointCommitted("U1");
  if (changes) l.commit("O3", "restore", { rev: "R3", hash: C1 });
  return l;
}

/** The owner asks for the undo, and a newer change of F to C3 commits before it is applied. */
function undoAskedThenChanged(l: Line): void {
  l.ledger.recordOwnerAction({ action: "undo-vault-restore", target: "U1" });
  l.commit("O4", "edit", { rev: "R4", hash: C3 });
}

test("FR-128 (seed 510): an undo applied after a newer change keeps that change as a conflict copy in its own commit", () => {
  const l = restored();
  undoAskedThenChanged(l);
  l.commit("OU", "restore", copyOf(C3), { rev: "R5", hash: C2 });
  assert.deepEqual(l.clauses(), []);
  assert.equal(l.explained("RC"), true);
  assert.equal(l.explained("R5"), true);
  assert.deepEqual(l.inv11(), []);
});

test("control (SP-322): a change made before the owner asked for the undo is kept the same way", () => {
  const l = restored();
  l.commit("O4", "edit", { rev: "R4", hash: C3 });
  l.ledger.recordOwnerAction({ action: "undo-vault-restore", target: "U1" });
  l.commit("OU", "restore", copyOf(C3), { rev: "R5", hash: C2 });
  assert.deepEqual(l.clauses(), []);
  assert.deepEqual(l.inv11(), []);
});

test("still reported: the same undo with no conflict copy of the change it replaced", () => {
  const l = restored();
  undoAskedThenChanged(l);
  l.commit("OU", "restore", { rev: "R5", hash: C2 });
  assert.deepEqual(l.clauses(), ["G5:unexplained-revision"]);
  assert.equal(l.explained("R5"), false);
  assert.deepEqual(l.inv11(), ["differing-revision"]);
});

test("still reported: the copy in the undo's commit holds other content than the change replaced", () => {
  const l = restored();
  undoAskedThenChanged(l);
  l.commit("OU", "restore", copyOf(C1), { rev: "R5", hash: C2 });
  assert.equal(l.explained("R5"), false);
  assert.deepEqual(l.inv11(), ["differing-revision"]);
});

test("still reported: the copy of the replaced change was made in another commit", () => {
  const l = restored();
  undoAskedThenChanged(l);
  l.commit("OK", "restore", copyOf(C3));
  l.commit("OU", "restore", { rev: "R5", hash: C2 });
  assert.equal(l.explained("R5"), false);
});

test("still reported: the copy in the undo's commit is not stated as a copy of this file", () => {
  const l = restored();
  undoAskedThenChanged(l);
  l.commit("OU", "restore", { rev: "RC", hash: C3, file: COPY, path: Q }, { rev: "R5", hash: C2 });
  assert.equal(l.explained("R5"), false);
});

test("still reported: an undo whose restore never changed the file replaces a newer change", () => {
  const l = restored(false);
  undoAskedThenChanged(l);
  l.commit("OU", "restore", copyOf(C3), { rev: "R5", hash: C2 });
  assert.equal(l.explained("R5"), false);
});

test("still reported (R3-C4): a restore of one file from a stale base, with a copy of what it replaced", () => {
  const l = new Line();
  l.commit("O1", "create", { rev: "R1", hash: C1 });
  l.commit("O2", "edit", { rev: "R2", hash: C2 });
  l.ledger.recordOwnerAction({ action: "restore-file", target: rev("R1") });
  l.commit("O4", "edit", { rev: "R4", hash: C3 });
  l.commit("OU", "restore", copyOf(C3), { rev: "R5", hash: C1 });
  assert.equal(l.explained("R5"), false);
  assert.deepEqual(l.inv11(), ["differing-revision"]);
});

test("still reported (decision V): a whole-vault restore from a stale head, with a copy of what it replaced", () => {
  const l = new Line();
  l.commit("O1", "create", { rev: "R1", hash: C1 });
  l.commit("O2", "edit", { rev: "R2", hash: C2 });
  l.ledger.recordOwnerAction({ action: "restore-vault", target: "1" });
  l.ledger.recordUndoPointCommitted("U1");
  l.commit("O4", "edit", { rev: "R4", hash: C3 });
  l.commit("OU", "restore", copyOf(C3), { rev: "R5", hash: C1 });
  assert.equal(l.explained("R5"), false);
});
