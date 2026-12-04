/**
 * Rule G9 at the ledger's own level: every explanation binds the content, base, target and time of
 * the change it explains, and each piece of evidence is used once.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  ContentHash,
  FileId,
  JournalEntryKind,
  RevisionId,
  RevisionOrigin,
  RevisionRole,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import { GhostLedger, pathRuleCovers } from "#src/ghost/ledger.js";
import { A, B, check, E1, F, file, h, op, P, path, rev } from "./invariant-fixtures.js";

const G = file("G");
const COPY = file("COPY");
const Q = path("notes/b.md");
const C1 = h("one");
const C2 = h("two");
const C3 = h("three");

interface Spec {
  readonly op?: string;
  readonly rev: string;
  readonly file?: FileId;
  readonly hash?: ContentHash;
  readonly path?: VaultPath;
  readonly kind?: JournalEntryKind;
  readonly origin?: RevisionOrigin;
  readonly state?: "live" | "deleted";
  readonly role?: RevisionRole;
  readonly conflictCopyOf?: FileId | null;
  readonly seed?: boolean;
  readonly seq?: bigint;
}

/** A ledger with a small line of revisions, written commit by commit. */
class Line {
  readonly ledger = new GhostLedger();
  #seq = 0n;

  commit(spec: Spec) {
    this.#seq = spec.seq ?? this.#seq + 1n;
    const operationId = op(spec.op ?? `O-${spec.rev}`);
    if (spec.seed === true) this.ledger.identity.seedOperation(operationId);
    return this.ledger.recordCommit({
      epoch: E1,
      seq: this.#seq as Seq,
      check: check(`c-${spec.rev}`),
      kind: spec.kind ?? "edit",
      operationId,
      revisions: [
        {
          revisionId: rev(spec.rev),
          file: spec.file ?? F,
          ordinal: 1,
          contentHash: spec.hash ?? C1,
          path: spec.path ?? P,
          state: spec.state ?? "live",
          origin: spec.origin ?? "web",
          role: spec.role ?? "current",
          conflictCopyOf: spec.conflictCopyOf ?? null,
        },
      ],
      plainChangePaths: [],
    });
  }

  seed(name: string, hash: ContentHash = C1, target: FileId = F, at: VaultPath = P) {
    this.commit({
      rev: name,
      hash,
      file: target,
      path: at,
      kind: "create",
      origin: "device",
      seed: true,
    });
  }

  issue(change: {
    readonly origin?: "web" | "api";
    readonly action?: string;
    readonly path?: VaultPath;
    readonly base?: RevisionId | null;
    readonly contentHash?: ContentHash | null;
    readonly toPath?: VaultPath | null;
  }) {
    return this.ledger.recordServerOriginChange({
      origin: change.origin ?? "web",
      action: change.action ?? "edit",
      path: change.path ?? P,
      base: change.base === undefined ? rev("R1") : change.base,
      contentHash: change.contentHash === undefined ? C2 : change.contentHash,
      toPath: change.toPath ?? null,
    });
  }

  explained(name: string): boolean {
    return this.ledger.identity.explanationOf(rev(name)) !== null;
  }
}

function started(): Line {
  const line = new Line();
  line.seed("R1");
  return line;
}

