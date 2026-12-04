/**
 * FR-006 and FR-038 in the ledger, for two changes the harness made on the server.
 *
 * Seed 4742: a web edit names the device-version revision of a merge as its base. "Merges MUST count
 * as content-changing", and the merged revision follows it, so the edit is stale and kept as a
 * conflict copy, also when the merge changed no byte.
 *
 * Seed 3054: the harness wrote F's plain copy at P and the disk watcher reported it, naming F; a move
 * of F to Q was committed before the server committed what it read. The bytes are F's, at Q.
 *
 * Still reported: an edit of the merged revision itself; and a disk change nothing reported before
 * the move, a report made after the move, other bytes, a disk change the
 * server wrote over, no disk check, and a second revision from one disk change.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, FileId, JournalEntryKind, Seq, VaultPath } from "@obsidockd/protocol";
import { GhostLedger } from "#src/ghost/ledger.js";
import { check, E1, F, file, h, op, P, path, rev } from "./invariant-fixtures.js";

const Q = path("daily/b.md");
const COPY = file("COPY");
const C1 = h("one");
const C2 = h("two");
const C3 = h("three");
const REPORTED = ["G5:unexplained-revision"];

class Line {
  readonly ledger = new GhostLedger();
  #seq = 0n;

  commit(
    name: string,
    kind: JournalEntryKind,
    hash: ContentHash,
    at: VaultPath,
    more: { readonly copyOf?: FileId; readonly merged?: boolean } = {},
  ): void {
    this.#seq += 1n;
    const isCopy = kind === "conflict-copy";
    if (kind !== "server-disk" && !isCopy) this.ledger.identity.seedOperation(op(`O-${name}`));
    const origin = kind === "server-disk" ? "server-disk" : isCopy ? "web" : "device";
    const one = {
      file: isCopy ? COPY : F,
      contentHash: hash,
      path: at,
      state: "live",
      origin,
      conflictCopyOf: more.copyOf ?? null,
    } as const;
    this.ledger.recordCommit({
      epoch: E1,
      seq: this.#seq as Seq,
      check: check(`c-${name}`),
      kind,
      operationId: op(`O-${name}`),
      revisions: more.merged
        ? [
            { ...one, revisionId: rev(`${name}-D`), ordinal: 1, role: "device-version" },
            { ...one, revisionId: rev(name), ordinal: 2, role: "merged" },
          ]
        : [{ ...one, revisionId: rev(name), ordinal: 1, role: "current" }],
      plainChangePaths: [],
    });
  }

  change(origin: "disk-watcher" | "web", base: string | null): void {
    this.ledger.recordServerOriginChange({
      origin,
      action: "edit",
      path: P,
      base: base === null ? null : rev(base),
      contentHash: origin === "web" ? C3 : null,
      toPath: null,
    });
  }

  clauses(): string[] {
    return this.ledger.identity.findings.map((finding) => finding.clause);
  }
}

function merged(base: string): Line {
  const l = new Line();
  l.commit("R1", "create", C1, P);
  l.commit("RM", "merge", C2, P, { merged: true });
  l.change("web", base);
  l.commit("RC", "conflict-copy", C3, path("notes/a-copy.md"), { copyOf: F });
  return l;
}

test("seed 4742: a web edit of a merge's device version is stale though the merge changed no byte", () => {
  assert.deepEqual(merged("RM-D").clauses(), []);
});

test("still reported: a conflict copy of an edit that names the merged revision", () => {
  assert.deepEqual(merged("RM").clauses(), REPORTED);
});

interface Options {
  readonly reported?: "before the move" | "after the move" | "never";
  readonly written?: boolean;
  readonly checked?: boolean;
  readonly hash?: ContentHash;
}

function moved(options: Options = {}): Line {
  const l = new Line();
  l.commit("R1", "create", C1, P);
  l.ledger.recordPlainWrite(P);
  l.ledger.recordDiskMutation({ path: P, disk: { kind: "file", contentHash: C2 } });
  const reported = options.reported ?? "before the move";
  if (reported === "before the move") l.change("disk-watcher", null);
  l.commit("RV", "move", C1, Q);
  if (reported === "after the move") l.change("disk-watcher", null);
  if (options.checked ?? true) l.ledger.recordDiskCheck();
  if (options.written) l.ledger.recordPlainWrite(P);
  l.commit("RD", "server-disk", options.hash ?? C2, Q);
  return l;
}

test("seed 3054: a disk change reported before the move is the moved file's", () => {
  assert.deepEqual(moved().clauses(), []);
});

for (const [why, options] of [
  ["nothing reported the change", { reported: "never" }],
  ["the report came after the move", { reported: "after the move" }],
  ["the server wrote the path since", { written: true }],
  ["no disk check read it", { checked: false }],
  ["other bytes", { hash: C3 }],
] as const) {
  test(`still reported: ${why}`, () => {
    assert.deepEqual(moved(options).clauses(), REPORTED);
  });
}

test("still reported: a second revision from one disk change", () => {
  const l = moved();
  l.commit("RE", "server-disk", C2, Q);
  assert.deepEqual(l.clauses(), REPORTED);
});
