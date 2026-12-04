/**
 * FR-128 as written, in the ledger (owner decision of 2026-12-02; seed 1891, mixed). The owner
 * undoes a whole-vault restore that changed file F, and an owner `restore-file` lands between two
 * per-file steps of the undo: it puts back the content F held at the restore's position. The
 * undo's step for F then replaces that with F's undo-point content and makes no conflict copy.
 * FR-128 asks for a copy only when the current content "matches neither its undo-point content nor
 * its content at the restore position", and the replaced revision stays in F's history, so
 * nothing is lost.
 *
 * Still reported: the same undo when the replaced revision is no longer in history (retention
 * removed its content, or a rollback removed it), when the replaced content is neither of the two
 * FR-128 names, when another change of other content came in between, and when the restore never
 * changed the file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, FileId, RevisionOrigin, Seq, VaultPath } from "@obsidockd/protocol";
import { GhostLedger } from "#src/ghost/ledger.js";
import { checkInv11 } from "#src/invariants/device.js";
import { check, E1, F, h, op, P, rev } from "./invariant-fixtures.js";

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

/**
 * The owner restores F to its undo-point content C2 and then asks for the undo; a `restore-file` of
 * the revision `named` then commits `hash` on F before the undo's step for F.
 */
function undoAskedThenRestored(l: Line, named = "R1", hash: ContentHash = C1): void {
  l.ledger.recordOwnerAction({ action: "restore-file", target: rev("R2") });
  l.commit("O7", "restore", { rev: "R7", hash: C2 });
  l.ledger.recordOwnerAction({ action: "undo-vault-restore", target: "U1" });
  l.ledger.recordOwnerAction({ action: "restore-file", target: rev(named) });
  l.commit("O4", "restore", { rev: "R4", hash });
}

const R4_FACT = {
  revisionId: rev("R4"),
  file: F,
  path: P,
  belowFloor: true,
  current: false,
  conflictCopy: false,
  heldDelete: false,
  pinned: false,
  undoPoint: false,
};

test("FR-128 (seed 1891): an undo over the file's restore-position content needs no conflict copy", () => {
  const l = restored();
  undoAskedThenRestored(l);
  l.commit("OU", "restore", { rev: "R5", hash: C2 });
  assert.deepEqual(l.clauses(), []);
  assert.equal(l.explained("R4"), true);
  assert.equal(l.explained("R5"), true);
  assert.deepEqual(l.inv11(), []);
});

test("still reported: retention removed the replaced content before the undo replaced it", () => {
  const l = restored();
  undoAskedThenRestored(l);
  l.ledger.recordRetentionRemoval({ contentHash: C1, revisions: [R4_FACT] });
  l.commit("OU", "restore", { rev: "R5", hash: C2 });
  assert.equal(l.explained("R5"), false);
  assert.deepEqual(l.clauses(), ["G5:unexplained-revision"]);
  assert.deepEqual(l.inv11(), ["differing-revision"]);
});

test("still reported: the replaced content leaves the history after the undo", () => {
  const l = restored();
  undoAskedThenRestored(l);
  l.commit("OU", "restore", { rev: "R5", hash: C2 });
  assert.deepEqual(l.inv11(), []);
  l.ledger.recordRetentionRemoval({ contentHash: C1, revisions: [R4_FACT] });
  assert.deepEqual(l.inv11(), ["differing-revision"]);
});

test("still reported: the undo replaces content that is neither of the two FR-128 names", () => {
  const l = restored();
  l.commit("O6", "edit", { rev: "R6", hash: C3 });
  undoAskedThenRestored(l, "R6", C3);
  l.commit("OU", "restore", { rev: "R5", hash: C2 });
  assert.equal(l.explained("R5"), false);
  assert.deepEqual(l.inv11(), ["differing-revision"]);
});

test("still reported: a change of other content came between the owner's ask and the undo", () => {
  const l = restored();
  l.ledger.recordOwnerAction({ action: "restore-file", target: rev("R2") });
  l.commit("O7", "restore", { rev: "R7", hash: C2 });
  l.ledger.recordOwnerAction({ action: "undo-vault-restore", target: "U1" });
  l.commit("O6", "edit", { rev: "R6", hash: C3 });
  l.ledger.recordOwnerAction({ action: "restore-file", target: rev("R1") });
  l.commit("O4", "restore", { rev: "R4", hash: C1 });
  l.commit("OU", "restore", { rev: "R5", hash: C2 });
  assert.equal(l.explained("R5"), false);
});

test("still reported: an undo whose restore never changed the file replaces a restored revision", () => {
  const l = restored(false);
  undoAskedThenRestored(l);
  l.commit("OU", "restore", { rev: "R5", hash: C2 });
  assert.equal(l.explained("R5"), false);
});
