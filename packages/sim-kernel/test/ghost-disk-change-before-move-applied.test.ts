/**
 * FR-038 with FR-027 and FR-137, in the ledger (seed 451, mixed). A web move of F from P to Q is
 * committed and flushed, and the server goes down before its plain-file step: on disk the file is
 * still at P, and the move stays pending. The harness then writes new bytes at P, and the disk
 * check of the restart commits them as a server-disk revision of F, where the journal has F: at Q.
 * The bytes were written into F's own plain copy, whose base is "the last revision written to
 * that path", so they are F's.
 *
 * Still reported: the same revision when the plain-file move was already applied, when the disk
 * change is older than the move, when no disk check read the change, when the bytes differ, when
 * the file was edited after it left the old path, when another file is live at the old path, when
 * the server never wrote the old path for this file, and a second revision from one disk change.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, FileId, JournalEntryKind, Seq, VaultPath } from "@obsidockd/protocol";
import { GhostLedger } from "#src/ghost/ledger.js";
import { check, E1, F, file, h, op, P, path, rev } from "./invariant-fixtures.js";

const Q = path("daily/b.md");
const G = file("G");
const C1 = h("one");
const C2 = h("two");
const C3 = h("three");

class Line {
  readonly ledger = new GhostLedger();
  #seq = 0n;

  /** One commit of one revision. Only a server-disk commit is judged; the rest stand as seeded. */
  commit(
    name: string,
    kind: JournalEntryKind,
    hash: ContentHash,
    at: VaultPath,
    target: FileId = F,
  ): void {
    this.#seq += 1n;
    if (kind !== "server-disk") this.ledger.identity.seedOperation(op(`O-${name}`));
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
          origin: kind === "server-disk" ? "server-disk" : "web",
          role: "current",
          conflictCopyOf: null,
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

/** F is created at P and its plain file written; then a move to Q commits. */
function moved(applied = false): Line {
  const l = new Line();
  l.commit("R1", "create", C1, P);
  l.ledger.recordPlainWrite(P);
  l.commit("RM", "move", C1, Q);
  if (applied) {
    l.ledger.recordPlainWrite(P);
    l.ledger.recordPlainWrite(Q);
  }
  return l;
}

test("seed 451: a disk change at the old path of a move not yet applied on disk is the moved file's", () => {
  const l = moved();
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  l.commit("RD", "server-disk", C2, Q);
  assert.deepEqual(l.clauses(), []);
  assert.equal(l.explained("RD"), true);
});

test("still reported: the plain-file move was applied before the harness wrote the old path", () => {
  const l = moved(true);
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  l.commit("RD", "server-disk", C2, Q);
  assert.deepEqual(l.clauses(), ["G5:unexplained-revision"]);
});

test("still reported: the disk change at the old path is older than the move", () => {
  const l = new Line();
  l.commit("R1", "create", C1, P);
  l.ledger.recordPlainWrite(P);
  l.disk(P, C2);
  l.commit("RM", "move", C1, Q);
  l.ledger.recordDiskCheck();
  l.commit("RD", "server-disk", C2, Q);
  assert.deepEqual(l.clauses(), ["G5:unexplained-revision"]);
});

test("still reported: no disk check read the change before the commit", () => {
  const l = moved();
  l.ledger.recordDiskCheck();
  l.disk(P, C2);
  l.commit("RD", "server-disk", C2, Q);
  assert.deepEqual(l.clauses(), ["G5:unexplained-revision"]);
});

test("still reported: the revision holds other bytes than the harness wrote", () => {
  const l = moved();
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  l.commit("RD", "server-disk", C3, Q);
  assert.deepEqual(l.clauses(), ["G5:unexplained-revision"]);
});

test("still reported: the file was edited after it left the old path", () => {
  const l = moved();
  l.commit("RE", "edit", C3, Q);
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  l.commit("RD", "server-disk", C2, Q);
  assert.deepEqual(l.clauses(), ["G5:unexplained-revision"]);
});

test("still reported: another file is live at the old path", () => {
  const l = moved();
  l.commit("G1", "create", C3, P, G);
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  l.commit("RD", "server-disk", C2, Q);
  assert.deepEqual(l.clauses(), ["G5:unexplained-revision"]);
});

test("still reported: the server never wrote the old path for this file", () => {
  const l = new Line();
  l.commit("R1", "create", C1, P);
  l.commit("RM", "move", C1, Q);
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  l.commit("RD", "server-disk", C2, Q);
  assert.deepEqual(l.clauses(), ["G5:unexplained-revision"]);
});

test("still reported: a second revision from the one disk change", () => {
  const l = moved();
  l.disk(P, C2);
  l.ledger.recordDiskCheck();
  l.commit("RD", "server-disk", C2, Q);
  assert.deepEqual(l.clauses(), []);
  l.commit("RD2", "server-disk", C2, Q);
  assert.deepEqual(l.clauses(), ["G5:unexplained-revision"]);
});

test("control: a disk change at the file's own path is explained as before", () => {
  const l = moved(true);
  l.disk(Q, C2);
  l.ledger.recordDiskCheck();
  l.commit("RD", "server-disk", C2, Q);
  assert.deepEqual(l.clauses(), []);
});