describe("G9: a web or API change explains only the change it states", () => {
  test("an edit with the stated bytes, base and path is explained", () => {
    const l = started();
    l.issue({});
    l.commit({ rev: "R2", hash: C2 });
    assert.ok(l.explained("R2"));
    assert.equal(l.ledger.changeBehind(rev("R2"))?.base, rev("R1"));
  });
  test("other bytes are not explained", () => {
    const l = started();
    l.issue({});
    l.commit({ rev: "R2", hash: C3 });
    assert.equal(l.explained("R2"), false);
  });
  test("a change that states no bytes explains no edit", () => {
    const l = started();
    l.issue({ contentHash: null });
    l.commit({ rev: "R2", hash: C2 });
    assert.equal(l.explained("R2"), false);
  });
  test("another origin's change is not this revision's", () => {
    const l = started();
    l.issue({ origin: "api" });
    l.commit({ rev: "R2", hash: C2 });
    assert.equal(l.explained("R2"), false);
  });
  test("a change issued after the commit explains nothing earlier", () => {
    const l = started();
    l.commit({ rev: "R2", hash: C2 });
    l.issue({});
    assert.equal(l.explained("R2"), false);
  });
  test("a change explains one revision only", () => {
    const l = started();
    l.issue({});
    l.commit({ rev: "R2", hash: C2 });
    l.commit({ rev: "R3", hash: C2 });
    assert.ok(l.explained("R2"));
    assert.equal(l.explained("R3"), false);
  });
  // Seed 86: the API issues an edit of the file at P; a device's move of that file commits first.
  const movedFirst = (l: Line, to: VaultPath = Q) =>
    l.commit({ rev: "RM", hash: C1, path: to, kind: "move", origin: "device", seed: true });

  test("an edit committed where a move took the file after the change was issued is explained", () => {
    const l = started();
    l.issue({});
    movedFirst(l);
    l.commit({ rev: "R2", hash: C2, path: Q });
    assert.ok(l.explained("R2"));
    assert.equal(l.ledger.changeBehind(rev("R2"))?.base, rev("R1"));
  });
  test("still reported: the edit lands on another file that now stands at the stated path", () => {
    const l = started();
    l.issue({});
    movedFirst(l);
    l.seed("R5", C3, G, P);
    l.commit({ rev: "R2", hash: C2, file: G, path: P });
    assert.equal(l.explained("R2"), false);
  });
  test("still reported: the edit itself puts the file at another path", () => {
    const l = started();
    l.issue({});
    l.commit({ rev: "R2", hash: C2, path: Q });
    assert.equal(l.explained("R2"), false);
  });
  test("still reported: the edit commits at a third path, not where the move took the file", () => {
    const l = started();
    l.issue({});
    movedFirst(l);
    l.commit({ rev: "R2", hash: C2, path: path("notes/c.md") });
    assert.equal(l.explained("R2"), false);
  });
  test("still reported: the file had already moved when the change naming the old path was issued", () => {
    const l = started();
    movedFirst(l);
    l.issue({});
    l.commit({ rev: "R2", hash: C2, path: Q });
    assert.equal(l.explained("R2"), false);
  });
  test("still reported: the change names a base that never stood at the stated path", () => {
    const l = started();
    l.seed("R5", C3, G, Q);
    l.issue({ base: rev("R5") });
    movedFirst(l, path("notes/c.md"));
    l.commit({ rev: "R2", hash: C2, path: path("notes/c.md") });
    assert.equal(l.explained("R2"), false);
  });
  test("still reported: other bytes where the move took the file", () => {
    const l = started();
    l.issue({});
    movedFirst(l);
    l.commit({ rev: "R2", hash: C3, path: Q });
    assert.equal(l.explained("R2"), false);
  });
  test("still reported: a move that changed the content between the base and the edit is overwritten", () => {
    const l = started();
    l.issue({});
    l.commit({ rev: "RM", hash: C3, path: Q, kind: "edit", origin: "device", seed: true });
    l.commit({ rev: "R2", hash: C2, path: Q });
    assert.equal(l.explained("R2"), false);
  });

  test("an edit of a file other than the one at the stated path is not explained", () => {
    const l = started();
    l.seed("R5", C3, G, Q);
    l.issue({ path: Q, base: rev("R5") });
    l.commit({ rev: "R2", hash: C2 });
    assert.equal(l.explained("R2"), false);
  });
  test("an edit at another path than the one stated is not explained", () => {
    const l = started();
    l.issue({});
    l.commit({ rev: "R2", hash: C2, path: Q });
    assert.equal(l.explained("R2"), false);
  });
  test("an edit cannot leave the file deleted", () => {
    const l = started();
    l.issue({});
    l.commit({ rev: "R2", hash: C2, state: "deleted" });
    assert.equal(l.explained("R2"), false);
  });
  test("a stale base explains no overwrite, and the change is still on record", () => {
    const l = started();
    l.issue({});
    l.commit({ rev: "R3", hash: C3, origin: "device", op: "seeded", seed: true });
    l.commit({ rev: "R2", hash: C2 });
    assert.equal(l.explained("R2"), false);
    assert.ok(l.ledger.changeBehind(rev("R2")) !== null);
  });
  test("a base with the same content in between is not stale", () => {
    const l = started();
    l.issue({});
    l.commit({ rev: "R3", hash: C1, origin: "device", op: "seeded", seed: true });
    l.commit({ rev: "R2", hash: C2 });
    assert.ok(l.explained("R2"));
  });
  test("a base off the file's line explains nothing", () => {
    const l = started();
    l.issue({ base: rev("NOT-THERE") });
    l.commit({ rev: "R2", hash: C2 });
    assert.equal(l.explained("R2"), false);
  });

  test("a create needs a brand-new file, the stated path and bytes", () => {
    const l = new Line();
    l.issue({ action: "create", path: Q, base: null });
    l.commit({ rev: "R2", hash: C2, path: Q, file: G, kind: "create" });
    assert.ok(l.explained("R2"));

    const wrong = new Line();
    wrong.issue({ action: "create", path: Q, base: null });
    wrong.commit({ rev: "R2", hash: C2, path: P, file: G, kind: "create" });
    assert.equal(wrong.explained("R2"), false);

    const bytes = new Line();
    bytes.issue({ action: "create", path: Q, base: null });
    bytes.commit({ rev: "R2", hash: C3, path: Q, file: G, kind: "create" });
    assert.equal(bytes.explained("R2"), false);

    const existing = started();
    existing.issue({ action: "create", path: P, base: null });
    existing.commit({ rev: "R2", hash: C2, path: P });
    assert.equal(existing.explained("R2"), false);
  });

  test("a move binds the file, the target and the unchanged bytes", () => {
    const moved = started();
    moved.issue({ action: "move", toPath: Q, contentHash: null });
    moved.commit({ rev: "R2", hash: C1, path: Q, kind: "move" });
    assert.ok(moved.explained("R2"));

    const target = started();
    target.issue({ action: "move", toPath: Q, contentHash: null });
    target.commit({ rev: "R2", hash: C1, path: path("notes/c.md"), kind: "move" });
    assert.equal(target.explained("R2"), false);

    const bytes = started();
    bytes.issue({ action: "move", toPath: Q, contentHash: null });
    bytes.commit({ rev: "R2", hash: C2, path: Q, kind: "move" });
    assert.equal(bytes.explained("R2"), false);

    const other = started();
    other.seed("R5", C3, G, Q);
    other.issue({ action: "move", path: Q, base: rev("R5"), toPath: P, contentHash: null });
    other.commit({ rev: "R2", hash: C1, path: P, kind: "move" });
    assert.equal(other.explained("R2"), false);

    const gone = started();
    gone.issue({ action: "move", toPath: Q, contentHash: null });
    gone.commit({ rev: "R2", hash: C1, path: Q, kind: "move", state: "deleted" });
    assert.equal(gone.explained("R2"), false);
  });

  test("a move needs no check of the base's content", () => {
    const l = started();
    l.issue({ action: "move", toPath: Q, contentHash: null });
    l.commit({ rev: "R3", hash: C1, origin: "device", op: "seeded", seed: true });
    l.commit({ rev: "R2", hash: C1, path: Q, kind: "move" });
    assert.ok(l.explained("R2"));
  });

  test("a delete binds the file and the state", () => {
    const l = started();
    l.issue({ action: "delete", contentHash: null });
    l.commit({ rev: "R2", hash: C1, state: "deleted", kind: "delete" });
    assert.ok(l.explained("R2"));

    const live = started();
    live.issue({ action: "delete", contentHash: null });
    live.commit({ rev: "R2", hash: C1, kind: "delete" });
    assert.equal(live.explained("R2"), false);

    const other = started();
    other.seed("R5", C3, G, Q);
    other.issue({ action: "delete", path: Q, base: rev("R5"), contentHash: null });
    other.commit({ rev: "R2", hash: C1, state: "deleted", kind: "delete" });
    assert.equal(other.explained("R2"), false);
  });

  test("a change of no known action explains nothing", () => {
    const l = started();
    l.issue({ action: "rewrite" });
    l.commit({ rev: "R2", hash: C2 });
    assert.equal(l.explained("R2"), false);
  });
});

describe("G9: a stale change keeps its bytes as a brand-new conflict copy", () => {
  const stale = (): Line => {
    const l = started();
    l.issue({});
    l.commit({ rev: "R3", hash: C3, origin: "device", op: "seeded", seed: true });
    return l;
  };
  const copy = (l: Line, over: Partial<Spec> = {}) =>
    l.commit({
      rev: "RC",
      hash: C2,
      file: COPY,
      path: Q,
      kind: "conflict-copy",
      conflictCopyOf: F,
      ...over,
    });

  test("the copy is explained and joins the original's family", () => {
    const l = stale();
    copy(l);
    assert.ok(l.explained("RC"));
    assert.ok(l.ledger.identity.isConflictCopyFile(COPY));
    const logical = l.ledger.identity.linkOf(F);
    assert.ok(logical !== null);
    assert.ok(l.ledger.identity.familyOf(logical).has(COPY));
  });
  test("other bytes are not explained", () => {
    const l = stale();
    copy(l, { hash: C1 });
    assert.equal(l.explained("RC"), false);
  });
  test("a copy of another file is not explained", () => {
    const l = stale();
    l.seed("R5", C3, G, path("notes/z.md"));
    copy(l, { conflictCopyOf: G });
    assert.equal(l.explained("RC"), false);
  });
  test("a copy needs a path of its own", () => {
    const l = stale();
    copy(l, { path: P });
    assert.equal(l.explained("RC"), false);
  });
  test("a change that did not go stale explains no copy", () => {
    const l = started();
    l.issue({});
    copy(l);
    assert.equal(l.explained("RC"), false);
  });
  test("a base off the file's line explains no copy", () => {
    const l = started();
    l.issue({ base: rev("NOT-THERE") });
    copy(l);
    assert.equal(l.explained("RC"), false);
  });
  test("a create at an occupied path may be kept as a copy (Table C row 4)", () => {
    const l = started();
    l.issue({ action: "create", base: null });
    copy(l);
    assert.ok(l.explained("RC"));
  });
  test("a move or a delete explains no copy", () => {
    for (const action of ["move", "delete"]) {
      const l = started();
      l.issue({ action, contentHash: C2 });
      l.commit({ rev: "R3", hash: C3, origin: "device", op: "seeded", seed: true });
      copy(l);
      assert.equal(l.explained("RC"), false, action);
    }
  });
  test("a change naming no live file explains no copy", () => {
    const l = new Line();
    l.issue({ action: "create", base: null });
    copy(l);
    assert.equal(l.explained("RC"), false);
  });
});

