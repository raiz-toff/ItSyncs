/**
 * The ledger's own rules, one at a time, at the edges a mutation check found untested (R3-M11):
 * retention lawfulness (G6), cause lifetimes, sequence bounds (G8), crash discards, owner decisions
 * (G7) and the G9 evidence binders.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  ContentHash,
  FileId,
  JournalEntryKind,
  RevisionOrigin,
  RevisionRole,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import {
  type CommittedRevisionInput,
  type ExemptionCause,
  GhostLedger,
  type RetainedRevisionFact,
} from "#src/ghost/ledger.js";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  check,
  E1,
  F,
  file,
  h,
  hold,
  op,
  P,
  path,
  rev,
} from "./invariant-fixtures.js";

const G = file("G");
const COPY = file("COPY");
const Q = path("notes/b.md");
const R = path("notes/c.md");
const H1 = hold("H1");
const H2 = hold("H2");
const FLOOR = 100n as Seq;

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

/** A ledger driven commit by commit, as the kernel's doubles drive it. */
class Run {
  readonly ledger = new GhostLedger();
  #seq = 0n;

  revision(spec: Spec): CommittedRevisionInput {
    return {
      revisionId: rev(spec.rev),
      file: spec.file ?? F,
      ordinal: 1,
      contentHash: spec.hash ?? C1,
      path: spec.path ?? P,
      state: spec.state ?? "live",
      origin: spec.origin ?? "web",
      role: spec.role ?? "current",
      conflictCopyOf: spec.conflictCopyOf ?? null,
    };
  }

  /** One commit of these revisions. The first spec gives the commit's own fields. */
  commitAll(specs: readonly Spec[]) {
    const [first] = specs as [Spec];
    this.#seq = first.seq ?? this.#seq + 1n;
    const operationId = op(first.op ?? `O-${first.rev}`);
    if (first.seed === true) this.ledger.identity.seedOperation(operationId);
    return this.ledger.recordCommit({
      epoch: E1,
      seq: this.#seq as Seq,
      check: check(`c-${first.rev}`),
      kind: first.kind ?? "edit",
      operationId,
      revisions: specs.map((spec) => this.revision(spec)),
      plainChangePaths: [],
    });
  }

  commit(spec: Spec) {
    return this.commitAll([spec]);
  }

  seed(name: string, over: Partial<Spec> = {}) {
    return this.commit({ rev: name, kind: "create", origin: "device", seed: true, ...over });
  }

  explained(name: string): boolean {
    return this.ledger.identity.explanationOf(rev(name)) !== null;
  }

  findings(clause: string): number {
    return this.ledger.identity.findings.filter((f) => f.clause === clause).length;
  }

  heldDelete(target: FileId, holdId = H1, device = A) {
    return this.ledger.recordServerDecision({
      device,
      operationId: op(`O-held-${holdId}`),
      kind: "delete",
      outcome: "delete-held",
      file: target,
      path: P,
      contentHash: null,
      base: rev("R1"),
      epoch: E1,
      holdId,
      revisions: [],
    });
  }

  /** The device saved, read and so holds `hash` at P as a version of F, which the seed linked. */
  deviceHolds(hash: ContentHash) {
    this.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: hash,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    this.ledger.recordVaultRead({ device: A, path: P, contentHash: hash });
  }
}

/** A device seeded with F at P, and the server's seed commit R1 of it. F is linked to that file. */
function linked(): Run {
  const run = new Run();
  run.ledger.recordSeedFile({ device: A, path: P, contentHash: C1 });
  run.seed("R1");
  return run;
}

// Retention (G6)

const fact = (id: string, over: Partial<RetainedRevisionFact> = {}): RetainedRevisionFact => ({
  revisionId: rev(id),
  file: F,
  path: P,
  belowFloor: true,
  current: false,
  conflictCopy: false,
  heldDelete: false,
  pinned: false,
  undoPoint: false,
  ...over,
});

