/**
 * Ghost identity at its own level (simulation-kernel section 12, rules G1 to G5 and G9): which
 * logical file and which version each byte belongs to, driven through the ledger that owns it.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  ContentHash,
  DeviceId,
  FileId,
  JournalEntryKind,
  RevisionId,
  RevisionOrigin,
  RevisionRole,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import { GhostLedger, type LedgerOperationKind, type VersionRef } from "#src/ghost/ledger.js";
import { A, B, check, E1, F, file, h, op, P, path, rev } from "./invariant-fixtures.js";

const C: DeviceId = "C";
const G = file("G");
const Q = path("notes/b.md");
const R = path("notes/r.md");
const X = path("notes/x.md");
const Z = path("notes/z.md");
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
  readonly origin?: RevisionOrigin;
  readonly role?: RevisionRole;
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
        origin: revision.origin ?? "device",
        role: revision.role ?? "current",
        conflictCopyOf: null,
      })),
      plainChangePaths: [],
    });
  }

  /** The harness's own starting state on the server. */
  seed(revision: Revision, kind: JournalEntryKind = "create") {
    return this.commit(`seed-${revision.rev}`, [revision], { kind, seed: true });
  }

  save(device: DeviceId, at: VaultPath, hash: ContentHash) {
    return this.ledger.recordUserSave({
      device,
      path: at,
      contentHash: hash,
      derivedFromHash: null,
      priorLocalHash: null,
    });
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
      readonly deviceVersionHash?: ContentHash | null;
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
      deviceVersionHash: fields.deviceVersionHash ?? null,
      members: fields.members ?? [],
    });
  }

  ack(device: DeviceId, operation: string, revision: string, hash: ContentHash, named = hash) {
    return this.ledger.recordAcknowledgement({
      device,
      operationId: op(operation),
      outcome: "already-present",
      epoch: E1,
      heldEpoch: E1,
      revision: rev(revision),
      queuedHash: hash,
      revisionHash: named,
      deviceVersionHash: null,
    });
  }

  clauses(): string[] {
    return this.id.findings.map((finding) => finding.clause);
  }

  explained(revision: string): boolean {
    return this.id.explanationOf(rev(revision)) !== null;
  }

  /** A device whose file at this path the harness seeded from the server's file there. */
  seededOn(device: DeviceId, at: VaultPath = P, hash: ContentHash = C1): VersionRef {
    return this.ledger.recordSeedFile({ device, path: at, contentHash: hash });
  }
}

describe("G1: where a logical file is, at a ledger time", () => {
  test("a file is at the path it was saved at from the moment of the save", () => {
    const run = new Run();
    const saved = run.save(A, P, C1);
    const at = run.id.version(saved.version)?.at;
    assert.ok(at !== undefined);
    assert.equal(run.id.pathOf(saved.logical, A, at), P);
    assert.equal(run.id.pathOf(saved.logical, A, at - 1), null);
  });

  test("a move from an empty path names no file and leaves the device's files alone", () => {
    const run = new Run();
    const saved = run.save(A, P, C1);
    const move = run.userMove(A, Q, R);
    assert.equal(move.logical, null);
    assert.equal(run.id.occupant(A, P)?.logical, saved.logical);
    assert.equal(run.id.occupant(A, R), null);
  });

  test("the duty root of a save that repeats the bytes is the save it repeats", () => {
    const run = new Run();
    const first = run.save(A, P, C1);
    const again = run.save(A, P, C1);
    const changed = run.save(A, P, C2);
    const back = run.save(A, P, C2);
    assert.equal(run.id.dutyRoot(first.version), first.version);
    assert.equal(run.id.dutyRoot(again.version), first.version);
    assert.equal(run.id.dutyRoot(changed.version), changed.version);
    assert.equal(run.id.dutyRoot(back.version), changed.version);
  });
});

describe("G1: seeded files", () => {
  test("devices seeded with the same bytes at a path start as one file", () => {
    const run = new Run();
    const a = run.seededOn(A);
    const b = run.seededOn(B);
    assert.equal(b.logical, a.logical);
  });

  test("devices seeded with other bytes at a path hold different files", () => {
    const run = new Run();
    const a = run.seededOn(A, P, C1);
    const b = run.seededOn(B, P, C2);
    assert.notEqual(b.logical, a.logical);
  });

  test("a user's save is never mistaken for a seed of the same bytes", () => {
    const run = new Run();
    const saved = run.save(A, P, C1);
    const seeded = run.seededOn(B, P, C1);
    assert.notEqual(seeded.logical, saved.logical);
  });

  test("a seed commit gathers every device seeded at its path, and no user's save", () => {
    const run = new Run();
    run.seededOn(A, P, C1);
    run.seededOn(B, P, C2);
    const saved = run.save(C, P, C3);
    run.seed({ rev: "R1", hash: C1 });
    const server = run.id.linkOf(F);
    assert.ok(server !== null);
    assert.equal(run.id.occupant(A, P)?.logical, server);
    assert.equal(run.id.occupant(B, P)?.logical, server);
    assert.equal(run.id.occupant(C, P)?.logical, saved.logical);
    assert.notEqual(saved.logical, server);
  });
});