describe("G9: an owner restore explains one file, with the content it names", () => {
  const owner = (l: Line, action: string, target: string | null) =>
    l.ledger.recordOwnerAction({ action, target });
  const restore = (l: Line, over: Partial<Spec> = {}) =>
    l.commit({ rev: "R9", hash: C1, origin: "restore", ...over });
  const edited = (): Line => {
    const l = started();
    l.commit({ rev: "R2", hash: C2, origin: "device", op: "seeded", seed: true });
    return l;
  };
  /** The store committed the whole-vault restore's undo point (FR-127). */
  const undoPoint = (l: Line, name = "U0") => l.ledger.recordUndoPointCommitted(name);
  const restoreVault = (l: Line, position: string | null) => {
    owner(l, "restore-vault", position);
    undoPoint(l);
  };
  const copyOfF = (l: Line, hash: ContentHash, over: Partial<Spec> = {}) =>
    l.commit({
      rev: "RC",
      hash,
      file: COPY,
      path: Q,
      kind: "conflict-copy",
      origin: "restore",
      conflictCopyOf: F,
      ...over,
    });
  const newer = (l: Line) =>
    l.commit({ rev: "R3", hash: C3, origin: "device", op: "s3", seed: true });

  test("restore-file names the revision it brings back, on this file", () => {
    const l = edited();
    owner(l, "restore-file", rev("R1"));
    restore(l);
    assert.ok(l.explained("R9"));
    assert.equal(l.ledger.restoreBase(rev("R9")), rev("R2"));
  });
  test("restore-file naming the file instead of a revision explains nothing", () => {
    const l = edited();
    owner(l, "restore-file", F);
    restore(l);
    assert.equal(l.explained("R9"), false);
  });
  test("restore-file of another file's revision explains nothing here", () => {
    const l = edited();
    l.seed("G1", C1, G, Q);
    owner(l, "restore-file", rev("G1"));
    restore(l);
    assert.equal(l.explained("R9"), false);
  });
  test("restore-file brings back only that revision's content", () => {
    const l = edited();
    owner(l, "restore-file", rev("R1"));
    restore(l, { hash: C2 });
    assert.equal(l.explained("R9"), false);
  });
  test("a restore issued before the named revision existed cannot bring it back", () => {
    const l = started();
    owner(l, "restore-file", rev("R2"));
    l.commit({ rev: "R2", hash: C2, origin: "device", op: "seeded", seed: true });
    restore(l, { hash: C2 });
    assert.equal(l.explained("R9"), false);
  });
  test("a revision a rollback removed cannot be restored", () => {
    const l = edited();
    l.ledger.recordRollback({
      removedRevisions: [rev("R2")],
      removedHashes: [],
      removedUndoPoints: [],
    });
    owner(l, "restore-file", rev("R2"));
    restore(l, { hash: C2 });
    assert.equal(l.explained("R9"), false);
  });
  test("one action explains one revision of a file", () => {
    const l = edited();
    owner(l, "restore-file", rev("R1"));
    restore(l);
    restore(l, { rev: "R10" });
    assert.equal(l.explained("R10"), false);
  });
  test("a restore never deletes", () => {
    const l = edited();
    owner(l, "restore-file", rev("R1"));
    restore(l, { state: "deleted" });
    assert.equal(l.explained("R9"), false);
  });
  test("an action issued after the commit explains nothing", () => {
    const l = edited();
    restore(l);
    owner(l, "restore-file", rev("R1"));
    assert.equal(l.explained("R9"), false);
  });
  test("an action of no restore kind explains nothing", () => {
    const l = edited();
    owner(l, "decide-later", rev("R1"));
    restore(l);
    assert.equal(l.explained("R9"), false);
  });

  test("a restore over a change newer than the action explains nothing it overwrote (FR-126)", () => {
    const l = edited();
    owner(l, "restore-file", rev("R1"));
    newer(l);
    restore(l);
    assert.equal(l.explained("R9"), false);
    assert.equal(l.ledger.restoreBase(rev("R9")), rev("R2"));
  });
  test("a newer revision with the same content does not make a restore stale", () => {
    const l = edited();
    owner(l, "restore-file", rev("R1"));
    l.commit({ rev: "R3", hash: C2, origin: "device", op: "s3", seed: true });
    restore(l);
    assert.ok(l.explained("R9"));
  });

  test("a whole-vault restore names a position, and the content there", () => {
    const l = edited();
    newer(l);
    restoreVault(l, "2");
    restore(l, { hash: C2 });
    assert.ok(l.explained("R9"));

    const wrong = edited();
    newer(wrong);
    restoreVault(wrong, "2");
    restore(wrong, { hash: C1 });
    assert.equal(wrong.explained("R9"), false);
  });
  test("a whole-vault restore over a newer change explains nothing it overwrote", () => {
    const l = edited();
    restoreVault(l, "1");
    newer(l);
    restore(l);
    assert.equal(l.explained("R9"), false);
  });
  test("an earlier restore-file that changed nothing does not take a later restore's revision (seed 50)", () => {
    const l = edited();
    // The owner restored R1 while R2 was current, and the server committed nothing for it.
    owner(l, "restore-file", rev("R1"));
    newer(l);
    // A later whole-vault restore brings C1 back while R3 is current.
    restoreVault(l, "1");
    restore(l);
    assert.ok(l.explained("R9"), "the whole-vault restore explains it");
    assert.equal(l.ledger.restoreBase(rev("R9")), rev("R3"));
  });
  test("near miss: the stale restore-file alone still explains no overwrite of a newer change", () => {
    const l = edited();
    owner(l, "restore-file", rev("R1"));
    newer(l);
    restore(l);
    assert.equal(l.explained("R9"), false);
  });
  test("a whole-vault restore with no undo point before it explains nothing (FR-127)", () => {
    const l = edited();
    owner(l, "restore-vault", "1");
    restore(l);
    assert.equal(l.explained("R9"), false);
  });
  test("an undo point from before the action does not count for it", () => {
    const l = edited();
    undoPoint(l);
    owner(l, "restore-vault", "1");
    restore(l);
    assert.equal(l.explained("R9"), false);
  });
  test("a whole-vault restore with no position explains nothing", () => {
    const l = edited();
    restoreVault(l, null);
    restore(l);
    assert.equal(l.explained("R9"), false);
  });
  test("a whole-vault restore whose position is no sequence explains nothing", () => {
    const l = edited();
    restoreVault(l, "yesterday");
    restore(l);
    assert.equal(l.explained("R9"), false);
  });
  test("a whole-vault restore cannot use content from after the action", () => {
    const l = edited();
    restoreVault(l, "9");
    l.commit({ rev: "R3", hash: C3, origin: "device", op: "s3", seed: true });
    restore(l, { hash: C3 });
    assert.equal(l.explained("R9"), false);
  });
  test("a whole-vault restore explains each file once", () => {
    const l = started();
    l.seed("G1", C3, G, Q);
    l.commit({ rev: "R2", hash: C2, origin: "device", op: "seeded", seed: true });
    restoreVault(l, "2");
    restore(l);
    l.commit({ rev: "G2", hash: C3, file: G, path: Q, origin: "restore" });
    restore(l, { rev: "R10" });
    assert.ok(l.explained("R9"));
    assert.ok(l.explained("G2"));
    assert.equal(l.explained("R10"), false);
  });

  test("restored content kept as a conflict copy after a newer change (SP-319)", () => {
    const l = edited();
    restoreVault(l, "1");
    newer(l);
    copyOfF(l, C1);
    assert.ok(l.explained("RC"));

    const file = edited();
    owner(file, "restore-file", rev("R1"));
    newer(file);
    copyOfF(file, C1);
    assert.ok(file.explained("RC"));
  });
  test("a restore that did not go stale explains no conflict copy", () => {
    const l = edited();
    restoreVault(l, "1");
    copyOfF(l, C1);
    assert.equal(l.explained("RC"), false);
  });
  test("a copy holds the restored content, not other content the file held", () => {
    const l = edited();
    restoreVault(l, "1");
    newer(l);
    copyOfF(l, C2);
    assert.equal(l.explained("RC"), false);
  });
  test("a copy of content that file never held is not explained", () => {
    const l = edited();
    restoreVault(l, "1");
    newer(l);
    copyOfF(l, h("never"));
    assert.equal(l.explained("RC"), false);
  });
  test("a copy of a file with no line explains nothing", () => {
    const l = edited();
    restoreVault(l, "1");
    newer(l);
    copyOfF(l, C1, { conflictCopyOf: G });
    assert.equal(l.explained("RC"), false);
  });
  test("an existing file is never relabelled as a restored copy", () => {
    const l = edited();
    restoreVault(l, "1");
    l.commit({ rev: "RC", hash: C1, kind: "conflict-copy", origin: "restore", conflictCopyOf: G });
    assert.ok(l.explained("RC"), "this revision is a plain restore of F at position 1");
    const other = edited();
    other.seed("G1", C3, G, Q);
    restoreVault(other, "1");
    other.commit({
      rev: "RC",
      hash: C1,
      file: G,
      path: Q,
      kind: "conflict-copy",
      origin: "restore",
      conflictCopyOf: F,
    });
    assert.equal(other.explained("RC"), false);
  });

  test("an undo brings back the undo point's own content", () => {
    const l = edited();
    l.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [rev("R1")] });
    owner(l, "undo-vault-restore", "U1");
    restore(l, { hash: C1 });
    assert.ok(l.explained("R9"));
  });
  test("an undo over a change newer than the undo explains nothing it overwrote", () => {
    const l = edited();
    l.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [rev("R1")] });
    owner(l, "undo-vault-restore", "U1");
    newer(l);
    restore(l, { hash: C1 });
    assert.equal(l.explained("R9"), false);
  });
  test("an undo cannot bring back other content, or use another undo point", () => {
    const wrong = edited();
    wrong.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [rev("R1")] });
    owner(wrong, "undo-vault-restore", "U1");
    restore(wrong, { hash: C2 });
    assert.equal(wrong.explained("R9"), false);

    const other = edited();
    other.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [rev("R1")] });
    owner(other, "undo-vault-restore", "U2");
    restore(other, { hash: C1 });
    assert.equal(other.explained("R9"), false);
  });
  test("an undo point that needs nothing on this file explains nothing on it", () => {
    const l = edited();
    l.seed("G1", C3, G, Q);
    l.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [rev("G1")] });
    owner(l, "undo-vault-restore", "U1");
    restore(l, { hash: C3 });
    assert.equal(l.explained("R9"), false);
  });
  test("an undo keeps the file's current content as a conflict copy (SP-322)", () => {
    const l = edited();
    l.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [rev("R1")] });
    owner(l, "undo-vault-restore", "U1");
    copyOfF(l, C2);
    assert.ok(l.explained("RC"));
  });
  test("an undo keeps no copy of content that is not the file's current content", () => {
    const l = edited();
    l.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [rev("R1")] });
    owner(l, "undo-vault-restore", "U1");
    copyOfF(l, C1);
    assert.equal(l.explained("RC"), false);
  });
  test("an undo keeps no copy when the current content is what it restores", () => {
    const l = edited();
    l.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [rev("R2")] });
    owner(l, "undo-vault-restore", "U1");
    copyOfF(l, C2);
    assert.equal(l.explained("RC"), false);
  });
  test("an undo of an unknown undo point keeps no copy", () => {
    const l = edited();
    owner(l, "undo-vault-restore", "U1");
    copyOfF(l, C2);
    assert.equal(l.explained("RC"), false);
  });
});

