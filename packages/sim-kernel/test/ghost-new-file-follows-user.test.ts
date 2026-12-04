/**
 * What follows an accepted new server file (seeds 402 and 763). When the ledger accepts a new
 * server file G as started from the user's own local file on a device (a create or a reconcile
 * offer accepted under one of the rules of `#explainNewFile`), that local file continues as G on
 * that device from then on, also when the user moved it on from G's path before the server
 * committed G: the device records that move against the queued create or the offered file, and
 * sends it, and the saves queued behind it, for G.
 *
 * The rule changes nothing about which creates and offers are accepted. It follows the user's own
 * moves of that one local file from G's path, and only when the file still lay at G's path when
 * the device took it up for the operation: when it queued the create, or sent the offer. Still
 * reported: a move of G to a path the user never moved that local file to, a move sent for G when
 * the user moved a different local file, another device's save sent as an edit of G, anything at
 * all for a create that was not accepted, and a move sent for G when the user moved the file on
 * before the offer was sent (the device took that move as the old file's), whether the old server
 * file is live or gone.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  ContentHash,
  DeviceId,
  FileId,
  JournalEntryKind,
  RevisionId,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import { GhostLedger, type LedgerOperationKind } from "#src/ghost/ledger.js";
import { A, B, check, E1, F, file, h, op, P, path, rev } from "./invariant-fixtures.js";

const G = file("G");
const R = path("notes/r.md");
const X = path("notes/x.md");
const Z = path("notes/z.md");
const OTHER = path("notes/other.md");
const AWAY = path("archive/a.md");
const C1 = h("one");
const C2 = h("two");
const C3 = h("three");
const C4 = h("four");

interface Revision {
  readonly rev: string;
  readonly file?: FileId;
  readonly hash?: ContentHash;
  readonly path?: VaultPath;
  readonly state?: "live" | "deleted";
}

/** A ledger driven one record at a time, as the kernel's observers would. */
class Run {
  readonly ledger = new GhostLedger();
  readonly id = this.ledger.identity;
  #seq = 0n;

  commit(
    operation: string,
    revisions: readonly Revision[],
    options: { readonly kind?: JournalEntryKind; readonly seed?: boolean } = {},
  ) {
    this.#seq += 1n;
    if (options.seed === true) this.id.seedOperation(op(operation));
    return this.ledger.recordCommit({
      epoch: E1,
      seq: this.#seq as Seq,
      check: check(`c-${operation}`),
      kind: options.kind ?? "edit",
      operationId: op(operation),
      revisions: revisions.map((revision, index) => ({
        revisionId: rev(revision.rev),
        file: revision.file ?? F,
        ordinal: index + 1,
        contentHash: revision.hash ?? C1,
        path: revision.path ?? P,
        state: revision.state ?? "live",
        origin: "device" as const,
        role: "current" as const,
        conflictCopyOf: null,
      })),
      plainChangePaths: [],
    });
  }

