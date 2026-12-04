/**
 * FR-038 and Table E row 2 in the ledger (seed 5470). The workload issued an API edit of F at P, a
 * delete of F was committed before it was decided, and another file G was created at P. The edit
 * makes F live again at a conflict-copy path, because G holds its last path.
 *
 * Still reported: the same revival while P is free, with other bytes, when F was deleted before the
 * change was issued, when the base is not a revision of F at P, of another entry kind, and a second
 * one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, FileId, JournalEntryKind, Seq, VaultPath } from "@obsidockd/protocol";
import { GhostLedger } from "#src/ghost/ledger.js";
import { check, E1, F, file, h, op, P, path, rev } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");
const C1 = h("one");
const C2 = h("two");
const C3 = h("three");

class Line {
  readonly ledger = new GhostLedger();
  #seq = 0n;

  seeded(
    name: string,
    kind: JournalEntryKind,
    hash: ContentHash,
    state: "live" | "deleted" = "live",
    target: FileId = F,
    at: VaultPath = P,
  ): void {
    this.ledger.identity.seedOperation(op(`O-${name}`));
    this.#record(name, kind, hash, state, target, at, "device");
  }

  /** The API change's own commit, of F at `at`. */
  api(name: string, kind: JournalEntryKind, hash: ContentHash, at: VaultPath): void {
    this.#record(name, kind, hash, "live", F, at, "api");
  }

  #record(
    name: string,
    kind: JournalEntryKind,
    hash: ContentHash,
    state: "live" | "deleted",
    target: FileId,
    at: VaultPath,
    origin: "device" | "api",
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
          origin,
          role: "current",
          conflictCopyOf: null,
        },
      ],
      plainChangePaths: [],
    });
  }

  edit(base = "R1"): void {
    this.ledger.recordServerOriginChange({
      origin: "api",
      action: "edit",
      path: P,
      base: rev(base),
      contentHash: C2,
      toPath: null,
    });
  }

  explained(name: string): boolean {
    return this.ledger.identity.explanationOf(rev(name)) !== null;
  }
}

/** F holds C1 at P, the edit is issued, F is deleted, and G is created at P. */
function taken(base = "R1"): Line {
  const l = new Line();
  l.seeded("R1", "create", C1);
  l.edit(base);
  l.seeded("RD", "delete", C1, "deleted");
  l.seeded("RG", "create", C3, "live", G);
  return l;
}

test("Table E row 2 (seed 5470): an API edit of a file deleted since revives it elsewhere when another file took its path", () => {
  const l = taken();
  l.api("RV", "revival", C2, Q);
  assert.equal(l.explained("RV"), true);
  assert.deepEqual(l.ledger.identity.findings, []);
});

test("near miss: the revival at the path itself is explained, as before", () => {
  const l = new Line();
  l.seeded("R1", "create", C1);
  l.edit();
  l.seeded("RD", "delete", C1, "deleted");
  l.api("RV", "revival", C2, P);
  assert.equal(l.explained("RV"), true);
});

test("still reported: a revival elsewhere while the last path is free", () => {
  const l = new Line();
  l.seeded("R1", "create", C1);
  l.edit();
  l.seeded("RD", "delete", C1, "deleted");
  l.api("RV", "revival", C2, Q);
  assert.equal(l.explained("RV"), false);
});

test("still reported: other bytes, another entry kind, and a base off the file's line", () => {
  const bytes = taken();
  bytes.api("RV", "revival", C3, Q);
  assert.equal(bytes.explained("RV"), false);
  const kind = taken();
  kind.api("RV", "edit", C2, Q);
  assert.equal(kind.explained("RV"), false);
  const base = taken("NOT-THERE");
  base.api("RV", "revival", C2, Q);
  assert.equal(base.explained("RV"), false);
});

test("still reported: a file already deleted when the change was issued", () => {
  const l = new Line();
  l.seeded("R1", "create", C1);
  l.seeded("RD", "delete", C1, "deleted");
  l.seeded("RG", "create", C3, "live", G);
  l.edit();
  l.api("RV", "revival", C2, Q);
  assert.equal(l.explained("RV"), false);
});

test("still reported: one change explains one revival", () => {
  const l = taken();
  l.api("RV", "revival", C2, Q);
  l.seeded("RD2", "delete", C2, "deleted", F, Q);
  l.api("RW", "revival", C2, path("notes/a-copy-2.md"));
  assert.equal(l.explained("RW"), false);
});