describe("G9: restores at the edges of their evidence", () => {
  test("restore-file cannot name a revision committed after the owner acted", () => {
    const l = started();
    l.ledger.recordOwnerAction({ action: "restore-file", target: rev("R2") });
    l.commit({ rev: "R2", hash: C1, origin: "device", op: "s2", seed: true });
    l.commit({ rev: "R9", hash: C1, origin: "restore" });
    assert.equal(l.explained("R9"), false);
  });
  test("an undo keeps no copy of a file a rollback emptied", () => {
    const l = started();
    l.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [rev("R1")] });
    l.ledger.recordRollback({
      removedRevisions: [rev("R1")],
      removedHashes: [],
      removedUndoPoints: [],
    });
    l.ledger.recordOwnerAction({ action: "undo-vault-restore", target: "U1" });
    l.commit({
      rev: "RC",
      hash: C2,
      file: COPY,
      path: Q,
      kind: "conflict-copy",
      origin: "restore",
      conflictCopyOf: F,
    });
    assert.equal(l.explained("RC"), false);
  });
});

describe("FR-127: an undo point captures the state before the restore", () => {
  const needed = (l: Line, name: string) =>
    l.ledger.log.undoPoints.find((point) => point.undoPoint === name)?.neededRevisions;
  const misordered = (l: Line) =>
    l.ledger.identity.findings.filter((f) => f.clause === "FR-127:undo-point-after-restore");

  test("an undo point committed before any restored revision needs the files live now", () => {
    const l = started();
    l.seed("G1", C3, G, Q);
    l.commit({ rev: "R2", hash: C2, origin: "device", op: "s2", seed: true });
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "1" });
    l.ledger.recordUndoPointCommitted("U1");
    assert.deepEqual(needed(l, "U1"), [rev("G1"), rev("R2")]);
    assert.equal(misordered(l).length, 0);
  });
  test("an undo point committed after a restored revision is reported, and needs the state before it", () => {
    const l = started();
    l.commit({ rev: "R2", hash: C2, origin: "device", op: "s2", seed: true });
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "1" });
    l.commit({ rev: "R9", hash: C1, origin: "restore" });
    l.ledger.recordUndoPointCommitted("U1");
    assert.deepEqual(needed(l, "U1"), [rev("R2")]);
    assert.equal(misordered(l).length, 1);
    assert.equal(l.explained("R9"), false);
  });
  test("a restored revision from before the latest whole-vault restore does not count", () => {
    const l = started();
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "1" });
    l.ledger.recordUndoPointCommitted("U0");
    l.commit({ rev: "R9", hash: C1, origin: "restore" });
    l.commit({ rev: "R2", hash: C2, origin: "device", op: "s2", seed: true });
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "1" });
    l.ledger.recordUndoPointCommitted("U1");
    assert.deepEqual(needed(l, "U1"), [rev("R2")]);
    assert.equal(misordered(l).length, 0);
  });
  test("other revisions after the action, and a deleted file, are handled as they are", () => {
    const l = started();
    l.seed("G1", C3, G, Q);
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "1" });
    l.commit({
      rev: "G2",
      hash: C3,
      file: G,
      path: Q,
      state: "deleted",
      origin: "device",
      op: "s",
      seed: true,
    });
    l.ledger.recordUndoPointCommitted("U1");
    assert.deepEqual(needed(l, "U1"), [rev("R1")]);
    assert.equal(misordered(l).length, 0);
  });
  /** F is at R2 with C2, G at G2 with C2, and each held other bytes before. */
  const twoEdited = () => {
    const l = started();
    l.seed("G1", C3, G, Q);
    l.commit({ rev: "R2", hash: C2, origin: "device", op: "s2", seed: true });
    l.commit({ rev: "G2", hash: C2, file: G, path: Q, origin: "device", op: "s3", seed: true });
    return l;
  };
  test("an earlier restore-file the lane served first is no revision of the whole-vault restore (seed 2273)", () => {
    const l = twoEdited();
    l.ledger.recordOwnerAction({ action: "restore-file", target: rev("R1") });
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "2" });
    l.commit({ rev: "R9", hash: C1, origin: "restore" });
    l.ledger.recordUndoPointCommitted("U1");
    assert.ok(l.explained("R9"));
    assert.deepEqual(needed(l, "U1"), [rev("G2"), rev("R9")]);
    assert.equal(misordered(l).length, 0);
  });
  test("near miss: a restore-file issued after the whole-vault restore", () => {
    const l = twoEdited();
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "2" });
    l.ledger.recordOwnerAction({ action: "restore-file", target: rev("R1") });
    l.commit({ rev: "R9", hash: C1, origin: "restore" });
    l.ledger.recordUndoPointCommitted("U1");
    assert.equal(misordered(l).length, 1);
  });
  test("near miss: another file restored before the undo point, beside the earlier restore-file", () => {
    const l = twoEdited();
    l.ledger.recordOwnerAction({ action: "restore-file", target: rev("R1") });
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "2" });
    l.commit({ rev: "R9", hash: C1, origin: "restore" });
    l.commit({ rev: "G9", hash: C3, file: G, path: Q, origin: "restore" });
    l.ledger.recordUndoPointCommitted("U1");
    assert.deepEqual(needed(l, "U1"), [rev("G2"), rev("R9")]);
    assert.equal(misordered(l).length, 1);
  });
  test("near miss: the earlier restore-file explains one revision of its file", () => {
    const l = twoEdited();
    l.ledger.recordOwnerAction({ action: "restore-file", target: rev("R1") });
    l.commit({ rev: "R8", hash: C1, origin: "restore" });
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "2" });
    l.commit({ rev: "R9", hash: C1, origin: "restore" });
    l.ledger.recordUndoPointCommitted("U1");
    assert.equal(misordered(l).length, 1);
  });
  test("a commit holding a restored revision among others is a restored revision", () => {
    const l = started();
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "1" });
    const revision = (id: string, origin: RevisionOrigin, target: FileId) => ({
      revisionId: rev(id),
      file: target,
      ordinal: 1,
      contentHash: C1,
      path: target === F ? P : Q,
      state: "live" as const,
      origin,
      role: "current" as const,
    });
    l.ledger.recordCommit({
      epoch: E1,
      seq: 5n as Seq,
      check: check("mixed"),
      kind: "edit",
      operationId: op("O-mixed"),
      revisions: [revision("R9", "restore", F), revision("G9", "device", G)],
      plainChangePaths: [],
    });
    l.ledger.recordUndoPointCommitted("U1");
    assert.equal(misordered(l).length, 1);
  });
  test("a commit with no revisions restored nothing", () => {
    const l = started();
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "1" });
    l.ledger.recordCommit({
      epoch: E1,
      seq: 5n as Seq,
      check: check("empty"),
      kind: "edit",
      operationId: op("O-empty"),
      revisions: [],
      plainChangePaths: [],
    });
    l.ledger.recordUndoPointCommitted("U1");
    assert.equal(misordered(l).length, 0);
  });
  test("with no whole-vault restore, an undo point needs the files live now", () => {
    const l = started();
    l.commit({ rev: "R9", hash: C1, origin: "restore" });
    l.ledger.recordUndoPointCommitted("U1");
    assert.deepEqual(needed(l, "U1"), [rev("R9")]);
    assert.equal(misordered(l).length, 0);
  });
  test("a restore in a history a rollback replaced does not count", () => {
    const l = started();
    l.ledger.recordOwnerAction({ action: "restore-vault", target: "1" });
    l.commit({ rev: "R9", hash: C1, origin: "restore" });
    l.ledger.recordRollback({
      removedRevisions: [rev("R9")],
      removedHashes: [],
      removedUndoPoints: [],
    });
    l.ledger.recordUndoPointCommitted("U1");
    assert.deepEqual(needed(l, "U1"), [rev("R1")]);
    assert.equal(misordered(l).length, 0);
  });
});