  save(device: DeviceId, at: VaultPath, hash: ContentHash) {
    const saved = this.ledger.recordUserSave({
      device,
      path: at,
      contentHash: hash,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    this.ledger.recordVaultRead({ device, path: at, contentHash: hash });
    return saved;
  }

  read(device: DeviceId, at: VaultPath, hash: ContentHash) {
    return this.ledger.recordVaultRead({ device, path: at, contentHash: hash });
  }

  userMove(device: DeviceId, from: VaultPath, to: VaultPath) {
    return this.ledger.recordUserMove({
      device,
      fromPath: from,
      toPath: to,
      leavesSyncedSet: false,
    });
  }

  send(
    device: DeviceId,
    operation: string,
    kind: LedgerOperationKind,
    fields: {
      readonly file?: FileId | null;
      readonly path?: VaultPath | null;
      readonly base?: RevisionId | null;
      readonly contentHash?: ContentHash | null;
      readonly fromQueuedOperation?: boolean;
      readonly members?: readonly { readonly file: FileId; readonly toPath: VaultPath }[];
    },
  ) {
    return this.ledger.recordOperationSent({
      device,
      operationId: op(operation),
      kind,
      file: fields.file ?? null,
      path: fields.path ?? null,
      base: fields.base ?? null,
      contentHash: fields.contentHash ?? null,
      deviceVersionHash: null,
      members: fields.members ?? [],
      ...(fields.fromQueuedOperation === true ? { fromQueuedOperation: true } : {}),
    });
  }

  /** The device queued a create of the bytes it read at this path. */
  queueCreate(device: DeviceId, operation: string, at: VaultPath, hash: ContentHash) {
    this.ledger.recordEditRecorded({
      device,
      operationId: op(operation),
      contentHash: hash,
      target: { path: at },
    });
  }

  /** The device queued an edit behind its own queued operation `behind`. */
  queueBehind(device: DeviceId, operation: string, behind: string, hash: ContentHash) {
    this.ledger.recordEditRecorded({
      device,
      operationId: op(operation),
      contentHash: hash,
      target: { queued: op(behind) },
    });
  }

  moveG(device: DeviceId, to: VaultPath, operation = "OM") {
    return this.send(device, operation, "move", { file: G, path: to, base: rev("G1") });
  }

  editG(device: DeviceId, hash: ContentHash, operation = "OE") {
    return this.send(device, operation, "edit", { file: G, base: rev("G1"), contentHash: hash });
  }

  clauses(): string[] {
    return this.id.findings.map((finding) => finding.clause);
  }

  explained(revision: string): boolean {
    return this.id.explanationOf(rev(revision)) !== null;
  }
}

/** F, created by A at P with C1, is on the server. */
function created() {
  const run = new Run();
  const saved = run.save(A, P, C1);
  run.send(A, "O1", "create", { path: P, contentHash: C1 });
  run.commit("O1", [{ rev: "R1" }], { kind: "create" });
  return { run, saved };
}

describe("decision AD: the file the user moved on before its create was committed (seed 402)", () => {
  /**
   * F is deleted remotely while A's user moves the local file, unchanged, from P to R and on to X.
   * The device records a create at R and the move of that queued create to X.
   */
  const movedOn = () => {
    const { run, saved } = created();
    run.commit("O-delete", [{ rev: "R2", state: "deleted" }], { kind: "delete", seed: true });
    run.userMove(A, P, R);
    run.read(A, R, C1);
    run.queueCreate(A, "O2", R, C1);
    run.userMove(A, R, X);
    run.ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("O2")],
      kind: "move",
    });
    return { run, saved };
  };
  const committed = () => {
    const made = movedOn();
    made.run.send(A, "O2", "create", { path: R, contentHash: C1 });
    made.run.commit("O2", [{ rev: "G1", file: G, path: R }], { kind: "create" });
    assert.ok(made.run.explained("G1"), "the create is accepted, as before");
    return made;
  };

  test("the move of the new file to where the user moved the local file traces to the user", () => {
    const { run, saved } = committed();
    run.moveG(A, X);
    assert.deepEqual(run.clauses(), []);
    assert.ok(run.id.familyOf(saved.logical).has(G), "G is in the old file's family");
    assert.notEqual(run.id.linkOf(G), run.id.linkOf(F), "G3 stays one-to-one");
    assert.equal(run.id.occupant(A, X)?.logical, run.id.linkOf(G), "the file at X is G's");
  });

  test("the user's next save of that local file is an edit of the new file", () => {
    const { run } = committed();
    run.moveG(A, X);
    run.save(A, X, C3);
    run.editG(A, C3);
    assert.deepEqual(run.clauses(), []);
  });

  test("the user's next move of that local file is a move of the new file", () => {
    const { run } = committed();
    run.userMove(A, X, Z);
    run.moveG(A, Z);
    assert.deepEqual(run.clauses(), []);
  });

  test("a save queued behind the create before it was committed is an edit of the new file", () => {
    const { run } = movedOn();
    run.send(A, "O2", "create", { path: R, contentHash: C1 });
    run.save(A, X, C3);
    run.queueBehind(A, "OE", "O2", C3);
    run.commit("O2", [{ rev: "G1", file: G, path: R }], { kind: "create" });
    run.editG(A, C3);
    assert.deepEqual(run.clauses(), []);
  });

  test("the move stays taken in at the device's next crash, so the file at X stays the new file", () => {
    const { run } = committed();
    run.ledger.judgeUnobserved(A);
    run.moveG(A, X);
    assert.deepEqual(run.clauses(), []);
    assert.equal(run.id.occupant(A, X)?.logical, run.id.linkOf(G));
  });

  test("still reported: a move of the new file to a path the user never moved that file to", () => {
    const { run } = committed();
    run.moveG(A, Z);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });

  test("still reported: a move of the new file back to where the old file once was", () => {
    const { run } = committed();
    run.moveG(A, P);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });

  test("still reported: a move sent for the new file when the user moved a different local file", () => {
    const { run } = committed();
    run.save(A, OTHER, C4);
    run.userMove(A, OTHER, Z);
    run.moveG(A, Z);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });

  test("still reported: another device's save sent as an edit of the new file", () => {
    const { run } = committed();
    run.save(B, P, C4);
    run.editG(B, C4);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });

  test("still reported: another device sends the move of the new file", () => {
    const { run } = committed();
    run.moveG(B, X);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });

  test("still reported: this device's later save sent as an edit of the old server file", () => {
    const { run } = committed();
    run.save(A, X, C3);
    run.send(A, "OE", "edit", { file: F, base: rev("R1"), contentHash: C3 });
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });

  test("still reported: a save of another local file sent as an edit of the new file", () => {
    const { run } = committed();
    run.save(A, OTHER, C4);
    run.editG(A, C4);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });

  test("a create that is not accepted is still not accepted, and nothing is linked", () => {
    const { run, saved } = movedOn();
    run.send(A, "O2", "create", { path: Z, contentHash: C1 });
    run.commit("O2", [{ rev: "G1", file: G, path: Z }], { kind: "create" });
    assert.equal(run.explained("G1"), false);
    assert.equal(run.id.familyOf(saved.logical).has(G), false);
    assert.equal(run.id.occupant(A, X)?.logical, saved.logical, "the user's file is unchanged");
    run.moveG(A, X);
    assert.ok(run.clauses().includes("G3:unknown-target"));
  });

  test("the user deleted the moved file and saved another there: nothing follows", () => {
    const { run, saved } = movedOn();
    run.ledger.recordUserDelete({ device: A, path: X, localHash: C1 });
    const other = run.save(A, X, C4);
    run.send(A, "O2", "create", { path: R, contentHash: C1 });
    run.commit("O2", [{ rev: "G1", file: G, path: R }], { kind: "create" });
    assert.equal(run.explained("G1"), false, "decision AD does not cover a file the user deleted");
    assert.equal(run.id.familyOf(saved.logical).has(G), false);
    assert.equal(run.id.occupant(A, X)?.logical, other.logical);
  });
});