describe("G3: a machine's write belongs to a server file only when a delivery says so", () => {
  const delivered = () => {
    const run = new Run();
    run.seed({ rev: "R1", hash: C1 });
    run.ledger.recordDelivery({ device: A, file: F, revision: rev("R1"), path: P });
    return run;
  };
  const origin = (run: Run, ref: VersionRef) => run.id.version(ref.version)?.origin;

  test("the delivered bytes at the delivered path are the server file's", () => {
    const run = delivered();
    const ref = run.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    assert.equal(origin(run, ref), "applied");
    assert.equal(ref.logical, run.id.linkOf(F));
  });
  test("the same bytes at another path are the machine's", () => {
    const run = delivered();
    const ref = run.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C1 });
    assert.equal(origin(run, ref), "machine");
    assert.notEqual(ref.logical, run.id.linkOf(F));
  });
  test("other bytes at the delivered path are the machine's", () => {
    const run = delivered();
    const ref = run.ledger.recordLocalWrite({ device: A, path: P, contentHash: C2 });
    assert.equal(origin(run, ref), "machine");
  });
  test("a delivery to another device explains nothing here", () => {
    const run = delivered();
    const ref = run.ledger.recordLocalWrite({ device: B, path: P, contentHash: C1 });
    assert.equal(origin(run, ref), "machine");
  });
  test("a response naming one file with another file's revision is not a delivery", () => {
    const run = new Run();
    run.seed({ rev: "R1", hash: C1 });
    run.seed({ rev: "G1", file: G, path: Q, hash: C1 });
    run.ledger.recordDelivery({ device: A, file: G, revision: rev("R1"), path: P });
    const ref = run.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    assert.equal(origin(run, ref), "machine");
    assert.notEqual(ref.logical, run.id.linkOf(G));
  });
  test("a delivery of a file nothing explained binds no local file", () => {
    const run = new Run();
    run.commit("O-unexplained", [{ rev: "R1", hash: C1 }], { kind: "create" });
    assert.equal(run.id.linkOf(F), null);
    const saved = run.save(A, P, C1);
    run.ledger.recordDelivery({ device: A, file: F, revision: rev("R1"), path: P });
    assert.equal(run.id.occupant(A, P)?.logical, saved.logical);
    assert.equal(run.id.linkOf(F), null);
  });
  test("a journaled move counts only for the file the ledger has at its start", () => {
    const run = new Run();
    run.seed({ rev: "R1", hash: C1 });
    run.seededOn(A);
    run.seededOn(B);
    run.userMove(A, P, X);
    run.seed({ rev: "R2", path: Q, hash: C1 }, "move");
    run.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: Q });
    run.ledger.recordDelivery({ device: B, file: F, revision: rev("R2"), path: Q });
    assert.equal(run.id.deliveredMove(B, P, Q), true);
    assert.equal(run.id.deliveredMove(A, X, Q), false, "the server's file was never at X");
  });
});

describe("G4: which read an operation's bytes trace to", () => {
  /** Two files on A with the same bytes, read at P and then at Q. */
  const twins = () => {
    const run = new Run();
    const first = run.save(A, P, C1);
    const second = run.save(A, Q, C1);
    run.read(A, P, C1);
    run.read(A, Q, C1);
    return { run, first, second };
  };

  test("a path target takes the read of the file at that path", () => {
    const { run, first, second } = twins();
    assert.equal(run.id.provenanceFor(A, C1, { path: P })?.version, first.version);
    assert.equal(run.id.provenanceFor(A, C1, { path: Q })?.version, second.version);
  });
  test("a path target follows the user's rename after the read", () => {
    const { run, first } = twins();
    run.userMove(A, P, R);
    assert.equal(run.id.provenanceFor(A, C1, { path: R })?.version, first.version);
  });
  test("a target naming nothing has no provenance", () => {
    const run = new Run();
    run.save(A, P, C1);
    run.read(A, P, C1);
    run.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    assert.equal(run.id.provenanceFor(A, C1, { path: null }), null);
  });
  test("an item queued behind another inherits that item's file", () => {
    const { run, first } = twins();
    run.ledger.recordEditRecorded({
      device: A,
      operationId: op("O1"),
      contentHash: C1,
      target: { path: P },
    });
    assert.equal(run.id.queuedProvenance(A, op("O1"))?.version, first.version);
    run.ledger.recordEditRecorded({
      device: A,
      operationId: op("O2"),
      contentHash: C1,
      target: { file: null, path: null, queued: op("O1") },
    });
    assert.equal(run.id.queuedProvenance(A, op("O2"))?.version, first.version);
  });
  test("an item queued behind an unknown item has no provenance", () => {
    const { run } = twins();
    run.ledger.recordEditRecorded({
      device: A,
      operationId: op("O2"),
      contentHash: C1,
      target: { file: null, path: null, queued: op("O-never") },
    });
    assert.equal(run.id.queuedProvenance(A, op("O2")), null);
  });
});