describe("G9: a held delete the owner accepted", () => {
  const held = (l: Line, target: FileId, name = "H1") =>
    l.ledger.recordServerDecision({
      device: A,
      operationId: op("O-held"),
      kind: "delete",
      outcome: "delete-held",
      file: target,
      path: P,
      contentHash: null,
      base: rev("R1"),
      epoch: E1,
      holdId: name as never,
      revisions: [],
    });

  test("the accepted hold on this file explains its delete, once", () => {
    const l = started();
    held(l, F);
    l.ledger.recordOwnerAction({ action: "accept-hold", target: "H1" });
    l.commit({ rev: "R2", kind: "delete", state: "deleted", origin: "device" });
    assert.ok(l.explained("R2"));
    l.commit({ rev: "R3", kind: "delete", state: "deleted", origin: "device" });
    assert.equal(l.explained("R3"), false);
  });
  test("a hold on another file explains nothing here", () => {
    const l = started();
    held(l, G);
    l.ledger.recordOwnerAction({ action: "accept-hold", target: "H1" });
    l.commit({ rev: "R2", kind: "delete", state: "deleted", origin: "device" });
    assert.equal(l.explained("R2"), false);
  });
  test("an accepted hold never explains a live revision", () => {
    const l = started();
    held(l, F);
    l.ledger.recordOwnerAction({ action: "accept-hold", target: "H1" });
    l.commit({ rev: "R2", kind: "delete", origin: "device" });
    assert.equal(l.explained("R2"), false);
  });
  test("accepting another hold explains nothing here", () => {
    const l = started();
    held(l, F);
    l.ledger.recordOwnerAction({ action: "accept-hold", target: "H2" });
    l.commit({ rev: "R2", kind: "delete", state: "deleted", origin: "device" });
    assert.equal(l.explained("R2"), false);
  });
});