function lawful(
  run: Run,
  facts: readonly RetainedRevisionFact[] = [fact("R1")],
  contentHash: ContentHash = C1,
): boolean {
  return run.ledger.recordRetentionRemoval({ contentHash, revisions: facts }).lawful;
}

/** R1 holding C1, replaced by the seeded R2. Everything else allows removing R1. */
function retained(): Run {
  const run = new Run();
  run.seed("R1");
  run.seed("R2", { hash: C2, kind: "edit" });
  run.ledger.recordRetentionFloor(FLOOR);
  return run;
}

describe("G6: a removal is lawful only when the ledger's own records allow it", () => {
  test("a superseded revision below the floor, with nothing keeping it, may go", () => {
    assert.ok(lawful(retained()));
  });
  test("a removal that names no retained revision is not lawful", () => {
    assert.equal(lawful(retained(), []), false);
  });
  test("a revision the ledger never saw committed may not go", () => {
    assert.equal(lawful(retained(), [fact("R-UNKNOWN")]), false);
  });
  test("with no floor the harness set, nothing may go", () => {
    const run = new Run();
    run.seed("R1");
    run.seed("R2", { hash: C2, kind: "edit" });
    assert.equal(lawful(run), false);
  });
  test("a revision at the floor is not below it", () => {
    const at = new Run();
    at.seed("R1", { seq: 5n });
    at.seed("R2", { hash: C2, kind: "edit", seq: 6n });
    at.ledger.recordRetentionFloor(5n as Seq);
    assert.equal(lawful(at), false);

    const above = new Run();
    above.seed("R1", { seq: 5n });
    above.seed("R2", { hash: C2, kind: "edit", seq: 6n });
    above.ledger.recordRetentionFloor(4n as Seq);
    assert.equal(lawful(above), false);

    const below = new Run();
    below.seed("R1", { seq: 5n });
    below.seed("R2", { hash: C2, kind: "edit", seq: 6n });
    below.ledger.recordRetentionFloor(6n as Seq);
    assert.ok(lawful(below));
  });

  test("the ledger's own record of a conflict copy keeps it, whatever the store says", () => {
    const run = new Run();
    run.seed("R1");
    run.ledger.recordServerOriginChange({
      origin: "web",
      action: "edit",
      path: P,
      base: rev("R1"),
      contentHash: C2,
      toPath: null,
    });
    run.seed("R3", { hash: C3, kind: "edit", op: "seeded" });
    run.commit({
      rev: "RC",
      hash: C2,
      file: COPY,
      path: Q,
      kind: "conflict-copy",
      conflictCopyOf: F,
    });
    assert.ok(run.ledger.identity.isConflictCopyFile(COPY));
    run.seed("RC2", { hash: C4, file: COPY, path: Q, kind: "edit" });
    run.ledger.recordRetentionFloor(FLOOR);
    assert.equal(lawful(run, [fact("RC", { file: COPY, path: Q })], C2), false);
  });

  test("a pin keeps content for the window it was taken in and the next one", () => {
    const run = retained();
    run.ledger.recordPin(C1);
    assert.equal(lawful(run), false, "the window the pin was taken in");
    run.ledger.recordRetentionWindow();
    assert.equal(lawful(run), false, "the next window");
    run.ledger.recordRetentionWindow();
    assert.ok(lawful(run), "two windows have ended");
  });
  test("a pin on other content keeps nothing here", () => {
    const run = retained();
    run.ledger.recordPin(C3);
    assert.ok(lawful(run));
  });
  test("only a held answer to a confirmation pins the content (FR-138)", () => {
    const confirmed = (answer: "held" | "not-held") => {
      const run = retained();
      run.ledger.recordHeldConfirmation({
        device: A,
        contentHash: C1,
        epoch: E1,
        answer,
        pinnedUntilMs: 0,
      });
      return lawful(run);
    };
    assert.equal(confirmed("held"), false);
    assert.ok(confirmed("not-held"));
  });

  test("an unresolved held delete of the file keeps its revisions", () => {
    const run = retained();
    run.heldDelete(F);
    assert.equal(lawful(run), false);
  });
  test("a held delete of another file keeps nothing here", () => {
    const run = retained();
    run.heldDelete(G);
    assert.ok(lawful(run));
  });
  test("a held delete the owner resolved keeps nothing", () => {
    const run = retained();
    run.heldDelete(F);
    run.ledger.recordOwnerAction({ action: "accept-hold", target: H1 });
    run.ledger.recordHoldResolved(H1);
    assert.ok(lawful(run));
  });
  test("resolving another hold leaves this one keeping the file", () => {
    const run = retained();
    run.heldDelete(F);
    run.heldDelete(G, H2);
    run.ledger.recordOwnerAction({ action: "accept-hold", target: H2 });
    run.ledger.recordHoldResolved(H2);
    assert.equal(lawful(run), false);
  });

  test("an undo point that needs the revision keeps it until the owner deletes it", () => {
    const run = retained();
    run.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [rev("R1")] });
    assert.equal(lawful(run), false);
    run.ledger.recordOwnerAction({ action: "delete-undo-point", target: "U1" });
    run.ledger.recordUndoPointDeleted("U1");
    assert.ok(lawful(run));
  });
  test("deleting another undo point does not release this one", () => {
    const run = retained();
    run.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [rev("R1")] });
    run.ledger.recordUndoPointCreated({ undoPoint: "U2", neededRevisions: [rev("R2")] });
    run.ledger.recordOwnerAction({ action: "delete-undo-point", target: "U2" });
    run.ledger.recordUndoPointDeleted("U2");
    assert.equal(lawful(run), false);
  });
  test("an undo point that needs other revisions keeps nothing here", () => {
    const run = retained();
    run.ledger.recordUndoPointCreated({ undoPoint: "U2", neededRevisions: [rev("R2")] });
    assert.ok(lawful(run));
  });

  test("a merge supersedes only with the oracle's valid verdict on that merge", () => {
    const merged = (verdicts: readonly { revision: string; verdict: "valid" | "invalid" }[]) => {
      const run = linked();
      run.deviceHolds(C2);
      run.ledger.recordOperationSent({
        device: A,
        operationId: op("O-merge"),
        kind: "merge",
        file: F,
        path: P,
        base: rev("R1"),
        contentHash: C3,
        deviceVersionHash: C2,
      });
      run.commit({
        rev: "R2",
        op: "O-merge",
        hash: C3,
        kind: "merge",
        origin: "device",
        role: "merged",
      });
      assert.equal(run.ledger.identity.explanationOf(rev("R2")), "merge");
      for (const v of verdicts) {
        run.ledger.recordMergeVerdict({ revision: rev(v.revision), verdict: v.verdict });
      }
      run.ledger.recordRetentionFloor(FLOOR);
      return lawful(run);
    };
    assert.equal(merged([]), false, "no verdict");
    assert.ok(merged([{ revision: "R2", verdict: "valid" }]));
    assert.ok(
      merged([
        { revision: "R2", verdict: "valid" },
        { revision: "R-OTHER", verdict: "invalid" },
      ]),
      "another merge's verdict says nothing about this one",
    );
    assert.equal(merged([{ revision: "R-OTHER", verdict: "valid" }]), false);
  });

  test("an edit that revives a deleted file supersedes the delete, whatever its base", () => {
    const run = linked();
    run.seed("R1b", { hash: C4, kind: "edit" });
    run.seed("R2", { hash: C4, kind: "delete", state: "deleted" });
    run.deviceHolds(C2);
    run.ledger.recordOperationSent({
      device: A,
      operationId: op("O-edit"),
      kind: "edit",
      file: F,
      path: null,
      base: rev("R1"),
      contentHash: C2,
    });
    run.commit({ rev: "R3", op: "O-edit", hash: C2, kind: "edit", origin: "device" });
    assert.ok(run.explained("R3"));
    run.ledger.recordRetentionFloor(FLOOR);
    assert.ok(lawful(run, [fact("R1b"), fact("R2")], C4));
  });
});