describe("G4: a queued create keeps the path it was read at (FR-020)", () => {
  /** A file saved at `at` and queued there; the user then renames it to R. */
  const queuedThenRenamed = (at: VaultPath = P) => {
    const run = new Run();
    const saved = run.save(A, at, C1);
    run.read(A, at, C1);
    run.ledger.recordEditRecorded({
      device: A,
      operationId: op("O1"),
      contentHash: C1,
      target: { path: at },
    });
    run.userMove(A, at, R);
    return { run, saved };
  };

  test("sent after the rename, it still carries the version read at its path", () => {
    const run = new Run();
    run.read(A, P, C1);
    const saved = run.save(A, P, C1);
    run.read(A, P, C1);
    run.ledger.recordEditRecorded({
      device: A,
      operationId: op("O1"),
      contentHash: C1,
      target: { path: P },
    });
    run.userMove(A, P, R);
    run.read(A, R, C1);
    const sent = run.send(A, "O1", "create", { path: P, contentHash: C1 });
    assert.deepEqual(run.clauses(), []);
    assert.equal(sent.provenance?.version, saved.version);
  });
  test("it cannot be sent for a path it was never read at", () => {
    const { run } = queuedThenRenamed();
    const sent = run.send(A, "O1", "create", { path: Z, contentHash: C1 });
    assert.equal(sent.provenance, null);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });
  test("it cannot borrow another file's read at the path it names", () => {
    const { run } = queuedThenRenamed(X);
    run.save(A, P, C1);
    run.read(A, P, C1);
    const sent = run.send(A, "O1", "create", { path: P, contentHash: C1 });
    assert.equal(sent.provenance, null);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });
  test("bytes read at another path than the one it names do not count", () => {
    const run = new Run();
    run.save(A, P, C1);
    // A machine's own move: the file still belongs at P, but its bytes now sit at Q.
    run.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C1 });
    run.read(A, Q, C1);
    run.ledger.recordEditRecorded({
      device: A,
      operationId: op("O1"),
      contentHash: C1,
      target: { path: P },
    });
    run.userMove(A, Q, R);
    const sent = run.send(A, "O1", "create", { path: P, contentHash: C1 });
    assert.equal(sent.provenance, null);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });
  test("an operation naming neither a file nor a path carries nothing", () => {
    const run = new Run();
    run.save(A, P, C1);
    run.read(A, P, C1);
    run.ledger.recordEditRecorded({
      device: A,
      operationId: op("O1"),
      contentHash: C1,
      target: { path: P },
    });
    const sent = run.send(A, "O1", "create", { contentHash: C1 });
    assert.equal(sent.provenance, null);
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });
});

describe("G4: moves need the user's own move", () => {
  const seeded = () => {
    const run = new Run();
    run.seed({ rev: "R1", hash: C1 });
    run.seed({ rev: "G1", file: G, path: Q, hash: C2 });
    run.seededOn(A, P, C1);
    run.seededOn(A, Q, C2);
    return run;
  };

  test("a move the user made is explained, and its commit too", () => {
    const run = seeded();
    run.userMove(A, P, R);
    run.send(A, "O-move", "move", { file: F, path: R, base: rev("R1") });
    assert.deepEqual(run.clauses(), []);
    run.commit("O-move", [{ rev: "R2", path: R }], { kind: "move" });
    assert.ok(run.explained("R2"));
  });
  test("a move to a path the user never chose is refused", () => {
    const run = seeded();
    run.send(A, "O-move", "move", { file: F, path: R, base: rev("R1") });
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });
  test("a moved revision at another path than the move named is unexplained", () => {
    const run = seeded();
    run.userMove(A, P, R);
    run.send(A, "O-move", "move", { file: F, path: R, base: rev("R1") });
    run.commit("O-move", [{ rev: "R2", path: Z }], { kind: "move" });
    assert.equal(run.explained("R2"), false);
    assert.deepEqual(run.clauses(), ["G5:unexplained-revision"]);
  });
  test("a move that changed the bytes is unexplained", () => {
    const run = seeded();
    run.userMove(A, P, R);
    run.send(A, "O-move", "move", { file: F, path: R, base: rev("R1") });
    run.commit("O-move", [{ rev: "R2", path: R, hash: C3 }], { kind: "move" });
    assert.equal(run.explained("R2"), false);
  });
  test("a folder move the user made is explained member by member", () => {
    const run = seeded();
    const toF = path("d/a.md");
    const toG = path("d/b.md");
    run.userMove(A, P, toF);
    run.userMove(A, Q, toG);
    run.send(A, "O-folder", "folder-move", {
      members: [
        { file: F, toPath: toF },
        { file: G, toPath: toG },
      ],
    });
    assert.deepEqual(run.clauses(), []);
    run.commit(
      "O-folder",
      [
        { rev: "R2", path: toF },
        { rev: "G2", file: G, path: toG, hash: C2 },
      ],
      { kind: "folder-move" },
    );
    assert.ok(run.explained("R2"));
    assert.ok(run.explained("G2"));
  });
  test("a folder move with a member the user never moved is refused", () => {
    const run = seeded();
    run.userMove(A, P, path("d/a.md"));
    run.send(A, "O-folder", "folder-move", {
      members: [
        { file: F, toPath: path("d/a.md") },
        { file: G, toPath: path("d/b.md") },
      ],
    });
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });
});