describe("G9: a disk finding is the latest new change at that path, used once", () => {
  const disk = (l: Line, hash: ContentHash, at: VaultPath = P) =>
    l.ledger.recordDiskMutation({ path: at, disk: { kind: "file", contentHash: hash } });
  const finding = (l: Line, over: Partial<Spec> = {}) =>
    l.commit({ rev: "R9", hash: C2, origin: "server-disk", ...over });

  test("the latest change, with the bytes it left, is explained", () => {
    const l = started();
    disk(l, C2);
    finding(l);
    assert.ok(l.explained("R9"));
  });
  test("an older change at the path is not the latest", () => {
    const l = started();
    disk(l, C2);
    disk(l, C3);
    finding(l);
    assert.equal(l.explained("R9"), false);
  });
  test("a change at another path explains nothing", () => {
    const l = started();
    disk(l, C2, Q);
    finding(l);
    assert.equal(l.explained("R9"), false);
  });

  // Seeds 898, 915: the harness changes the file twice in quick succession, and the server commits
  // what its disk check read between the two changes.
  const read = (l: Line) => l.ledger.recordDiskCheck();

  test("an older change that a disk check read before the next change is explained", () => {
    const l = started();
    disk(l, C2);
    read(l);
    disk(l, C3);
    finding(l);
    assert.ok(l.explained("R9"));
  });
  test("still reported: the only disk checks came before the older change or after the next", () => {
    const l = started();
    read(l);
    disk(l, C2);
    disk(l, C3);
    read(l);
    finding(l);
    assert.equal(l.explained("R9"), false);
  });
  test("still reported: bytes the harness never wrote, though a check ran between the changes", () => {
    const l = started();
    disk(l, C2);
    read(l);
    disk(l, C3);
    finding(l, { hash: h("four") });
    assert.equal(l.explained("R9"), false);
  });
  test("still reported: the older change explains one revision only", () => {
    const l = started();
    disk(l, C2);
    read(l);
    disk(l, C3);
    finding(l);
    finding(l, { rev: "R10" });
    assert.ok(l.explained("R9"));
    assert.equal(l.explained("R10"), false);
  });
  test("still reported: older bytes once the later change has explained a revision", () => {
    const l = started();
    disk(l, C2);
    read(l);
    disk(l, C3);
    finding(l, { hash: C3 });
    finding(l, { rev: "R10", file: COPY, path: Q, kind: "conflict-copy", conflictCopyOf: F });
    assert.ok(l.explained("R9"));
    assert.equal(l.explained("R10"), false);
  });
  test("still reported: the older change is older than the server's own write there", () => {
    const l = started();
    disk(l, C2);
    read(l);
    l.ledger.recordPlainWrite(P);
    disk(l, C3);
    finding(l);
    assert.equal(l.explained("R9"), false);
  });
  test("still reported: the older change is older than the file's previous commit (R3-C2)", () => {
    const l = started();
    disk(l, C2);
    read(l);
    disk(l, C3);
    l.commit({ rev: "R2", hash: C3, origin: "device", op: "seeded", seed: true });
    finding(l);
    assert.equal(l.explained("R9"), false);
  });
  test("a change after the commit explains nothing", () => {
    const l = started();
    finding(l);
    disk(l, C2);
    assert.equal(l.explained("R9"), false);
  });
  test("a removal or unreadable file is no finding of bytes", () => {
    const absent = started();
    absent.ledger.recordDiskMutation({ path: P, disk: { kind: "absent" } });
    finding(absent);
    assert.equal(absent.explained("R9"), false);

    const unreadable = started();
    unreadable.ledger.recordDiskMutation({ path: P, disk: { kind: "unreadable" } });
    finding(unreadable);
    assert.equal(unreadable.explained("R9"), false);
  });
  test("one change explains one revision", () => {
    const l = started();
    disk(l, C2);
    finding(l);
    finding(l, { rev: "R10" });
    assert.equal(l.explained("R10"), false);
  });
  test("bytes the server wrote there afterwards are not a finding", () => {
    const l = started();
    disk(l, C2);
    l.ledger.recordPlainWrite(P);
    finding(l);
    assert.equal(l.explained("R9"), false);
  });
  test("a server write at another path changes nothing here", () => {
    const l = started();
    disk(l, C2);
    l.ledger.recordPlainWrite(Q);
    finding(l);
    assert.ok(l.explained("R9"));
  });
  test("a change newer than the server's last write is a finding", () => {
    const l = started();
    l.ledger.recordPlainWrite(P);
    disk(l, C2);
    finding(l);
    assert.ok(l.explained("R9"));
  });
  test("old bytes left on disk cannot overwrite a newer commit (R3-C2)", () => {
    const l = started();
    disk(l, C2);
    l.commit({ rev: "R2", hash: C3, origin: "device", op: "seeded", seed: true });
    finding(l);
    assert.equal(l.explained("R9"), false);
  });
  test("those old bytes may still be kept as a conflict copy (SP-227)", () => {
    const l = started();
    disk(l, C2);
    l.commit({ rev: "R2", hash: C3, origin: "device", op: "seeded", seed: true });
    finding(l, { file: COPY, path: Q, kind: "conflict-copy", conflictCopyOf: F });
    assert.ok(l.explained("R9"));
  });
  test("a conflict copy of a file with no line has no disk finding", () => {
    const l = started();
    disk(l, C2);
    finding(l, { file: COPY, path: Q, kind: "conflict-copy", conflictCopyOf: G });
    assert.equal(l.explained("R9"), false);
  });
  test("a brand-new file is a finding at its own path", () => {
    const l = new Line();
    disk(l, C2, Q);
    finding(l, { file: COPY, path: Q, kind: "create" });
    assert.ok(l.explained("R9"));
  });

  test("the owner's choice names this path, and the disk still holds those bytes", () => {
    const chosen = started();
    disk(chosen, C2);
    chosen.commit({ rev: "R2", hash: C3, origin: "device", op: "seeded", seed: true });
    chosen.ledger.recordOwnerAction({ action: "use-disk-version", target: P });
    finding(chosen);
    assert.ok(chosen.explained("R9"));

    const other = started();
    disk(other, C2);
    other.commit({ rev: "R2", hash: C3, origin: "device", op: "seeded", seed: true });
    other.ledger.recordOwnerAction({ action: "use-disk-version", target: Q });
    finding(other);
    assert.equal(other.explained("R9"), false);

    const all = started();
    disk(all, C2);
    all.commit({ rev: "R2", hash: C3, origin: "device", op: "seeded", seed: true });
    all.ledger.recordOwnerAction({ action: "use-disk-version-all", target: null });
    finding(all);
    assert.ok(all.explained("R9"));

    const bytes = started();
    disk(bytes, C3);
    bytes.ledger.recordOwnerAction({ action: "use-disk-version", target: P });
    finding(bytes);
    assert.equal(bytes.explained("R9"), false);

    const removed = started();
    removed.ledger.recordDiskMutation({ path: P, disk: { kind: "absent" } });
    removed.ledger.recordOwnerAction({ action: "use-disk-version", target: P });
    finding(removed);
    assert.equal(removed.explained("R9"), false);
  });
  test("the owner's choice uses the disk change up", () => {
    const l = started();
    disk(l, C2);
    l.ledger.recordOwnerAction({ action: "use-disk-version", target: P });
    l.commit({ rev: "R2", hash: C3, origin: "device", op: "seeded", seed: true });
    finding(l);
    assert.ok(l.explained("R9"));
    l.ledger.recordOwnerAction({ action: "use-disk-version-all", target: null });
    finding(l, { rev: "R10" });
    assert.equal(l.explained("R10"), false);
  });
  test("a disk change an earlier finding used cannot serve the owner's choice", () => {
    const l = started();
    disk(l, C2);
    finding(l);
    l.ledger.recordOwnerAction({ action: "use-disk-version", target: P });
    finding(l, { rev: "R10" });
    assert.equal(l.explained("R10"), false);
  });

  // SP-361: the owner chooses "Use the disk version" for a restored old copy, named by its finding.
  /** R2 holds C2; the disk at P then receives C1 again, R1's bytes, and the server puts C2 back. */
  const restoredOldCopy = () => {
    const l = started();
    l.commit({ rev: "R2", hash: C2, origin: "device", op: "seeded", seed: true });
    disk(l, C1);
    l.ledger.recordPlainWrite(P);
    return l;
  };
  const useDisk = (l: Line, findingPath?: VaultPath) =>
    l.ledger.recordOwnerAction({
      action: "use-disk-version",
      target: "finding-1",
      ...(findingPath === undefined ? {} : { findingPath }),
    });
  test("a restored old copy put back is explained by the owner's choice of its finding", () => {
    const l = restoredOldCopy();
    useDisk(l, P);
    finding(l, { hash: C1 });
    assert.ok(l.explained("R9"));
  });
  test("with no owner action, a restored old copy put back is no finding", () => {
    const l = restoredOldCopy();
    finding(l, { hash: C1 });
    assert.equal(l.explained("R9"), false);
  });
  test("a finding the harness cannot place, or placed at another path, explains nothing", () => {
    const unplaced = restoredOldCopy();
    useDisk(unplaced);
    finding(unplaced, { hash: C1 });
    assert.equal(unplaced.explained("R9"), false);

    const elsewhere = restoredOldCopy();
    useDisk(elsewhere, Q);
    finding(elsewhere, { hash: C1 });
    assert.equal(elsewhere.explained("R9"), false);
  });
  test("the bytes must be on the disk record at the path when the owner acts", () => {
    const other = restoredOldCopy();
    useDisk(other, P);
    finding(other, { hash: C3 });
    assert.equal(other.explained("R9"), false);

    // C1 reached the disk only after the owner acted, and the server has written the path since.
    const later = started();
    disk(later, C3);
    useDisk(later, P);
    disk(later, C1);
    later.ledger.recordPlainWrite(P);
    finding(later, { hash: C1 });
    assert.equal(later.explained("R9"), false);
  });
  test("a changed file keeps the restored old copy as a conflict copy, chosen at F's path", () => {
    const chosen = restoredOldCopy();
    chosen.commit({ rev: "R3", hash: C3, origin: "device", op: "seeded-3", seed: true });
    useDisk(chosen, P);
    finding(chosen, { hash: C1, file: COPY, path: Q, kind: "conflict-copy", conflictCopyOf: F });
    assert.ok(chosen.explained("R9"));

    const unchosen = restoredOldCopy();
    unchosen.commit({ rev: "R3", hash: C3, origin: "device", op: "seeded-3", seed: true });
    finding(unchosen, { hash: C1, file: COPY, path: Q, kind: "conflict-copy", conflictCopyOf: F });
    assert.equal(unchosen.explained("R9"), false);
  });
});