// Owner decisions the harness issued (G7)

describe("G7: a hold or an undo point ends only by the owner decision that names it", () => {
  const resolved = (action: string, target: string) => {
    const run = new Run();
    run.ledger.recordOwnerAction({ action, target });
    run.ledger.recordHoldResolved(H1);
    return {
      resolutions: run.ledger.log.holdResolutions.length,
      reported: run.findings("G7:unissued-owner-action"),
    };
  };
  test("accepting or restoring this hold resolves it", () => {
    assert.deepEqual(resolved("accept-hold", H1), { resolutions: 1, reported: 0 });
    assert.deepEqual(resolved("restore-hold", H1), { resolutions: 1, reported: 0 });
  });
  test("accepting another hold does not", () => {
    assert.deepEqual(resolved("accept-hold", H2), { resolutions: 0, reported: 1 });
  });
  test("another kind of decision on this hold does not", () => {
    assert.deepEqual(resolved("decide-later", H1), { resolutions: 0, reported: 1 });
  });

  const deleted = (action: string, target: string) => {
    const run = new Run();
    run.ledger.recordOwnerAction({ action, target });
    run.ledger.recordUndoPointDeleted("U1");
    return {
      deletions: run.ledger.log.undoPointDeletions.length,
      reported: run.findings("G7:unissued-owner-action"),
    };
  };
  test("an undo point goes only by the owner's delete of that undo point", () => {
    assert.deepEqual(deleted("delete-undo-point", "U1"), { deletions: 1, reported: 0 });
    assert.deepEqual(deleted("delete-undo-point", "U2"), { deletions: 0, reported: 1 });
    assert.deepEqual(deleted("undo-vault-restore", "U1"), { deletions: 0, reported: 1 });
  });

  test("an accepted hold explains a delete only where the hold was decided", () => {
    const none = linked();
    none.ledger.recordOwnerAction({ action: "accept-hold", target: H1 });
    none.commit({ rev: "R2", kind: "delete", state: "deleted", origin: "device" });
    assert.equal(none.explained("R2"), false);

    const among = linked();
    among.ledger.recordServerDecision({
      device: B,
      operationId: op("O-other"),
      kind: "edit",
      outcome: "committed",
      file: G,
      path: Q,
      contentHash: C2,
      base: null,
      epoch: E1,
      holdId: null,
      revisions: [],
    });
    among.heldDelete(F);
    among.ledger.recordOwnerAction({ action: "accept-hold", target: H1 });
    among.commit({ rev: "R2", kind: "delete", state: "deleted", origin: "device" });
    assert.ok(among.explained("R2"), "other decisions on record change nothing");
  });
});