describe("G5: what a device's create, edit and merge explain", () => {
  /** A user file at P on A, read and sent as a create. */
  const created = (kind: LedgerOperationKind = "create") => {
    const run = new Run();
    const saved = run.save(A, P, C1);
    run.read(A, P, C1);
    run.send(A, "O1", kind, { path: P, contentHash: C1 });
    return { run, saved };
  };

  test("a create committed at another path than it named is unexplained", () => {
    const { run } = created();
    run.commit("O1", [{ rev: "R1", path: Q }], { kind: "create" });
    assert.equal(run.explained("R1"), false);
    assert.equal(run.id.linkOf(F), null);
  });
  test("a create cannot claim a file that already exists, even an unexplained one", () => {
    const run = new Run();
    run.commit("O-unexplained", [{ rev: "R0", hash: C2 }], { kind: "create" });
    run.save(A, P, C1);
    run.read(A, P, C1);
    run.send(A, "O1", "create", { path: P, contentHash: C1 });
    run.commit("O1", [{ rev: "R1" }], { kind: "create" });
    assert.equal(run.explained("R1"), false);
    assert.equal(run.id.linkOf(F), null);
  });
  test("a create for a file that already has a server file makes no second one", () => {
    const { run, saved } = created();
    run.commit("O1", [{ rev: "R1" }], { kind: "create" });
    run.read(A, P, C1);
    run.send(A, "O2", "create", { path: P, contentHash: C1 });
    run.commit("O2", [{ rev: "G1", file: G }], { kind: "create" });
    assert.equal(run.explained("G1"), false);
    assert.equal(run.id.familyOf(saved.logical).has(G), false);
  });
  test("an offer from a device that lost its state joins the file where the user keeps it", () => {
    const { run, saved } = created();
    run.commit("O1", [{ rev: "R1" }], { kind: "create" });
    run.read(A, P, C1);
    run.send(A, "O2", "reconcile-offer", { path: P, contentHash: C1 });
    run.commit("O2", [{ rev: "G1", file: G }], { kind: "create" });
    assert.ok(run.explained("G1"));
    assert.ok(run.id.familyOf(saved.logical).has(G));
  });
  /** F, created by A, is deleted on the server while A keeps the file, which the user changes. */
  const keptAfterDelete = () => {
    const { run, saved } = created();
    run.commit("O1", [{ rev: "R1" }], { kind: "create" });
    run.commit("O-delete", [{ rev: "R2", state: "deleted" }], { kind: "delete", seed: true });
    run.save(A, P, C2);
    run.read(A, P, C2);
    run.send(A, "O2", "create", { path: P, contentHash: C2 });
    return { run, saved };
  };
  test("a create of a kept file whose server file is deleted starts a new file there", () => {
    const { run, saved } = keptAfterDelete();
    run.commit("O2", [{ rev: "G1", file: G, hash: C2 }], { kind: "create" });
    assert.ok(run.explained("G1"));
    assert.ok(run.id.familyOf(saved.logical).has(G));
  });
  /** FR-074 (seed 432): the device binds the path to the new file G, and the kept file goes on as G. */
  const keptThenCreated = () => {
    const { run, saved } = keptAfterDelete();
    run.commit("O2", [{ rev: "G1", file: G, hash: C2 }], { kind: "create" });
    return { run, saved };
  };
  test("the user's move of the kept file after its create is a move of the new file (seed 432)", () => {
    const { run } = keptThenCreated();
    run.userMove(A, P, R);
    run.send(A, "O3", "move", { file: G, path: R, base: rev("G1") });
    assert.deepEqual(run.clauses(), []);
  });
  test("the user's next save of the kept file after its create is an edit of the new file", () => {
    const { run } = keptThenCreated();
    run.save(A, P, C3);
    run.read(A, P, C3);
    run.send(A, "O3", "edit", { file: G, base: rev("G1"), contentHash: C3 });
    assert.deepEqual(run.clauses(), []);
  });
  test("still reported: a move of the new file the user never made", () => {
    const { run } = keptThenCreated();
    run.send(A, "O3", "move", { file: G, path: R, base: rev("G1") });
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });
  test("still reported: a move of the new file to another path than the user chose", () => {
    const { run } = keptThenCreated();
    run.userMove(A, P, R);
    run.send(A, "O3", "move", { file: G, path: X, base: rev("G1") });
    assert.deepEqual(run.clauses(), ["G4:no-provenance"]);
  });
  test("a create of a deleted file's unchanged content where it was kept is unexplained (P7-m4)", () => {
    const { run, saved } = created();
    run.commit("O1", [{ rev: "R1" }], { kind: "create" });
    run.commit("O-delete", [{ rev: "R2", state: "deleted" }], { kind: "delete", seed: true });
    run.read(A, P, C1);
    run.send(A, "O2", "create", { path: P, contentHash: C1 });
    run.commit("O2", [{ rev: "G1", file: G }], { kind: "create" });
    assert.equal(run.explained("G1"), false);
    assert.equal(run.id.familyOf(saved.logical).has(G), false);
  });
  // Decision AD (2026-11-23, seeds 402, 416): a user move racing a remote delete. The device keeps
  // the user's file where the user moved it, as a new create with unchanged bytes.
  /** F is deleted remotely while A's user moves the local file, unchanged, from P to R. */
  const movedAsDeleteArrived = () => {
    const { run, saved } = created();
    run.commit("O1", [{ rev: "R1" }], { kind: "create" });
    run.commit("O-delete", [{ rev: "R2", state: "deleted" }], { kind: "delete", seed: true });
    run.userMove(A, P, R);
    run.read(A, R, C1);
    return { run, saved };
  };
  test("decision AD: a create of the unchanged bytes where the user moved the file is a new file of its family", () => {
    const { run, saved } = movedAsDeleteArrived();
    run.send(A, "O2", "create", { path: R, contentHash: C1 });
    run.commit("O2", [{ rev: "G1", file: G, path: R }], { kind: "create" });
    assert.ok(run.explained("G1"));
    assert.ok(run.id.familyOf(saved.logical).has(G));
    assert.deepEqual(run.clauses(), []);
  });
  test("decision AD: the same when the user moved the file on before the create was sent (seed 402)", () => {
    const { run, saved } = movedAsDeleteArrived();
    run.userMove(A, R, X);
    run.send(A, "O2", "create", { path: R, contentHash: C1 });
    run.commit("O2", [{ rev: "G1", file: G, path: R }], { kind: "create" });
    assert.ok(run.explained("G1"));
    assert.ok(run.id.familyOf(saved.logical).has(G));
  });
  test("still reported: a create of bytes the user never had at that path", () => {
    const { run, saved } = movedAsDeleteArrived();
    run.send(A, "O2", "create", { path: R, contentHash: C4 });
    run.commit("O2", [{ rev: "G1", file: G, path: R, hash: C4 }], { kind: "create" });
    assert.equal(run.explained("G1"), false);
    assert.equal(run.id.familyOf(saved.logical).has(G), false);
  });
  test("still reported: the same create at a path the user never moved the file to", () => {
    const { run, saved } = movedAsDeleteArrived();
    run.send(A, "O2", "create", { path: X, contentHash: C1 });
    run.commit("O2", [{ rev: "G1", file: G, path: X }], { kind: "create" });
    assert.equal(run.explained("G1"), false);
    assert.equal(run.id.familyOf(saved.logical).has(G), false);
  });
  test("still reported: the file's server file is not deleted", () => {
    const { run, saved } = created();
    run.commit("O1", [{ rev: "R1" }], { kind: "create" });
    run.userMove(A, P, R);
    run.read(A, R, C1);
    run.send(A, "O2", "create", { path: R, contentHash: C1 });
    run.commit("O2", [{ rev: "G1", file: G, path: R }], { kind: "create" });
    assert.equal(run.explained("G1"), false);
    assert.equal(run.id.familyOf(saved.logical).has(G), false);
  });
  test("still reported: this device's own user deleted the file before the create", () => {
    const { run, saved } = movedAsDeleteArrived();
    run.ledger.recordUserDelete({ device: A, path: R, localHash: C1 });
    run.send(A, "O2", "create", { path: R, contentHash: C1 });
    run.commit("O2", [{ rev: "G1", file: G, path: R }], { kind: "create" });
    assert.equal(run.explained("G1"), false);
    assert.equal(run.id.familyOf(saved.logical).has(G), false);
  });
  test("still reported: another device, whose user never moved the file, creates it there", () => {
    const { run, saved } = movedAsDeleteArrived();
    run.read(B, P, C1);
    run.send(B, "O2", "create", { path: R, contentHash: C1 });
    run.commit("O2", [{ rev: "G1", file: G, path: R }], { kind: "create" });
    assert.equal(run.explained("G1"), false);
    assert.equal(run.id.familyOf(saved.logical).has(G), false);
  });
  test("a create of a deleted file's work at a path the user moved it from is unexplained", () => {
    const { run, saved } = keptAfterDelete();
    run.userMove(A, P, R);
    run.commit("O2", [{ rev: "G1", file: G, hash: C2 }], { kind: "create" });
    assert.equal(run.explained("G1"), false);
    assert.equal(run.id.familyOf(saved.logical).has(G), false);
  });
  test("an offer for a path the user no longer keeps the file at makes no family member", () => {
    const { run, saved } = created();
    run.commit("O1", [{ rev: "R1" }], { kind: "create" });
    run.read(A, P, C1);
    run.send(A, "O2", "reconcile-offer", { path: P, contentHash: C1 });
    run.userMove(A, P, R);
    run.commit("O2", [{ rev: "G1", file: G, hash: C2 }], { kind: "create" });
    assert.equal(run.explained("G1"), false);
    assert.equal(run.id.familyOf(saved.logical).has(G), false);
  });

  const edited = () => {
    const run = new Run();
    run.seed({ rev: "R1", hash: C1 });
    run.seededOn(A);
    const saved = run.save(A, P, C2);
    run.read(A, P, C2);
    return { run, saved };
  };
  test("an edit is explained at the file's own path", () => {
    const { run, saved } = edited();
    run.send(A, "O2", "edit", { file: F, base: rev("R1"), contentHash: C2 });
    run.commit("O2", [{ rev: "R2", hash: C2 }]);
    assert.ok(run.explained("R2"));
    assert.ok(run.id.realizedBy(saved.version).has(rev("R2")));
  });
  test("an edit that moved the file is unexplained", () => {
    const { run } = edited();
    run.send(A, "O2", "edit", { file: F, base: rev("R1"), contentHash: C2 });
    run.commit("O2", [{ rev: "R2", hash: C2, path: Q }]);
    assert.equal(run.explained("R2"), false);
  });
  test("a merge realizes the device's version in its device-version revision only", () => {
    const { run, saved } = edited();
    run.send(A, "O2", "merge", {
      file: F,
      base: rev("R1"),
      contentHash: C3,
      deviceVersionHash: C2,
    });
    assert.equal(run.ledger.sentOperation(op("O2"))?.provenance?.version, saved.version);
    run.commit(
      "O2",
      [
        { rev: "R2", hash: C2, role: "device-version" },
        { rev: "R3", hash: C3, role: "merged" },
      ],
      { kind: "merge" },
    );
    assert.equal(run.id.explanationOf(rev("R2")), "device-operation");
    assert.equal(run.id.explanationOf(rev("R3")), "merge");
    assert.ok(run.id.realizedBy(saved.version).has(rev("R2")));
    assert.equal(run.id.realizedBy(saved.version).has(rev("R3")), false);
  });
});

