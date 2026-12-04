/**
 * FR-038 in the ledger (seed 86; user-choices seed 13). The workload issued an API edit of F at Q that names as
 * its base the revision from before the move that brought F to Q, with the same content. A move of F was
 * committed before the edit was decided, so the edit commits where the file now is.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, JournalEntryKind, Seq, VaultPath } from "@obsidockd/protocol";
import { GhostLedger } from "#src/ghost/ledger.js";
import { check, E1, F, h, op, P, path, rev } from "./invariant-fixtures.js";

const Q = path("inbox.md");
const X = path("notes/b.md");
const C1 = h("one");
const C2 = h("two");
const C3 = h("three");

class Line {
  readonly ledger = new GhostLedger();
  #seq = 0n;

  seeded(name: string, kind: JournalEntryKind, hash: ContentHash, at: VaultPath): void {
    this.ledger.identity.seedOperation(op(`O-${name}`));
    this.commit(name, kind, hash, at, "device");
  }

  commit(
    name: string,
    kind: JournalEntryKind,
    hash: ContentHash,
    at: VaultPath,
    origin: "device" | "api" = "api",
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
          file: F,
          ordinal: 1,
          contentHash: hash,
          path: at,
          state: "live",
          origin,
          role: "current",
          conflictCopyOf: null,
        },
      ],
      plainChangePaths: [],
    });
  }

  edit(base: string, at: VaultPath = Q): void {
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

/** F was at P, is at Q, the edit is issued there, and F moves on to X before it is decided. */
function raced(between?: (l: Line) => void, base = "R1"): Line {
  const l = new Line();
  l.seeded("R1", "create", C1, P);
  between?.(l);
  l.seeded("RM", "move", C1, Q);
  l.edit(base);
  l.seeded("RN", "move", C1, X);
  return l;
}

test("user-choices seed 13: the base from before the move to the stated path follows the file on", () => {
  const l = raced();
  l.commit("RE", "edit", C2, X);
  assert.equal(l.explained("RE"), true);
});

test("near miss: the base at the stated path, as before", () => {
  const l = raced(undefined, "RM");
  l.commit("RE", "edit", C2, X);
  assert.equal(l.explained("RE"), true);
});

test("still reported: content changed between the base and the stated path", () => {
  const l = raced((m) => m.seeded("R2", "edit", C3, P));
  l.commit("RE", "edit", C2, X);
  assert.equal(l.explained("RE"), false);
});

test("still reported: other bytes, a path of its own, and a file that never was at the stated path", () => {
  const bytes = raced();
  bytes.commit("RE", "edit", C3, X);
  assert.equal(bytes.explained("RE"), false);
  const own = raced();
  own.commit("RE", "edit", C2, path("other.md"));
  assert.equal(own.explained("RE"), false);
  const never = new Line();
  never.seeded("R1", "create", C1, P);
  never.edit("R1");
  never.seeded("RN", "move", C1, X);
  never.commit("RE", "edit", C2, X);
  assert.equal(never.explained("RE"), false);
});
