/**
 * FR-038 with FR-027, FR-137 and Table E, in the ledger (seed 832, mixed). A web move of F from P to Q
 * is committed and its plain-file step is still pending, so on disk F's plain copy stands at P, and
 * F's content is changed after the move. The harness then writes new bytes at P. Their base is "the
 * last revision written to that path", older than F's content, so the server keeps the stale edit as
 * a conflict copy of F.
 *
 * Still reported: the same copy when the plain-file move was applied, when F has the content it left
 * P with, when the disk change is older than the move, when no disk check read it, when the bytes
 * differ, when it is a copy of another file, when F was never written at P, and a second copy.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, FileId, JournalEntryKind, Seq, VaultPath } from "@obsidockd/protocol";
import { GhostLedger } from "#src/ghost/ledger.js";
import { check, E1, F, file, h, op, P, path, rev } from "./invariant-fixtures.js";

const Q = path("daily/b.md");
const G = file("G");
const COPY = file("COPY");
const COPY2 = file("COPY2");
const AT_COPY = path("daily/b-RC.md");
const C1 = h("one");
const C2 = h("two");
const C3 = h("three");
const C4 = h("four");

class Line {
  readonly ledger = new GhostLedger();
  #seq = 0n;

  /** One commit of one revision. Only a commit of a disk finding is judged; the rest stand as seeded. */
  commit(
    name: string,
    kind: JournalEntryKind,
    hash: ContentHash,
    at: VaultPath,
    target: FileId = F,
    copyOf: FileId | null = null,
  ): void {
    const onDisk = kind === "server-disk" || kind === "conflict-copy";
    this.#seq += 1n;
    if (!onDisk) this.ledger.identity.seedOperation(op(`O-${name}`));
    this.ledger.recordCommit({
      epoch: E1,
      seq: this.#seq as Seq,
      check: check(`c-${name}`),
      kind,
      operationId: op(`O-${name}`),
      revisions: [
        {
          revisionId: rev(name),
          file: target,
          ordinal: 1,
          contentHash: hash,
          path: at,
          state: "live",
          origin: onDisk ? "server-disk" : "web",
          role: "current",
          conflictCopyOf: copyOf,
        },
      ],
      plainChangePaths: [],
    });
  }

  disk(at: VaultPath, hash: ContentHash): void {
    this.ledger.recordDiskMutation({ path: at, disk: { kind: "file", contentHash: hash } });
  }

  explained(name: string): boolean {
    return this.ledger.identity.explanationOf(rev(name)) !== null;
  }

  clauses(): string[] {
    return this.ledger.identity.findings.map((finding) => finding.clause);
  }
}

/** F is created at P and its plain file written; a move to Q commits, and then other content. */
function movedAndEdited(
  steps: { applied?: boolean; edited?: boolean; written?: boolean } = {},
): Line {
  const l = new Line();
  l.commit("R1", "create", C1, P);
  if (steps.written !== false) l.ledger.recordPlainWrite(P);
  l.commit("RM", "move", C1, Q);
  if (steps.applied === true) {
    l.ledger.recordPlainWrite(P);
    l.ledger.recordPlainWrite(Q);
  }
  if (steps.edited !== false) l.commit("RE", "edit", C3, Q);
  return l;
}

const copy = (l: Line, hash = C2, of = F): void =>
  l.commit("RC", "conflict-copy", hash, AT_COPY, COPY, of);

const REPORTED = ["G5:unexplained-revision"];

test("seed 832: a disk change at the old path, stale by then, is the moved file's conflict copy", () => {
  const l = movedAndEdited();
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  copy(l);
  assert.deepEqual(l.clauses(), []);
  assert.equal(l.explained("RC"), true);
});

test("seed 832: also while another file has the old path and no plain-file step ran there", () => {
  const l = movedAndEdited();
  l.commit("G1", "create", C4, P, G);
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  copy(l);
  assert.deepEqual(l.clauses(), []);
});

test("still reported: the other file's plain copy was written at the old path before the change", () => {
  const l = movedAndEdited();
  l.commit("G1", "create", C4, P, G);
  l.ledger.recordPlainWrite(P);
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  copy(l);
  assert.deepEqual(l.clauses(), REPORTED);
});

test("still reported: the plain-file move was applied before the change", () => {
  const l = movedAndEdited({ applied: true });
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  copy(l);
  assert.deepEqual(l.clauses(), REPORTED);
});

test("still reported: the file has the content it left with, so the change is an edit of it", () => {
  const l = movedAndEdited({ edited: false });
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  copy(l);
  assert.deepEqual(l.clauses(), REPORTED);
});

test("still reported: the change is older than the move", () => {
  const l = new Line();
  l.commit("R1", "create", C1, P);
  l.ledger.recordPlainWrite(P);
  l.disk(P, C2);
  l.commit("RM", "move", C1, Q);
  l.commit("RE", "edit", C3, Q);
  l.ledger.recordDiskCheck();
  copy(l);
  assert.deepEqual(l.clauses(), REPORTED);
});

test("still reported: no disk check read the change", () => {
  const l = movedAndEdited();
  l.ledger.recordDiskCheck();
  l.disk(P, C2);
  copy(l);
  assert.deepEqual(l.clauses(), REPORTED);
});

test("still reported: the copy holds other bytes", () => {
  const l = movedAndEdited();
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  copy(l, C4);
  assert.deepEqual(l.clauses(), REPORTED);
});

test("still reported: a copy of another file", () => {
  const l = movedAndEdited();
  l.commit("G1", "create", C4, path("g.md"), G);
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  copy(l, C2, G);
  assert.deepEqual(l.clauses(), REPORTED);
});

test("still reported: the server never wrote the old path for the file", () => {
  const l = movedAndEdited({ written: false });
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  copy(l);
  assert.deepEqual(l.clauses(), REPORTED);
});

test("still reported: a second copy of the one change", () => {
  const l = movedAndEdited();
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  copy(l);
  l.commit("RC2", "conflict-copy", C2, path("daily/b-RC2.md"), COPY2, F);
  assert.deepEqual(l.clauses(), REPORTED);
});