describe("Table K row 7: the offered file the user moved after the offer was sent (seed 763)", () => {
  /**
   * Another device moved F away on the server (or deleted it). A offers its local file at P in a
   * reconcile, the user then moves that file to R, and the offer commits as new server file G at P.
   */
  const offeredThenMoved = (old: "moved-away" | "deleted" | "in-place" = "moved-away") => {
    const { run, saved } = created();
    run.save(A, P, C2);
    if (old === "moved-away") {
      run.commit("OA", [{ rev: "RM", path: AWAY }], { kind: "move", seed: true });
    }
    if (old === "deleted") {
      run.commit("OA", [{ rev: "RM", state: "deleted" }], { kind: "delete", seed: true });
    }
    run.send(A, "OF", "reconcile-offer", { path: P, contentHash: C2 });
    run.userMove(A, P, R);
    run.commit("OF", [{ rev: "G1", file: G, hash: C2 }], { kind: "create" });
    assert.ok(run.explained("G1"), "the offer is accepted, as before");
    return { run, saved };
  };
  /** The device took the rename in once the offer's result had bound G: it queued G's move. */
  const moveQueued = (run: Run) =>
    run.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });

  test("the move of the new file to where the user moved the offered file traces to the user", () => {
    const { run, saved } = offeredThenMoved();
    moveQueued(run);
    run.moveG(A, R);
    assert.deepEqual(run.clauses(), []);
    assert.ok(run.id.familyOf(saved.logical).has(G));
    assert.notEqual(run.id.linkOf(G), run.id.linkOf(F), "G3 stays one-to-one");
  });

  test("the same when the old server file is deleted", () => {
    const { run } = offeredThenMoved("deleted");
    moveQueued(run);
    run.moveG(A, R);
    assert.deepEqual(run.clauses(), []);
  });

  test("the move stays the new file's when the device crashes after queueing it", () => {
    const { run } = offeredThenMoved();
    moveQueued(run);
    run.ledger.judgeUnobserved(A);
    run.moveG(A, R);
    assert.deepEqual(run.clauses(), []);
    assert.equal(run.id.occupant(A, R)?.logical, run.id.linkOf(G));
  });

  test("the user's later save of the moved file is an edit of the new file", () => {
    const { run } = offeredThenMoved();
    run.save(A, R, C3);
    run.editG(A, C3);
    assert.deepEqual(run.clauses(), []);
  });

  test("a move the device never took in moves nothing: its move of the new file is reported", () => {
    const { run } = offeredThenMoved();
    run.ledger.judgeUnobserved(A);
    run.moveG(A, R);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
    assert.notEqual(run.id.occupant(A, R)?.logical, run.id.linkOf(G), "decision F: a new file");
  });

  test("still reported: a move of the new file to a path the user never moved the file to", () => {
    const { run } = offeredThenMoved();
    run.moveG(A, X);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });

  test("still reported: a move sent for the new file when the user moved a different local file", () => {
    const { run } = offeredThenMoved();
    run.save(A, OTHER, C4);
    run.userMove(A, OTHER, Z);
    run.moveG(A, Z);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });

  test("still reported: another device's save of the old file sent as an edit of the new file", () => {
    const { run } = offeredThenMoved();
    run.save(B, AWAY, C4);
    run.editG(B, C4);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });

  test("a folder move that names the new file where the user's folder move took the offered file (seed 913)", () => {
    const { run } = offeredThenMoved();
    run.send(A, "OM", "folder-move", { members: [{ file: G, toPath: R }] });
    assert.deepEqual(run.clauses(), []);
  });

  test("still reported: a folder move that takes the new file where the user never moved the file", () => {
    const { run } = offeredThenMoved();
    run.send(A, "OM", "folder-move", { members: [{ file: G, toPath: X }] });
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });

  test("a file the user moved out of the synced set and back in is not followed (FR-045)", () => {
    const { run, saved } = created();
    run.save(A, P, C2);
    run.commit("OA", [{ rev: "RM", path: AWAY }], { kind: "move", seed: true });
    run.send(A, "OF", "reconcile-offer", { path: P, contentHash: C2 });
    run.ledger.recordUserMove({ device: A, fromPath: P, toPath: Z, leavesSyncedSet: true });
    run.userMove(A, Z, R);
    run.commit("OF", [{ rev: "G1", file: G, hash: C2 }], { kind: "create" });
    assert.ok(run.explained("G1"), "the offer is accepted, as before");
    assert.equal(run.id.occupant(A, R)?.logical, saved.logical, "the file is not the new file's");
    run.moveG(A, R);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });

  test("unchanged: with the old server file still at that path, nothing follows the user's move", () => {
    const { run, saved } = offeredThenMoved("in-place");
    assert.equal(run.id.occupant(A, R)?.logical, saved.logical, "the moved file is the old file");
    run.send(A, "OM", "move", { file: F, path: R, base: rev("R1") });
    assert.deepEqual(run.clauses(), []);
    run.moveG(A, R, "OM2");
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });

  test("an offer that is not accepted is still not accepted, and nothing is linked", () => {
    const { run, saved } = created();
    run.commit("OA", [{ rev: "RM", path: AWAY }], { kind: "move", seed: true });
    run.userMove(A, P, R);
    run.send(A, "OF", "reconcile-offer", { path: P, contentHash: C1 });
    run.commit("OF", [{ rev: "G1", file: G }], { kind: "create" });
    assert.equal(run.explained("G1"), false);
    assert.equal(run.id.familyOf(saved.logical).has(G), false);
    assert.equal(run.id.occupant(A, R)?.logical, saved.logical);
  });
});

describe("seed 3101: the offered file the user moved away and back after the offer was sent", () => {
  /**
   * Another device moved F away on the server. A offers its local file at P in a reconcile, and
   * the offer commits as new server file G at P. The user moved that file to R and back to P, after
   * the offer was sent or before it. The device kept the renames it saw during the reconcile and
   * recorded them, once the offer's result had bound G, as G's moves: there and back.
   */
  const thereAndBack = (when: "after-offer" | "before-offer" | "never") => {
    const { run, saved } = created();
    run.save(A, P, C2);
    run.commit("OA", [{ rev: "RM", path: AWAY }], { kind: "move", seed: true });
    const moves = () => {
      run.userMove(A, P, R);
      run.userMove(A, R, P);
    };
    if (when === "before-offer") moves();
    run.send(A, "OF", "reconcile-offer", { path: P, contentHash: C2 });
    if (when === "after-offer") moves();
    run.commit("OF", [{ rev: "G1", file: G, hash: C2 }], { kind: "create" });
    assert.ok(run.explained("G1"), "the offer is accepted, as before");
    run.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
    run.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
    return { run, saved };
  };

  test("both moves of the new file trace to the user's moves of the offered file", () => {
    const { run } = thereAndBack("after-offer");
    run.moveG(A, R, "OM1");
    run.moveG(A, P, "OM2");
    assert.deepEqual(run.clauses(), []);
    assert.equal(run.id.occupant(A, P)?.logical, run.id.linkOf(G), "the file at P is G's");
  });

  test("the user's later save of that file is an edit of the new file", () => {
    const { run } = thereAndBack("after-offer");
    run.moveG(A, R, "OM1");
    run.moveG(A, P, "OM2");
    run.save(A, P, C3);
    run.editG(A, C3);
    assert.deepEqual(run.clauses(), []);
  });

  test("still reported: a move of the new file to a path the user never moved the file to", () => {
    const { run } = thereAndBack("after-offer");
    run.moveG(A, Z);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });

  test("still reported: the user moved the file there and back before the offer was sent", () => {
    const { run } = thereAndBack("before-offer");
    run.moveG(A, R, "OM1");
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });

  test("still reported: the user never moved the file", () => {
    const { run } = thereAndBack("never");
    run.moveG(A, R, "OM1");
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });
});