describe("R3-M8: a version the server already holds", () => {
  test("a commit that makes the server's current revision a device's unsent bytes holds them", () => {
    const run = new Run();
    run.seed({ rev: "R1", hash: C1 });
    run.seededOn(A);
    const saved = run.save(A, P, C2);
    assert.equal(run.id.heldByServerAt(saved.version), null);
    run.ledger.recordServerOriginChange({
      origin: "web",
      action: "edit",
      path: P,
      base: rev("R1"),
      contentHash: C2,
      toPath: null,
    });
    const commit = run.commit("O-web", [{ rev: "R2", hash: C2, origin: "web" }]);
    assert.ok(run.explained("R2"));
    assert.equal(run.id.heldByServerAt(saved.version), commit.at);
    assert.ok(run.id.realizedBy(saved.version).has(rev("R2")));
  });
});

describe("G3: a new file folds into the live file at its own path (Table C row 3, Table K)", () => {
  /** F is live at P holding `serverHash`; A saved P, read it, sent it and saved it again. */
  const sentNew = (kind: LedgerOperationKind = "create", serverHash: ContentHash = C1) => {
    const run = new Run();
    run.seed({ rev: "R1", hash: serverHash });
    const first = run.save(A, P, C1);
    run.read(A, P, C1);
    const sent = run.send(A, "O1", kind, { path: P, contentHash: C1 });
    assert.equal(sent.provenance?.version, first.version);
    const again = run.save(A, P, C1);
    return { run, first, again };
  };

  for (const kind of ["create", "reconcile-offer"] as const) {
    test(`a ${kind} answered with the live file's revision folds into that file`, () => {
      const { run, first, again } = sentNew(kind);
      const ack = run.ack(A, "O1", "R1", C1);
      assert.equal(ack.binding, "current-revision");
      assert.equal(run.id.canonical(first.logical), run.id.linkOf(F));
      assert.ok(run.id.realizedBy(first.version).has(rev("R1")));
      // The later save of the same bytes is held by the server from that moment.
      assert.ok(run.id.realizedBy(again.version).has(rev("R1")));
      assert.equal(run.id.heldByServerAt(again.version), ack.at);
    });
  }
  test("an edit answered with another file's revision does not fold or realize", () => {
    const run = new Run();
    run.seed({ rev: "R1", hash: C1 });
    run.seed({ rev: "G1", file: G, path: Q, hash: C2 });
    run.seededOn(A);
    const saved = run.save(A, P, C2);
    run.read(A, P, C2);
    run.send(A, "O2", "edit", { file: F, base: rev("R1"), contentHash: C2 });
    run.ack(A, "O2", "G1", C2);
    assert.equal(run.id.realizedBy(saved.version).has(rev("G1")), false);
    assert.equal(run.id.canonical(saved.logical), run.id.linkOf(F));
  });
  test("other bytes at the path do not fold the new file", () => {
    const { run, first } = sentNew("create", C2);
    run.ack(A, "O1", "R1", C1, C2);
    assert.equal(run.id.canonical(first.logical), first.logical);
    assert.notEqual(run.id.canonical(first.logical), run.id.linkOf(F));
    assert.equal(run.id.realizedBy(first.version).size, 0);
  });
  test("a result with no binding folds nothing", () => {
    const { run, first } = sentNew();
    run.seed({ rev: "R2", hash: C2 });
    const ack = run.ack(A, "O1", "R1", C1);
    assert.equal(ack.binding, null);
    assert.equal(run.id.canonical(first.logical), first.logical);
    assert.equal(run.id.realizedBy(first.version).size, 0);
  });
  test("a revision of a file other than the one live at the path does not fold", () => {
    const { run, first } = sentNew();
    run.seed({ rev: "G1", file: G, path: Q, hash: C1 });
    run.ack(A, "O1", "G1", C1);
    assert.equal(run.id.canonical(first.logical), first.logical);
    assert.equal(run.id.realizedBy(first.version).has(rev("G1")), false);
  });
  test("nothing live at the path folds nothing", () => {
    const run = new Run();
    run.seed({ rev: "G1", file: G, path: Q, hash: C1 });
    const saved = run.save(A, P, C1);
    run.read(A, P, C1);
    run.send(A, "O1", "create", { path: P, contentHash: C1 });
    run.ack(A, "O1", "G1", C1);
    assert.equal(run.id.canonical(saved.logical), saved.logical);
    assert.equal(run.id.realizedBy(saved.version).size, 0);
  });
  test("a file that already has its own server file never folds", () => {
    const run = new Run();
    run.seed({ rev: "R1", hash: C1 });
    const seeded = run.seededOn(A);
    run.read(A, P, C1);
    run.send(A, "O1", "create", { path: P, contentHash: C1 });
    run.seed({ rev: "R2", state: "deleted" }, "delete");
    run.seed({ rev: "G1", file: G, path: Q, hash: C1 });
    run.ack(A, "O1", "G1", C1);
    assert.equal(run.id.canonical(seeded.logical), run.id.linkOf(F));
    assert.equal(run.id.realizedBy(seeded.version).has(rev("G1")), false);
    assert.equal(run.id.familyOf(seeded.logical).has(G), false);
  });
});