describe("G9: which revision an acknowledgement may stand on (R3-C1)", () => {
  const ack = (l: Line, overrides: { revision?: string; outcome?: string; op?: string } = {}) =>
    l.ledger.recordAcknowledgement({
      device: A,
      operationId: op(overrides.op ?? "O-ack"),
      outcome: (overrides.outcome ?? "already-present") as never,
      epoch: E1,
      heldEpoch: E1,
      revision: rev(overrides.revision ?? "R1"),
      queuedHash: C1,
      revisionHash: C1,
      deviceVersionHash: null,
    }).binding;

  test("this operation's own revision", () => {
    const l = started();
    l.commit({ rev: "R2", hash: C2, op: "O-ack", origin: "device" });
    l.commit({ rev: "R3", hash: C3, origin: "device", op: "s3", seed: true });
    assert.equal(ack(l, { revision: "R2", outcome: "committed" }), "this-operation");
  });
  test("the file's current revision", () => {
    assert.equal(ack(started()), "current-revision");
  });
  test("an old revision no operation of this device committed", () => {
    const l = started();
    l.commit({ rev: "R2", hash: C2, origin: "device", op: "s2", seed: true });
    assert.equal(ack(l), null);
  });
  test("a revision the ledger never saw", () => {
    assert.equal(ack(started(), { revision: "R99" }), null);
  });
  test("a revision a rollback removed", () => {
    const l = started();
    l.commit({ rev: "R2", hash: C2, op: "O-ack", origin: "device" });
    l.ledger.recordRollback({
      removedRevisions: [rev("R2")],
      removedHashes: [],
      removedUndoPoints: [],
    });
    assert.equal(ack(l, { revision: "R2" }), null);
  });

  const offered = (fromQueuedOperation: boolean) => {
    const l = started();
    l.commit({ rev: "R2", hash: C2, origin: "device", op: "s2", seed: true });
    l.ledger.recordOperationSent({
      device: A,
      operationId: op("O-offer"),
      kind: "reconcile-offer",
      file: null,
      path: P,
      base: null,
      contentHash: C1,
      fromQueuedOperation,
    });
    return l;
  };
  test("matched-history may name an old revision for an offer not from the queue", () => {
    assert.equal(
      ack(offered(false), { op: "O-offer", outcome: "matched-history" }),
      "matched-history",
    );
  });
  test("an offer that came from a queued operation may not", () => {
    assert.equal(ack(offered(true), { op: "O-offer", outcome: "matched-history" }), null);
  });
  test("an edit may not, even answered matched-history", () => {
    const l = started();
    l.commit({ rev: "R2", hash: C2, origin: "device", op: "s2", seed: true });
    l.ledger.recordOperationSent({
      device: A,
      operationId: op("O-edit"),
      kind: "edit",
      file: F,
      path: null,
      base: rev("R1"),
      contentHash: C1,
    });
    assert.equal(ack(l, { op: "O-edit", outcome: "matched-history" }), null);
  });
  test("any other outcome may not", () => {
    assert.equal(ack(offered(false), { op: "O-offer", outcome: "already-present" }), null);
  });
});