describe("FR-068: a queued file the user moved on before its offer was sent", () => {
  /**
   * A queued an edit of F and the user's move of F from P to R, and the user moved the file on to
   * X, which the device took as F's move. A cold-start reconcile then offers the queued bytes at R
   * and the server commits them as new file G there, beside F.
   */
  const offeredBehind = (old: "live" | "deleted" = "live") => {
    const { run, saved } = created();
    run.save(A, P, C2);
    run.userMove(A, P, R);
    run.userMove(A, R, X);
    if (old === "deleted") {
      run.commit("OA", [{ rev: "RM", state: "deleted" }], { kind: "delete", seed: true });
    }
    run.send(A, "OF", "reconcile-offer", { path: R, contentHash: C2, fromQueuedOperation: true });
    run.commit("OF", [{ rev: "G1", file: G, path: R, hash: C2 }], { kind: "create" });
    assert.ok(run.explained("G1"), "the offer is accepted, as before");
    return { run, saved };
  };

  test("unchanged: the user's file is still the old file where the user moved it", () => {
    const { run, saved } = offeredBehind();
    assert.equal(run.id.occupant(A, X)?.logical, saved.logical);
    run.send(A, "OM", "move", { file: F, path: X, base: rev("R1") });
    assert.deepEqual(run.clauses(), []);
  });

  test("still reported: that move sent for the new file", () => {
    const { run } = offeredBehind();
    run.moveG(A, X);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });

  test("the same with the old server file gone: the move the device took before the offer stays the old file's (seed 347)", () => {
    const { run, saved } = offeredBehind("deleted");
    assert.equal(run.id.occupant(A, X)?.logical, saved.logical);
    run.send(A, "OM", "move", { file: F, path: X, base: rev("R1") });
    assert.deepEqual(run.clauses(), []);
    run.moveG(A, X, "OM2");
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });
});

describe("FR-074: a save queued behind the kept file's create (the file still at the path)", () => {
  /** F is deleted on the server while A keeps the file, which the user changes: a create at P. */
  const keptAfterDelete = () => {
    const { run, saved } = created();
    run.commit("O-delete", [{ rev: "R2", state: "deleted" }], { kind: "delete", seed: true });
    run.save(A, P, C2);
    run.queueCreate(A, "O2", P, C2);
    run.send(A, "O2", "create", { path: P, contentHash: C2 });
    return { run, saved };
  };

  test("the save the user made before the create was committed is an edit of the new file", () => {
    const { run } = keptAfterDelete();
    run.save(A, P, C3);
    run.queueBehind(A, "OE", "O2", C3);
    run.commit("O2", [{ rev: "G1", file: G, hash: C2 }], { kind: "create" });
    run.editG(A, C3);
    assert.deepEqual(run.clauses(), []);
  });

  test("still reported: an earlier version of the old file sent as an edit of the new file", () => {
    const { run } = keptAfterDelete();
    run.commit("O2", [{ rev: "G1", file: G, hash: C2 }], { kind: "create" });
    run.editG(A, C1);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });

  test("still reported: another device's save of the old file sent as an edit of the new file", () => {
    const { run } = keptAfterDelete();
    run.save(A, P, C3);
    run.commit("O2", [{ rev: "G1", file: G, hash: C2 }], { kind: "create" });
    run.save(B, P, C4);
    run.editG(B, C4);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
});