describe("G3: later edits of copied content go to the copy file (FR-030)", () => {
  /** A's save C2 of F, pushed as a conflict copy that created G at Q. */
  const copied = (options: { readonly acknowledged?: boolean } = {}) => {
    const run = new Run();
    run.seed({ rev: "R1", hash: C1 });
    run.seededOn(A);
    run.seededOn(B);
    run.read(A, P, C1);
    run.save(A, P, C2);
    run.read(A, P, C2);
    run.send(A, "O-copy", "conflict-copy", { file: F, base: rev("R1"), contentHash: C2 });
    run.commit("O-copy", [{ rev: "RC", file: G, path: Q, hash: C2 }], { kind: "conflict-copy" });
    if (options.acknowledged !== false) {
      run.ledger.recordAcknowledgement({
        device: A,
        operationId: op("O-copy"),
        outcome: "conflict-copy",
        epoch: E1,
        heldEpoch: E1,
        revision: rev("RC"),
        queuedHash: C2,
        revisionHash: C2,
        deviceVersionHash: null,
      });
    }
    return run;
  };
  const editOfCopy = (run: Run, device: DeviceId, hash: ContentHash) =>
    run.send(device, "O-next", "edit", { file: G, base: rev("RC"), contentHash: hash });

  test("the device's later save over the copied content is an edit of the copy", () => {
    const run = copied();
    assert.ok(run.id.isConflictCopyFile(G));
    const saved = run.save(A, P, C3);
    run.read(A, P, C3);
    const sent = editOfCopy(run, A, C3);
    assert.deepEqual(run.clauses(), []);
    assert.equal(sent.provenance?.version, saved.version);
  });
  test("the copied version itself may go to the copy", () => {
    const run = copied();
    editOfCopy(run, A, C2);
    assert.deepEqual(run.clauses(), []);
  });
  test("near miss: before the copy is acknowledged, the save is still F's", () => {
    const run = copied({ acknowledged: false });
    run.save(A, P, C3);
    run.read(A, P, C3);
    editOfCopy(run, A, C3);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
  test("near miss: an edit of the copy sent before the copy's acknowledgement is refused", () => {
    const run = copied({ acknowledged: false });
    run.save(A, P, C3);
    run.read(A, P, C3);
    editOfCopy(run, A, C3);
    run.ack(A, "O-copy", "RC", C2);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
  test("near miss: another device's save of F never goes to A's copy", () => {
    const run = copied();
    run.save(B, P, C3);
    run.read(B, P, C3);
    editOfCopy(run, B, C3);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
  test("near miss: a version of F older than the copied one is not copied content", () => {
    const run = copied();
    editOfCopy(run, A, C1);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
  test("near miss: a save of another file never goes to F's copy", () => {
    const run = copied();
    run.save(A, X, C3);
    run.read(A, X, C3);
    editOfCopy(run, A, C3);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
  test("near miss: a copy acknowledged under another epoch moves nothing to the copy", () => {
    const run = copied({ acknowledged: false });
    run.ledger.recordAcknowledgement({
      device: A,
      operationId: op("O-copy"),
      outcome: "conflict-copy",
      epoch: E1,
      heldEpoch: "other-epoch" as never,
      revision: rev("RC"),
      queuedHash: C2,
      revisionHash: C2,
      deviceVersionHash: null,
    });
    run.save(A, P, C3);
    run.read(A, P, C3);
    editOfCopy(run, A, C3);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
  test("near miss: an edit answered with the copy's revision is no conflict copy", () => {
    const run = copied({ acknowledged: false });
    run.send(A, "O-edit", "edit", { file: F, base: rev("R1"), contentHash: C2 });
    // The copy's current revision holds C2, so the result can stand, but it is an edit's.
    const ack = run.ack(A, "O-edit", "RC", C2);
    assert.equal(ack.binding, "current-revision");
    run.save(A, P, C3);
    run.read(A, P, C3);
    editOfCopy(run, A, C3);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
  test("near miss: an acknowledgement naming another file's copy moves nothing there", () => {
    // K is B's conflict copy of H, holding C2. A's conflict copy of F is answered with K's
    // revision, which holds C2 too, but K is no copy of F.
    const run = copied({ acknowledged: false });
    const H = file("H");
    const K = file("K");
    run.seed({ rev: "RH", file: H, path: Z, hash: C1 });
    run.seededOn(B, Z);
    run.save(B, Z, C2);
    run.read(B, Z, C2);
    run.send(B, "O-k", "conflict-copy", { file: H, base: rev("RH"), contentHash: C2 });
    run.commit("O-k", [{ rev: "RK", file: K, path: R, hash: C2 }], { kind: "conflict-copy" });
    assert.ok(run.id.isConflictCopyFile(K));
    const ack = run.ack(A, "O-copy", "RK", C2);
    assert.equal(ack.binding, "current-revision");
    run.save(A, P, C3);
    run.read(A, P, C3);
    run.send(A, "O-next", "edit", { file: K, base: rev("RK"), contentHash: C3 });
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
  test("two saves in turn over the copied content still go to the copy", () => {
    const run = copied();
    run.save(A, P, C3);
    run.read(A, P, C3);
    run.save(A, P, C4);
    run.read(A, P, C4);
    editOfCopy(run, A, C4);
    assert.deepEqual(run.clauses(), []);
  });
  test("near miss: a save the copied version replaced is not copied content, even with no version before it", () => {
    // A created F by saving C1, so the walk from C1 meets only saves and ends without the copy.
    const run = new Run();
    run.save(A, P, C1);
    run.read(A, P, C1);
    run.send(A, "O-make", "create", { path: P, contentHash: C1 });
    run.commit("O-make", [{ rev: "R1", hash: C1 }], { kind: "create" });
    run.ack(A, "O-make", "R1", C1);
    run.save(A, P, C2);
    run.read(A, P, C2);
    run.send(A, "O-copy", "conflict-copy", { file: F, base: rev("R1"), contentHash: C2 });
    run.commit("O-copy", [{ rev: "RC", file: G, path: Q, hash: C2 }], { kind: "conflict-copy" });
    run.ledger.recordAcknowledgement({
      device: A,
      operationId: op("O-copy"),
      outcome: "conflict-copy",
      epoch: E1,
      heldEpoch: E1,
      revision: rev("RC"),
      queuedHash: C2,
      revisionHash: C2,
      deviceVersionHash: null,
    });
    assert.deepEqual(run.clauses(), []);
    editOfCopy(run, A, C1);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
  test("near miss: a save over bytes a machine wrote over the copied content is not copied content", () => {
    const run = copied();
    // No response delivered these bytes, so the write is the machine's own.
    run.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    run.save(A, P, C3);
    run.read(A, P, C3);
    editOfCopy(run, A, C3);
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
  test("near miss: the copied content goes to no file but the copy", () => {
    const run = copied();
    run.seed({ rev: "RZ", file: file("H"), path: Z, hash: C1 });
    run.save(A, P, C3);
    run.read(A, P, C3);
    run.send(A, "O-other", "edit", { file: file("H"), base: rev("RZ"), contentHash: C3 });
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
});

describe("REVIEW P5: a save over F's re-applied content is F's, not the copy's", () => {
  const setup = () => {
    const run = new Run();
    run.seed({ rev: "R1", hash: C1 });
    run.seededOn(A);
    run.seededOn(B);
    run.read(A, P, C1);
    run.save(A, P, C2);
    run.read(A, P, C2);
    run.send(A, "O-copy", "conflict-copy", { file: F, base: rev("R1"), contentHash: C2 });
    run.commit("O-copy", [{ rev: "RC", file: G, path: Q, hash: C2 }], { kind: "conflict-copy" });
    run.ledger.recordAcknowledgement({
      device: A,
      operationId: op("O-copy"),
      outcome: "conflict-copy",
      epoch: E1,
      heldEpoch: E1,
      revision: rev("RC"),
      queuedHash: C2,
      revisionHash: C2,
      deviceVersionHash: null,
    });
    // F's local file takes the server's current content (SP-066/SP-073), then the user edits F.
    run.ledger.recordDelivery({ device: A, file: F, revision: rev("R1"), path: P });
    run.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    run.save(A, P, C3);
    run.read(A, P, C3);
    return run;
  };
  test("control: the save sent as an edit of F is clean", () => {
    const run = setup();
    run.send(A, "O-f", "edit", { file: F, base: rev("R1"), contentHash: C3 });
    assert.deepEqual(run.clauses(), []);
  });
  test("misrouting the save of F to copy G is a conflicting link", () => {
    const run = setup();
    run.send(A, "O-g", "edit", { file: G, base: rev("RC"), contentHash: C3 });
    assert.deepEqual(run.clauses(), ["G3:conflicting-link"]);
  });
});