describe("R3-M1: a path outcome counts only where its decision table has a row", () => {
  const decide = (kind: string, outcome: string, wire: string | null = null) => {
    const l = new GhostLedger();
    if (wire !== null) {
      l.recordOperationSent({
        device: A,
        operationId: op("O1"),
        kind: wire as never,
        file: F,
        path: P,
        base: null,
        contentHash: null,
      });
    }
    l.recordServerDecision({
      device: A,
      operationId: op("O1"),
      kind: kind as never,
      outcome: outcome as never,
      file: F,
      path: P,
      contentHash: C1,
      base: null,
      epoch: E1,
      holdId: null,
      revisions: [],
    });
    return l.log.causes.length;
  };

  test("collisions belong to creates, moves and folder moves", () => {
    for (const kind of ["create", "move", "folder-move"]) {
      assert.equal(decide(kind, "path-collision"), 1, kind);
    }
    for (const kind of ["edit", "merge", "delete", "conflict-copy", "reconcile-offer"]) {
      assert.equal(decide(kind, "path-collision"), 0, kind);
    }
  });
  test("rejections also belong to reconcile offers", () => {
    for (const kind of ["create", "move", "folder-move", "reconcile-offer"]) {
      assert.equal(decide(kind, "path-rejected"), 1, kind);
    }
    for (const kind of ["edit", "merge", "delete", "conflict-copy"]) {
      assert.equal(decide(kind, "path-rejected"), 0, kind);
    }
  });
  test("what crossed the wire decides, not what the record calls itself", () => {
    assert.equal(decide("create", "path-rejected", "edit"), 0);
    assert.equal(decide("edit", "path-rejected", "create"), 1);
  });
  test("not-representable applies to any operation", () => {
    assert.equal(decide("edit", "not-representable"), 1);
  });
});

describe("R3-C7: a seeded file the server does not hold is the user's work", () => {
  test("a file the server does not hold has a duty", () => {
    const l = new GhostLedger();
    l.recordSeedFile({ device: A, path: P, contentHash: C1 });
    assert.equal(l.versions(A).length, 1);
  });
  test("a file the server already holds at its path owes nothing", () => {
    const l = started();
    l.ledger.recordSeedFile({ device: A, path: P, contentHash: C1 });
    assert.equal(l.ledger.versions(A).length, 0);
  });
  test("different bytes at the same path have a duty", () => {
    const l = started();
    l.ledger.recordSeedFile({ device: A, path: P, contentHash: C2 });
    assert.equal(l.ledger.versions(A).length, 1);
  });
});

describe("R3-M3: each delete needs the user's own request", () => {
  const sendDelete = (l: GhostLedger, id = "O-del", device = A) =>
    l.recordOperationSent({
      device,
      operationId: op(id),
      kind: "delete",
      file: F,
      path: P,
      base: rev("R1"),
      contentHash: null,
    });
  const refused = (l: GhostLedger) =>
    l.identity.findings.filter((f) => f.clause === "G4:unrequested-delete").length;
  const seededOn = (device = A) => {
    const l = started();
    l.ledger.recordSeedFile({ device, path: P, contentHash: C1 });
    return l.ledger;
  };

  test("the user's delete on this device explains one delete", () => {
    const l = seededOn();
    l.recordUserDelete({ device: A, path: P, localHash: C1 });
    sendDelete(l);
    assert.equal(refused(l), 0);
    sendDelete(l, "O-second");
    assert.equal(refused(l), 1);
  });
  test("a user's delete on another device explains nothing here", () => {
    const l = seededOn();
    l.recordSeedFile({ device: B, path: P, contentHash: C1 });
    l.recordUserDelete({ device: B, path: P, localHash: C1 });
    sendDelete(l);
    assert.equal(refused(l), 1);
  });
  test("a delete sent before the user's explains nothing", () => {
    const l = seededOn();
    sendDelete(l);
    l.recordUserDelete({ device: A, path: P, localHash: C1 });
    assert.equal(refused(l), 1);
  });
  test("a move out of the synced set is a request too, and only that kind of move", () => {
    const out = seededOn();
    out.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: true });
    sendDelete(out);
    assert.equal(refused(out), 0);

    const inside = seededOn();
    inside.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    sendDelete(inside);
    assert.equal(refused(inside), 1);
  });
  test("a user's delete of another file explains nothing here", () => {
    const l = seededOn();
    l.recordSeedFile({ device: A, path: Q, contentHash: C2 });
    l.recordUserDelete({ device: A, path: Q, localHash: C2 });
    sendDelete(l);
    assert.equal(refused(l), 1);
  });
});

describe("evidence the vault double recorded", () => {
  test("a torn write is matched by device, path and bytes", () => {
    const l = new GhostLedger();
    l.recordTornWrite({ device: A, path: P, contentHash: C1 });
    assert.ok(l.tornWriteAt(A, P, C1));
    assert.equal(l.tornWriteAt(B, P, C1), false);
    assert.equal(l.tornWriteAt(A, Q, C1), false);
    assert.equal(l.tornWriteAt(A, P, C2), false);
  });
  test("a folder rule does not cover a sibling with the same prefix", () => {
    assert.ok(pathRuleCovers("a/", path("a/x.md")));
    assert.equal(pathRuleCovers("a/", path("ab/x.md")), false);
    assert.ok(pathRuleCovers("a.md", path("a.md")));
    assert.equal(pathRuleCovers("a.md", path("b.md")), false);
  });
});