// Causes and their lifetimes

describe("a cause comes only from the decision that makes it", () => {
  const causes = (outcome: string, target: FileId | null, holdId: string | null) => {
    const run = new Run();
    run.ledger.recordServerDecision({
      device: A,
      operationId: op("O1"),
      kind: "delete",
      outcome: outcome as never,
      file: target,
      path: P,
      contentHash: null,
      base: null,
      epoch: E1,
      holdId: holdId as never,
      revisions: [],
    });
    return run.ledger.log.causes.length;
  };
  test("a held delete needs the file and the hold", () => {
    assert.equal(causes("delete-held", F, H1), 1);
    assert.equal(causes("delete-held", null, H1), 0);
    assert.equal(causes("delete-held", F, null), 0);
  });
  test("an acknowledging outcome is no cause, whatever it names", () => {
    assert.equal(causes("committed", F, H1), 0);
  });
});

describe("how long a cause stands", () => {
  const caused = (outcome: string, kind = "create"): { run: Run; cause: ExemptionCause } => {
    const run = new Run();
    run.ledger.recordServerDecision({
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
    const cause = run.ledger.log.causes.at(-1);
    assert.ok(cause !== undefined);
    return { run, cause };
  };
  const acknowledged = (
    run: Run,
    target: FileId | null,
    at: VaultPath,
    device = A,
    kind = "create",
    revisions: readonly string[] = [],
    outcome = "committed",
  ) =>
    run.ledger.recordServerDecision({
      device,
      operationId: op("O2"),
      kind: kind as never,
      outcome: outcome as never,
      file: target,
      path: at,
      contentHash: C2,
      base: null,
      epoch: E1,
      holdId: null,
      revisions: revisions.map((name) => rev(name)),
    });

  // Owner decision of 2026-11-22: only a fix of the path ends a refused path, the set the device
  // clears its blocked item for (`clearFixedRefusals`, FR-044, data-model 3.5).
  test("a path outcome ends only when this device's later delete, move or folder move of its file is acknowledged", () => {
    const cases: [string, (run: Run) => void, boolean][] = [
      ["another file at another path", (r) => acknowledged(r, G, Q), true],
      ["an acknowledged edit of its file", (r) => acknowledged(r, F, P, A, "edit"), true],
      ["an acknowledged edit naming another path", (r) => acknowledged(r, F, Q, A, "edit"), true],
      ["an acknowledged create of its file", (r) => acknowledged(r, F, Q), true],
      ["another file acknowledged at its path", (r) => acknowledged(r, G, P), true],
      ["another file's move", (r) => acknowledged(r, G, P, A, "move"), true],
      ["another device's delete of its file", (r) => acknowledged(r, F, P, B, "delete"), true],
      ["another device's move of its file", (r) => acknowledged(r, F, Q, B, "move"), true],
      [
        "a server revision of its file",
        (r) => r.commit({ rev: "R9", kind: "edit", origin: "web" }),
        true,
      ],
      [
        "a delete of its file that is held, not acknowledged",
        (r) => acknowledged(r, F, P, A, "delete", [], "delete-held"),
        true,
      ],
      [
        "a folder move that skipped its file",
        (r) => {
          r.commit({ rev: "R9", file: G, path: R, kind: "folder-move", origin: "device" });
          acknowledged(r, null, R, A, "folder-move", ["R9"]);
        },
        true,
      ],
      [
        "this device's acknowledged delete of its file",
        (r) => acknowledged(r, F, P, A, "delete"),
        false,
      ],
      [
        "this device's acknowledged move of its file",
        (r) => acknowledged(r, F, Q, A, "move"),
        false,
      ],
      [
        "this device's acknowledged folder move of its file",
        (r) => {
          r.commit({ rev: "R9", file: F, path: R, kind: "folder-move", origin: "device" });
          acknowledged(r, null, R, A, "folder-move", ["R9"]);
        },
        false,
      ],
    ];
    for (const [name, act, inForce] of cases) {
      const { run, cause } = caused("path-collision", "move");
      act(run);
      assert.equal(run.ledger.causeInForce(cause), inForce, name);
    }
  });

  test("a not-representable outcome ends by the same fixes, and not by an edit", () => {
    const edited = caused("not-representable", "move");
    acknowledged(edited.run, F, P, A, "edit");
    assert.ok(edited.run.ledger.causeInForce(edited.cause));
    const moved = caused("not-representable", "move");
    acknowledged(moved.run, F, Q, A, "move");
    assert.equal(moved.run.ledger.causeInForce(moved.cause), false);
  });

  test("a refused path that names no file ends when a later decision acknowledges its path", () => {
    const fileless = () => {
      const run = new Run();
      run.ledger.recordServerDecision({
        device: A,
        operationId: op("O1"),
        kind: "create",
        outcome: "path-collision",
        file: null,
        path: P,
        contentHash: C1,
        base: null,
        epoch: E1,
        holdId: null,
        revisions: [],
      });
      const cause = run.ledger.log.causes.at(-1);
      assert.ok(cause !== undefined);
      return { run, cause };
    };
    const other = fileless();
    acknowledged(other.run, G, Q);
    assert.ok(other.run.ledger.causeInForce(other.cause), "another path");
    const elsewhere = fileless();
    acknowledged(elsewhere.run, G, P, B);
    assert.ok(elsewhere.run.ledger.causeInForce(elsewhere.cause), "another device at its path");
    const samePath = fileless();
    acknowledged(samePath.run, G, P);
    assert.equal(samePath.run.ledger.causeInForce(samePath.cause), false);
  });

  const saved = (run: Run, device: string, at: VaultPath, contentHash: ContentHash) =>
    run.ledger.recordUserSave({
      device,
      path: at,
      contentHash,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  test("held-local ends only with a new save of other bytes, or a delete, at its path there", () => {
    const heldLocal = () => caused("held-local", "edit");
    const cases: [string, (run: Run) => void, boolean][] = [
      ["other bytes on another device at another path", (r) => saved(r, B, Q, C2), true],
      ["other bytes on this device at another path", (r) => saved(r, A, Q, C2), true],
      ["the same bytes again at its path", (r) => saved(r, A, P, C1), true],
      ["other bytes on another device at its path", (r) => saved(r, B, P, C2), true],
      ["other bytes on this device at its path", (r) => saved(r, A, P, C2), false],
      [
        "a delete on another device at another path",
        (r) => r.ledger.recordUserDelete({ device: B, path: Q, localHash: null }),
        true,
      ],
      [
        "a delete on another device at its path",
        (r) => r.ledger.recordUserDelete({ device: B, path: P, localHash: null }),
        true,
      ],
      [
        "a delete on this device at another path",
        (r) => r.ledger.recordUserDelete({ device: A, path: Q, localHash: null }),
        true,
      ],
      [
        "a delete on this device at its path",
        (r) => r.ledger.recordUserDelete({ device: A, path: P, localHash: null }),
        false,
      ],
    ];
    for (const [name, act, inForce] of cases) {
      const { run, cause } = heldLocal();
      act(run);
      assert.equal(run.ledger.causeInForce(cause), inForce, name);
    }
  });

  test("a scripted disappearance ends with this device's download-again of that file", () => {
    const cases: [string, string, FileId, boolean][] = [
      ["another device's choice", B, F, true],
      ["a choice of another file", A, G, true],
      ["this device's choice of the file", A, F, false],
    ];
    for (const [name, device, target, inForce] of cases) {
      const run = new Run();
      const cause = run.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
      run.ledger.recordDownloadAgainChoice({ device, file: target });
      assert.equal(run.ledger.causeInForce(cause), inForce, name);
    }
  });

  test("a verification failure ends with any later commit that touches the file", () => {
    const run = new Run();
    const cause = run.ledger.recordVerificationFailure({ device: A, path: P, file: F });
    run.commitAll([
      { rev: "G1", file: G, path: Q, hash: C2, kind: "create", origin: "device", seed: true },
      { rev: "R1", file: F, hash: C1 },
    ]);
    assert.equal(run.ledger.causeInForce(cause), false);

    const elsewhere = new Run();
    const standing = elsewhere.ledger.recordVerificationFailure({ device: A, path: P, file: F });
    elsewhere.seed("G1", { file: G, path: Q, hash: C2 });
    assert.ok(elsewhere.ledger.causeInForce(standing));
  });
});

// Sequences (G8)

describe("G8: the sequence bounds start from the latest commit at the explained head", () => {
  const BIG = 1n << 32n;
  test("a seed at the head again restarts the count of server starts", () => {
    const run = new Run();
    run.seed("R1", { seq: 5n });
    run.ledger.recordServerStart();
    run.seed("R2", { seq: 5n, kind: "edit" });
    assert.equal(run.ledger.nextSequenceAtLeast(), 6n);
  });
  test("a commit at the head again restarts the count of server starts", () => {
    const run = new Run();
    run.seed("R1", { seq: 5n });
    run.ledger.recordServerStart();
    run.commit({ rev: "R2", seq: 5n });
    assert.equal(run.ledger.nextSequenceAtLeast(), 6n);
    run.commit({ rev: "R3", seq: 6n + BIG });
    assert.equal(run.findings("G8:sequence-jump"), 1);
  });
  test("each server start since the head adds the smallest gap to the lower bound", () => {
    const run = new Run();
    run.seed("R1", { seq: 5n });
    run.ledger.recordServerStart();
    run.ledger.recordServerStart();
    assert.equal(run.ledger.nextSequenceAtLeast(), 6n + 2n * BIG);
  });

  /** A start, then a rollback, with or without an unrelated record between them. */
  const rolledBack = (between: boolean, after: boolean): Run => {
    const run = new Run();
    run.seed("R1", { seq: 5n });
    run.ledger.recordServerStart();
    if (between) run.ledger.recordPartialTransfer(C4);
    run.ledger.recordRollback({ removedRevisions: [], removedHashes: [], removedUndoPoints: [] });
    if (after) run.ledger.recordServerStart();
    return run;
  };
  test("a rollback judges a start before it the same, whatever lies between them", () => {
    assert.equal(
      rolledBack(false, false).ledger.nextSequenceAtLeast(),
      rolledBack(true, false).ledger.nextSequenceAtLeast(),
    );
    const jumped = (between: boolean): number => {
      const run = rolledBack(between, false);
      run.commit({ rev: "R2", seq: 6n + BIG });
      return run.findings("G8:sequence-jump");
    };
    assert.equal(jumped(false), jumped(true));
  });
  test("a start after the rollback counts", () => {
    assert.equal(rolledBack(false, true).ledger.nextSequenceAtLeast(), 6n + BIG);
    const run = rolledBack(false, true);
    run.commit({ rev: "R2", seq: 6n + BIG });
    assert.equal(run.findings("G8:sequence-jump"), 0);
  });

  test("a sequence-exhausted hold began with the first of an unbroken run of such holds", () => {
    const run = new Run();
    run.ledger.recordSyncHold("other");
    run.ledger.recordSyncHold("sequence-exhausted");
    run.ledger.recordSyncHold("sequence-exhausted");
    const holds = run.ledger.log.syncHolds;
    assert.equal(run.ledger.sequenceHoldSince(), holds[1]?.at);

    const first = new Run();
    first.ledger.recordSyncHold("sequence-exhausted");
    first.ledger.recordSyncHold("sequence-exhausted");
    assert.equal(first.ledger.sequenceHoldSince(), first.ledger.log.syncHolds[0]?.at);
  });
});

// Crashes

describe("a crash discards exactly the versions whose recording had not committed", () => {
  const saveAndRead = (run: Run, at: VaultPath, contentHash: ContentHash) => {
    const save = run.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    run.ledger.recordVaultRead({ device: A, path: at, contentHash });
    return save;
  };
  const record = (run: Run, contentHash: ContentHash, at: VaultPath, id = "O-q") =>
    run.ledger.recordEditRecorded({
      device: A,
      operationId: op(id),
      contentHash,
      target: { path: at },
    });
  const discarded = (run: Run) => {
    run.ledger.recordDeviceCrash({ device: A });
    return run.ledger.log.crashes.at(-1)?.discardedVersions;
  };

  test("a recorded version survives", () => {
    const run = new Run();
    saveAndRead(run, P, C1);
    record(run, C1, P);
    assert.equal(run.ledger.log.editsRecorded.at(-1)?.version !== null, true);
    assert.deepEqual(discarded(run), []);
  });
  test("a recording that holds no version records nothing", () => {
    const run = new Run();
    const save = saveAndRead(run, P, C1);
    record(run, h("never-read"), P);
    assert.equal(run.ledger.log.editsRecorded.at(-1)?.version, null);
    assert.deepEqual(discarded(run), [save.version]);
  });
  test("a recording of another file's version records nothing here", () => {
    const run = new Run();
    const save = saveAndRead(run, P, C1);
    saveAndRead(run, Q, C2);
    record(run, C2, Q);
    assert.deepEqual(discarded(run), [save.version]);
  });
});

// G9 evidence binders

describe("G9: evidence binds where and when the change happened", () => {
  test("an undo's conflict copy holds what the file held before the undo, not what it brings", () => {
    const undone = (copyHash: ContentHash) => {
      const run = new Run();
      run.seed("R1");
      run.seed("R2", { hash: C2, kind: "edit" });
      run.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [rev("R1")] });
      run.ledger.recordOwnerAction({ action: "undo-vault-restore", target: "U1" });
      run.commitAll([
        { rev: "R9", hash: copyHash, kind: "conflict-copy", origin: "restore" },
        {
          rev: "RC",
          hash: copyHash,
          file: COPY,
          path: Q,
          origin: "restore",
          conflictCopyOf: F,
        },
      ]);
      return run.explained("RC");
    };
    assert.ok(undone(C2), "the file's content before the undo");
    assert.equal(undone(C3), false, "content only the undo's own commit holds");
  });

  test("a web move from an older base is explained: a move overwrites no content", () => {
    const run = new Run();
    run.seed("R1");
    run.ledger.recordServerOriginChange({
      origin: "web",
      action: "move",
      path: P,
      base: rev("R1"),
      contentHash: null,
      toPath: Q,
    });
    run.seed("R3", { hash: C3, kind: "edit", op: "seeded" });
    run.commit({ rev: "R2", hash: C3, path: Q, kind: "move" });
    assert.ok(run.explained("R2"));
  });

  test("a disk finding on an existing file is judged at that file's own path", () => {
    const run = new Run();
    run.seed("R1");
    run.seed("G1", { hash: C3, file: G, path: Q });
    run.ledger.recordDiskMutation({ path: P, disk: { kind: "file", contentHash: C2 } });
    run.commit({
      rev: "R9",
      hash: C2,
      kind: "conflict-copy",
      origin: "server-disk",
      conflictCopyOf: G,
    });
    assert.ok(run.explained("R9"));
  });

  test("a move the user made elsewhere, or of another file, explains no move here", () => {
    const sent = (userMoves: readonly { from: VaultPath; to: VaultPath }[]) => {
      const run = linked();
      run.ledger.recordSeedFile({ device: A, path: R, contentHash: C3 });
      for (const move of userMoves) {
        run.ledger.recordUserMove({
          device: A,
          fromPath: move.from,
          toPath: move.to,
          leavesSyncedSet: false,
        });
      }
      run.ledger.recordOperationSent({
        device: A,
        operationId: op("O-move"),
        kind: "move",
        file: F,
        path: Q,
        base: rev("R1"),
        contentHash: null,
      });
      return run.findings("G4:no-provenance");
    };
    assert.equal(sent([{ from: P, to: Q }]), 0);
    assert.equal(sent([{ from: P, to: path("notes/d.md") }]), 1, "this file, elsewhere");
    assert.equal(sent([{ from: R, to: Q }]), 1, "another file, here");
  });

  test("a torn write is found among several", () => {
    const run = new Run();
    run.ledger.recordTornWrite({ device: A, path: P, contentHash: C1 });
    run.ledger.recordTornWrite({ device: B, path: Q, contentHash: C2 });
    assert.ok(run.ledger.tornWriteAt(A, P, C1));
    assert.ok(run.ledger.tornWriteAt(B, Q, C2));
  });

  test("an epoch is in force from its own record on", () => {
    const run = new Run();
    run.ledger.recordEpoch(E1);
    const at = run.ledger.log.epochs[0]?.at;
    assert.ok(at !== undefined);
    assert.equal(run.ledger.epochAt(at), E1);
    assert.equal(run.ledger.epochAt(at - 1), null);
  });
});
