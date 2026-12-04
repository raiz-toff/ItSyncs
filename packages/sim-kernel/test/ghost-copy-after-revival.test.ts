/**
 * FR-006 and FR-038 with Table E, in the ledger (seed 496, recovery). File F was deleted, and a
 * whole-vault restore made it live again with the bytes it had when it was deleted. An API edit
 * then names F's delete revision as its base. "Edits, merges, revivals, deletes and restores MUST
 * count as content-changing", so a content-changing revision follows the base whatever bytes it
 * holds (Table E row 5): the edit is stale, and the server commits its content as a conflict copy
 * in the same step (FR-038).
 *
 * Still reported: the same copy when nothing follows the base, when only a move follows it, when
 * the base is off the file's line, and a copy holding other bytes than the edit stated.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, FileId, JournalEntryKind, Seq, VaultPath } from "@obsidockd/protocol";
import { GhostLedger } from "#src/ghost/ledger.js";
import { check, E1, F, file, h, op, P, path, rev } from "./invariant-fixtures.js";

const COPY = file("COPY");
const Q = path("notes/a-copy.md");
const C1 = h("one");
const C2 = h("two");
const C3 = h("three");

class Line {
  readonly ledger = new GhostLedger();
  #seq = 0n;

  /** One commit of one revision of F, standing as seeded work. */
  seeded(
    name: string,
    kind: JournalEntryKind,
    hash: ContentHash,
    state: "live" | "deleted" = "live",
    at: VaultPath = P,
  ): void {
    this.ledger.identity.seedOperation(op(`O-${name}`));
    this.#record(name, kind, hash, state, at, F, null);
  }

  /** The API change's own commit of a brand-new file stated as a conflict copy of F. */
  copy(hash: ContentHash): void {
    this.#record("RC", "conflict-copy", hash, "live", Q, COPY, F);
  }

  #record(
    name: string,
    kind: JournalEntryKind,
    hash: ContentHash,
    state: "live" | "deleted",
    at: VaultPath,
    target: FileId,
    conflictCopyOf: FileId | null,
  ): void {
    this.#seq += 1n;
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
          state,
          origin: conflictCopyOf === null ? "device" : "api",
          role: "current",
          conflictCopyOf,
        },
      ],
      plainChangePaths: [],
    });
  }

  /** The workload issues an API edit of the file at P to C2, naming `base`. */
  edit(base: string, at: VaultPath = P): void {
    this.ledger.recordServerOriginChange({
      origin: "api",
      action: "edit",
      path: at,
      base: rev(base),
      contentHash: C2,
      toPath: null,
    });
  }

  explained(name: string): boolean {
    return this.ledger.identity.explanationOf(rev(name)) !== null;
  }
}

/** F holds C1, is deleted, and is made live again with the same bytes. */
function revived(): Line {
  const l = new Line();
  l.seeded("R1", "create", C1);
  l.seeded("RD", "delete", C1, "deleted");
  l.seeded("RR", "restore", C1);
  return l;
}

test("FR-006 (seed 496): an API edit whose base is the delete revision of a file since revived is kept as a conflict copy", () => {
  const l = revived();
  l.edit("RD");
  l.copy(C2);
  assert.equal(l.explained("RC"), true);
  assert.deepEqual(l.ledger.identity.findings, []);
});

test("FR-006: an edit from a live base is stale once the file was deleted and revived after it", () => {
  const l = revived();
  l.edit("R1");
  l.copy(C2);
  assert.equal(l.explained("RC"), true);
});

test("still reported: a copy when nothing follows the base", () => {
  const l = revived();
  l.edit("RR");
  l.copy(C2);
  assert.equal(l.explained("RC"), false);
});

test("still reported: a copy when only a move follows the base", () => {
  const l = revived();
  l.seeded("RM", "move", C1, "live", path("notes/m.md"));
  l.edit("RR", path("notes/m.md"));
  l.copy(C2);
  assert.equal(l.explained("RC"), false);
});

test("still reported: a copy when the base is off the file's line", () => {
  const l = revived();
  l.edit("NOT-THERE");
  l.copy(C2);
  assert.equal(l.explained("RC"), false);
});

test("still reported: a copy holding other bytes than the edit stated", () => {
  const l = revived();
  l.edit("RD");
  l.copy(C3);
  assert.equal(l.explained("RC"), false);
});
