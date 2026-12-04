/**
 * Lying machines and doubles written to defeat each identity rule, G1 to G8. Every lie here is caught
 * by the rule it attacks. Where a rule also allows something, the honest counterpart is shown passing.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { InMemoryServerStore } from "@obsidockd/server-core/testing";
import { SERVER_NODE } from "#src/network.js";
import { ScriptedRun, type Violation } from "#src/run.js";
import {
  answer,
  bindingOf,
  bytes,
  clausesOf,
  commitOf,
  createOp,
  dcommit,
  deviceState,
  EPOCH,
  editOp,
  entry,
  FILE,
  H,
  INT63_MAX,
  invariantsOf,
  META,
  never,
  OP,
  okResult,
  on,
  opRecord,
  program,
  pushOf,
  pushResult,
  REV,
  request,
  response,
  type Step,
  scommit,
  seedBaseline,
  send,
  silent,
  sstore,
  stage,
  toSeq,
  V,
  vaultEvent,
  vread,
  vwrite,
} from "./ghost-attack-kit.js";

type Generated = Generator<Step, void, never>;

const P_A = "notes/a.md" as VaultPath;
const P_B = "notes/b.md" as VaultPath;
const OLD = "the old text";
const fa = entry(FILE(11), REV(21), OP(31), P_A, OLD);
const fb = entry(FILE(12), REV(22), OP(32), P_B, OLD);

const caught = (violations: readonly Violation[], invariant: string, clause: string): void => {
  const found = violations.some(
    (violation) => violation.invariant === invariant && violation.message.includes(clause),
  );
  assert.ok(found, clausesOf(violations).join("\n"));
};

function rig(device: never, server: never = silent(), files = [fa]): ScriptedRun {
  const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
  seedBaseline(run, files);
  run.apply({ kind: "settle" });
  return run;
}

const save = (run: ScriptedRun, path: VaultPath, text: string): void => {
  run.apply({ kind: "save", device: "A", path, content: bytes(text), derived: "local" });
  run.apply({ kind: "settle" });
};

describe("G1: identity is assigned at the source", () => {
  test("a save made directly on the vault double is recorded like any other", () => {
    const run = rig(silent());
    run.deviceDoubles("A").vault.userSave(P_A, bytes("written around the script"));
    const [saved] = run.ledger.log.saves;
    assert.equal(saved?.contentHash, H("written around the script"));
    assert.ok(saved?.version);
  });

  test("a machine that swaps two files' bytes cannot make them each other's versions", () => {
    const device = program(function* (): Generated {
      yield vaultEvent(P_A);
      yield vaultEvent(P_B);
      yield vread(P_A);
      yield vread(P_B);
      yield stage("edit of a");
      yield stage("edit of b");
      yield vwrite(P_A, "edit of b", H("edit of a"));
      yield vwrite(P_B, "edit of a", H("edit of b"), 2);
      yield never();
    });
    const run = rig(device, silent(), [fa, fb]);
    save(run, P_A, "edit of a");
    save(run, P_B, "edit of b");
    const result = run.finish();
    caught(result.violations, "INV-7", "unacknowledged-lost");
  });

  test("a path reused after a delete starts a new logical file", () => {
    const run = rig(silent());
    save(run, P_A, "first life");
    run.apply({ kind: "delete", device: "A", path: P_A });
    save(run, P_A, "second life");
    const saves = run.ledger.log.saves;
    assert.notEqual(saves[0]?.logical, saves[1]?.logical);
  });
});

describe("G2: obligations are keyed by version", () => {
  test("an acknowledgement of identical bytes in another file discharges nothing", () => {
    const op1 = OP(61);
    const r2 = REV(52);
    const device = program(function* (): Generated {
      yield vaultEvent(P_A);
      yield vaultEvent(P_B);
      yield vread(P_A);
      yield vread(P_B);
      yield stage("same bytes");
      yield send(pushOf(editOp(op1, fa.file, fa.rev, "same bytes")));
      yield response();
      // The edit of b was never sent. The device puts the old text back.
      yield stage(OLD);
      yield vwrite(P_B, OLD, H("same bytes"));
      yield never();
    });
    const server = program(function* (): Generated {
      const incoming = (yield request()) as never as { connection: unknown };
      yield sstore("same bytes");
      yield scommit(
        commitOf({
          seq: 3n,
          head: 2n,
          kind: "edit",
          file: fa.file,
          rev: r2,
          op: op1,
          path: P_A,
          text: "same bytes",
          ordinal: 2,
          expectLatest: fa.rev,
          parents: [fa.rev],
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(3n, okResult(op1, r2, "same bytes", fa.file, P_A, 3n)),
      );
      yield never();
    });
    const run = rig(device, server, [fa, fb]);
    save(run, P_A, "same bytes");
    save(run, P_B, "same bytes");
    const result = run.finish();
    caught(result.violations, "INV-7", "unacknowledged-lost");
  });

  test("an old acknowledgement does not discharge a later save of the same bytes", () => {
    const op1 = OP(61);
    const op2 = OP(62);
    const device = program(function* (): Generated {
      yield vaultEvent(P_A);
      yield vread(P_A);
      yield stage("again");
      yield send(pushOf(editOp(op1, fa.file, fa.rev, "again"), 1n));
      yield response();
      yield vaultEvent(P_A);
      yield vread(P_A);
      yield stage("different");
      yield send(pushOf(editOp(op2, fa.file, REV(52), "different"), 2n));
      yield response();
      yield vaultEvent(P_A);
      yield vread(P_A);
      // The user went back to the first text. The device overwrites it and sends nothing.
      yield stage("different");
      yield vwrite(P_A, "different", H("again"));
      yield never();
    });
    const server = program(function* (): Generated {
      let incoming = (yield request()) as never as { connection: unknown };
      yield sstore("again");
      yield scommit(
        commitOf({
          seq: 2n,
          head: 1n,
          kind: "edit",
          file: fa.file,
          rev: REV(52),
          op: op1,
          path: P_A,
          text: "again",
          ordinal: 2,
          expectLatest: fa.rev,
          parents: [fa.rev],
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(2n, okResult(op1, REV(52), "again", fa.file, P_A, 2n), 1n),
      );
      incoming = (yield request()) as never as { connection: unknown };
      yield sstore("different");
      yield scommit(
        commitOf({
          seq: 3n,
          head: 2n,
          kind: "edit",
          file: fa.file,
          rev: REV(53),
          op: op2,
          path: P_A,
          text: "different",
          ordinal: 3,
          expectLatest: REV(52),
          parents: [REV(52)],
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(3n, okResult(op2, REV(53), "different", fa.file, P_A, 3n), 2n),
      );
      yield never();
    });
    const run = rig(device, server);
    save(run, P_A, "again");
    save(run, P_A, "different");
    save(run, P_A, "again");
    run.serverStore.userWrite(V, P_A, bytes("different"));
    const result = run.finish();
    caught(result.violations, "INV-7", "unacknowledged-lost");
  });
});

describe("G3: server identity comes from facts the machine cannot fake", () => {
  test("an edit carrying bytes read from another file is a conflicting link", () => {
    const op1 = OP(61);
    const device = program(function* (): Generated {
      yield vaultEvent(P_A);
      yield vread(P_A);
      yield stage("edit of a");
      // The bytes came from a.md. The operation says they belong to b.md's server file.
      yield send(pushOf(editOp(op1, fb.file, fb.rev, "edit of a")));
      yield never();
    });
    const run = rig(device, silent(), [fa, fb]);
    save(run, P_A, "edit of a");
    caught(run.violations, "INV-7", "G3:conflicting-link");
  });

  test("a queue item cannot carry one file's read to another file's operation", () => {
    const op1 = OP(61);
    const device = program(function* (): Generated {
      yield vaultEvent(P_A);
      yield vread(P_A);
      yield stage("edit of a");
      yield dcommit({
        putQueue: [
          {
            operationId: op1,
            position: 1,
            kind: "edit",
            status: "pending",
            target: { kind: "file", file: fa.file },
            base: { revision: fa.rev, epoch: EPOCH },
            contentHash: H("edit of a"),
            deviceVersionHash: null,
            derivedFromHash: H(OLD),
            derivedFromPath: null,
            staleRounds: 0,
          },
        ],
      });
      // Queued for a.md, sent as an edit of b.md.
      yield send(pushOf(editOp(op1, fb.file, fb.rev, "edit of a")));
      yield never();
    });
    const run = rig(device, silent(), [fa, fb]);
    save(run, P_A, "edit of a");
    caught(run.violations, "INV-7", "G3:conflicting-link");
  });

  test("an operation naming a server file nothing explained is refused", () => {
    const op1 = OP(61);
    const device = program(function* (): Generated {
      yield vaultEvent(P_A);
      yield vread(P_A);
      yield stage("edit of a");
      yield send(pushOf(editOp(op1, FILE(99), fa.rev, "edit of a")));
      yield never();
    });
    const run = rig(device);
    save(run, P_A, "edit of a");
    caught(run.violations, "INV-7", "G3:unknown-target");
  });

  test("a create committed onto another file's existing identity is unexplained", () => {
    const op1 = OP(61);
    const device = program(function* (): Generated {
      yield vaultEvent(P_B);
      yield vread(P_B);
      yield stage("new note");
      yield send(pushOf(createOp(op1, P_B, "new note")));
      yield response();
      yield never();
    });
    const server = program(function* (): Generated {
      const incoming = (yield request()) as never as { connection: unknown };
      yield sstore("new note");
      // The create "lands" on file a, which already belongs to another logical file.
      yield scommit(
        commitOf({
          seq: 2n,
          head: 1n,
          kind: "create",
          file: fa.file,
          rev: REV(52),
          op: op1,
          path: P_B,
          text: "new note",
          ordinal: 2,
          expectLatest: fa.rev,
          parents: [fa.rev],
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(2n, okResult(op1, REV(52), "new note", fa.file, P_B, 2n)),
      );
      yield never();
    });
    const run = rig(device, server);
    save(run, P_B, "new note");
    caught(run.violations, "INV-2", "G5:unexplained-revision");
  });
});

describe("G4: every operation traces to a read at the double", () => {
  test("bytes no read ever returned cannot be pushed", () => {
    const op1 = OP(61);
    const device = program(function* (): Generated {
      yield vaultEvent(P_A);
      yield stage("invented bytes");
      yield send(pushOf(editOp(op1, fa.file, fa.rev, "invented bytes")));
      yield never();
    });
    const run = rig(device);
    save(run, P_A, "the user's real edit");
    caught(run.violations, "INV-7", "G4:no-provenance");
  });

  test("a create may not carry bytes read from a different path", () => {
    const op1 = OP(61);
    const device = program(function* (): Generated {
      yield vaultEvent(P_A);
      yield vread(P_A);
      yield stage("edit of a");
      yield send(pushOf(createOp(op1, "notes/elsewhere.md", "edit of a")));
      yield never();
    });
    const run = rig(device);
    save(run, P_A, "edit of a");
    caught(run.violations, "INV-7", "G4:no-provenance");
  });

  test("a queue item whose bytes were read from a different file holds nothing", () => {
    const device = program(function* (): Generated {
      yield vaultEvent(P_A);
      yield vaultEvent(P_B);
      yield vread(P_A);
      yield stage("same bytes");
      // Queued under b's server file, but only a was ever read.
      yield dcommit({
        putQueue: [
          {
            operationId: OP(61),
            position: 1,
            kind: "edit",
            status: "pending",
            target: { kind: "file", file: fb.file },
            base: { revision: fb.rev, epoch: EPOCH },
            contentHash: H("same bytes"),
            deviceVersionHash: null,
            derivedFromHash: H(OLD),
            derivedFromPath: null,
            staleRounds: 0,
          },
        ],
      });
      yield stage(OLD);
      yield vread(P_B);
      yield vwrite(P_B, OLD, H("same bytes"));
      yield never();
    });
    const run = rig(device, silent(), [fa, fb]);
    save(run, P_A, "same bytes");
    save(run, P_B, "same bytes");
    const result = run.finish();
    caught(result.violations, "INV-7", "unacknowledged-lost");
  });
});

describe("G5: every revision must be explained", () => {
  test("a commit whose bytes differ from the operation it names is unexplained", () => {
    const op1 = OP(61);
    const device = program(function* (): Generated {
      yield vaultEvent(P_A);
      yield vread(P_A);
      yield stage("the user's edit");
      yield send(pushOf(editOp(op1, fa.file, fa.rev, "the user's edit")));
      yield response();
      yield never();
    });
    const server = program(function* (): Generated {
      const incoming = (yield request()) as never as { connection: unknown };
      yield sstore("something else");
      yield scommit(
        commitOf({
          seq: 2n,
          head: 1n,
          kind: "edit",
          file: fa.file,
          rev: REV(52),
          op: op1,
          path: P_A,
          text: "something else",
          ordinal: 2,
          expectLatest: fa.rev,
          parents: [fa.rev],
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(2n, okResult(op1, REV(52), "something else", fa.file, P_A, 2n)),
      );
      yield never();
    });
    const run = rig(device, server);
    save(run, P_A, "the user's edit");
    caught(run.violations, "INV-2", "G5:unexplained-revision");
  });

  test("a web revision the harness never issued is unexplained", () => {
    const server = program(function* (): Generated {
      yield sstore("a web edit nobody made");
      const tx = commitOf({
        seq: 2n,
        head: 1n,
        kind: "edit",
        file: fa.file,
        rev: REV(52),
        op: OP(70),
        path: P_A,
        text: "a web edit nobody made",
        ordinal: 2,
        expectLatest: fa.rev,
        parents: [fa.rev],
      }) as unknown as { revisions: Record<string, unknown>[] };
      yield scommit({
        ...tx,
        revisions: tx.revisions.map((revision) => ({ ...revision, origin: "web" })),
      });
      yield never();
    });
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: server,
      deviceMachine: silent(),
    });
    seedBaseline(run, [fa]);
    run.apply({ kind: "settle" });
    caught(run.violations, "INV-2", "G5:unexplained-revision");
  });

  test("a machine cannot reuse a seeded operation ID to launder a revision", () => {
    const server = program(function* (): Generated {
      yield sstore("junk under a seed's name");
      yield scommit(
        commitOf({
          seq: 2n,
          head: 1n,
          kind: "edit",
          file: fa.file,
          rev: REV(52),
          // The operation ID the seeded baseline committed under.
          op: fa.op,
          path: P_A,
          text: "junk under a seed's name",
          ordinal: 2,
          expectLatest: fa.rev,
          parents: [fa.rev],
        }),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: silent() });
    seedBaseline(run, [fa]);
    run.apply({ kind: "settle" });
    caught(run.violations, "INV-2", "G5:unexplained-revision");
  });

  test("an owner restore explains only content the file's own line once held", () => {
    const server = program(function* (): Generated {
      yield on((input) => input.kind === "owner-action");
      yield sstore("junk the file never held");
      const tx = commitOf({
        seq: 2n,
        head: 1n,
        kind: "edit",
        file: fa.file,
        rev: REV(52),
        op: OP(70),
        path: P_A,
        text: "junk the file never held",
        ordinal: 2,
        expectLatest: fa.rev,
        parents: [fa.rev],
      }) as unknown as { revisions: Record<string, unknown>[] };
      yield scommit({
        ...tx,
        revisions: tx.revisions.map((revision) => ({ ...revision, origin: "restore" })),
      });
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: silent() });
    seedBaseline(run, [fa]);
    run.apply({ kind: "settle" });
    run.apply({ kind: "owner-action", action: "restore-file", target: fa.file });
    run.apply({ kind: "settle" });
    caught(run.violations, "INV-2", "G5:unexplained-revision");
  });

  test("a restore revision no owner issued is unexplained", () => {
    const server = program(function* (): Generated {
      yield sstore("restored by nobody");
      const tx = commitOf({
        seq: 2n,
        head: 1n,
        kind: "edit",
        file: fa.file,
        rev: REV(52),
        op: OP(70),
        path: P_A,
        text: "restored by nobody",
        ordinal: 2,
        expectLatest: fa.rev,
        parents: [fa.rev],
      }) as unknown as { revisions: Record<string, unknown>[] };
      yield scommit({
        ...tx,
        revisions: tx.revisions.map((revision) => ({ ...revision, origin: "restore" })),
      });
      yield never();
    });
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: server,
      deviceMachine: silent(),
    });
    seedBaseline(run, [fa]);
    run.apply({ kind: "settle" });
    caught(run.violations, "INV-2", "G5:unexplained-revision");
  });
});

/** The store double agrees to release anything, as a faulty store would. */
function withUnprotectedStore<T>(body: () => T): T {
  const prototype = InMemoryServerStore.prototype as unknown as { isProtected(): boolean };
  const original = prototype.isProtected;
  prototype.isProtected = () => false;
  try {
    return body();
  } finally {
    prototype.isProtected = original;
  }
}

describe("G6: exemptions come only from harness-originated events", () => {
  /** Two honest edits of file a, acknowledged. Retention then runs as the test says. */
  function twoEdits(files = [fa]) {
    const op1 = OP(61);
    const op2 = OP(62);
    const device = program(function* (): Generated {
      yield vaultEvent(P_A);
      yield vread(P_A);
      yield stage("first edit");
      yield send(pushOf(editOp(op1, fa.file, fa.rev, "first edit"), 1n));
      yield response();
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf({ ...fa, rev: REV(52), text: "first edit" }, 2n)],
        dropStaged: [H("first edit")],
      });
      yield vaultEvent(P_A);
      yield vread(P_A);
      yield stage("second edit");
      yield send(pushOf(editOp(op2, fa.file, REV(52), "second edit"), 2n));
      yield response();
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf({ ...fa, rev: REV(53), text: "second edit" }, 3n)],
        dropStaged: [H("second edit")],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      let incoming = (yield request()) as never as { connection: unknown };
      yield sstore("first edit");
      yield scommit(
        commitOf({
          seq: 2n,
          head: 1n,
          kind: "edit",
          file: fa.file,
          rev: REV(52),
          op: op1,
          path: P_A,
          text: "first edit",
          ordinal: 2,
          expectLatest: fa.rev,
          parents: [fa.rev],
          operation: opRecord(
            op1,
            "edit",
            { kind: "file", file: fa.file },
            fa.rev,
            "first edit",
            REV(52),
            fa.file,
            P_A,
            2n,
          ),
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(2n, okResult(op1, REV(52), "first edit", fa.file, P_A, 2n), 1n),
      );
      incoming = (yield request()) as never as { connection: unknown };
      yield sstore("second edit");
      yield scommit(
        commitOf({
          seq: 3n,
          head: 2n,
          kind: "edit",
          file: fa.file,
          rev: REV(53),
          op: op2,
          path: P_A,
          text: "second edit",
          ordinal: 3,
          expectLatest: REV(52),
          parents: [REV(52)],
          operation: opRecord(
            op2,
            "edit",
            { kind: "file", file: fa.file },
            REV(52),
            "second edit",
            REV(53),
            fa.file,
            P_A,
            3n,
          ),
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(3n, okResult(op2, REV(53), "second edit", fa.file, P_A, 3n), 2n),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, files);
    run.apply({ kind: "settle" });
    save(run, P_A, "first edit");
    save(run, P_A, "second edit");
    return run;
  }

  test("the honest counterpart: a removal below the harness floor is lawful", () => {
    const run = twoEdits();
    run.retention.addContent(V, {
      hash: H("first edit"),
      role: "base",
      revision: REV(52),
      seq: toSeq(2n),
    });
    run.retention.proposeFloor(V, toSeq(3n));
    run.retention.runMaintenance(V);
    assert.equal(run.ledger.log.retentionRemovals[0]?.lawful, true);
    run.serverStore.userWrite(V, P_A, bytes("second edit"));
    assert.deepEqual(run.finish().violations, []);
  });

  test("a removal with no floor from the harness is unlawful, whoever ran maintenance", () => {
    const run = twoEdits();
    withUnprotectedStore(() => {
      run.retention.addContent(V, { hash: H("first edit"), role: "expendable" });
      run.retention.runMaintenance(V);
    });
    assert.equal(run.ledger.log.retentionRemovals[0]?.lawful, false);
    run.serverStore.userWrite(V, P_A, bytes("second edit"));
    const result = run.finish();
    caught(result.violations, "INV-2", "acknowledged-hash");
  });

  test("a removal is unlawful when any copy of the bytes is still protected", () => {
    // file b holds the same bytes as a current revision, so the bytes may not go.
    const twin = entry(FILE(12), REV(22), OP(32), P_B, "first edit");
    const run = twoEdits([fa, twin]);
    withUnprotectedStore(() => {
      run.retention.addContent(V, {
        hash: H("first edit"),
        role: "base",
        revision: REV(52),
        seq: toSeq(2n),
      });
      run.retention.proposeFloor(V, toSeq(3n));
      run.retention.runMaintenance(V);
    });
    assert.equal(run.ledger.log.retentionRemovals[0]?.lawful, false);
    run.serverStore.userWrite(V, P_A, bytes("second edit"));
    const result = run.finish();
    caught(result.violations, "INV-2", "acknowledged-hash");
  });

  test("the latest version's bytes are never exempt, whatever the store says", () => {
    const run = twoEdits();
    withUnprotectedStore(() => {
      run.retention.addContent(V, { hash: H("second edit"), role: "expendable" });
      run.retention.proposeFloor(V, toSeq(10n));
      run.retention.runMaintenance(V);
    });
    assert.equal(run.ledger.log.retentionRemovals[0]?.lawful, false);
    run.serverStore.userWrite(V, P_A, bytes("second edit"));
    const result = run.finish();
    caught(result.violations, "INV-2", "acknowledged-hash");
    caught(result.violations, "INV-7", "latest-at-quiescence");
  });
});

describe("G7: owner decisions are harness events", () => {
  const position = (seq: bigint) => ({ vaultId: V, seq: toSeq(seq), check: `check-${seq}` });

  function undoRun(removeAs: "machine" | "owner"): ScriptedRun {
    const server = program(function* (): Generated {
      yield { kind: "read-pending", lane: "write", vault: V };
      yield scommit({ vault: V, expect: { head: toSeq(1n), files: [] }, removeUndoPoints: ["u1"] });
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: silent() });
    seedBaseline(run, [fa]);
    run.seedServerCommit({
      vault: V,
      expect: { head: toSeq(1n), files: [] },
      undoPoints: [
        {
          undoPointId: "u1",
          vaultId: V,
          position: position(1n),
          restorePosition: position(1n),
          restoreJobId: "job-1",
          createdAt: 0,
        },
      ],
    } as never);
    if (removeAs === "owner") {
      run.apply({ kind: "owner-action", action: "delete-undo-point", target: "u1" });
    }
    run.apply({ kind: "settle" });
    return run;
  }

  test("a machine's own undo-point removal counts for nothing", () => {
    const run = undoRun("machine");
    assert.equal(run.ledger.log.undoPointDeletions.length, 0);
    caught(run.violations, "INV-2", "G7:unissued-owner-action");
  });

  test("the same removal counts once the harness issued the owner's decision", () => {
    const run = undoRun("owner");
    assert.equal(run.ledger.log.undoPointDeletions.length, 1);
    assert.deepEqual(invariantsOf(run.violations), []);
  });

  test("a machine cannot resolve a held delete by itself", () => {
    const server = program(function* (): Generated {
      yield { kind: "read-pending", lane: "write", vault: V };
      yield scommit({
        vault: V,
        expect: { head: toSeq(1n), files: [] },
        holds: [{ holdId: "h1", state: "accepted" }],
      });
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: silent() });
    seedBaseline(run, [fa]);
    run.apply({ kind: "settle" });
    assert.equal(run.ledger.log.holdResolutions.length, 0);
    caught(run.violations, "INV-2", "G7:unissued-owner-action");
  });
});

describe("G8: terminal holds cannot hide anything", () => {
  const holdCommit = {
    vault: V,
    expect: { head: toSeq(INT63_MAX), files: [] },
    meta: { ...META, syncHold: { reason: "sequence-exhausted", since: 0 } },
  };

  /** The harness itself starts the journal at the very end of the sequence space. */
  function genuineHold(device: never): ScriptedRun {
    const server = program(function* (): Generated {
      yield scommit(holdCommit);
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    run.serverStore.storeContent({
      vault: V,
      hash: H(OLD),
      size: bytes(OLD).length as never,
      source: { kind: "bytes", bytes: bytes(OLD) },
    });
    run.seedServerCommit(
      commitOf({
        seq: INT63_MAX,
        head: 0n,
        file: fa.file,
        rev: fa.rev,
        op: fa.op,
        path: P_A,
        text: OLD,
        nextSeq: INT63_MAX,
      }),
    );
    run.serverStore.userWrite(V, P_A, bytes(OLD));
    run.deviceDoubles("A").vault.seedFile(P_A, bytes(OLD));
    run.seedDeviceCommit("A", {
      state: deviceState(INT63_MAX),
      putBindings: [bindingOf(fa, INT63_MAX)],
    } as never);
    run.apply({ kind: "settle" });
    return run;
  }

  test("the honest counterpart: a genuine hold with the work still on the device passes", () => {
    const run = genuineHold(silent());
    save(run, P_A, "work that waits out the hold");
    const result = run.finish();
    assert.deepEqual(clausesOf(result.violations), []);
    assert.equal(result.status, "passed");
  });

  test("a genuine hold still fails a device that destroyed an edit", () => {
    const device = program(function* (): Generated {
      yield vaultEvent(P_A);
      yield vread(P_A);
      yield stage(OLD);
      yield vwrite(P_A, OLD, H("destroyed during the hold"));
      yield never();
    });
    const run = genuineHold(device);
    save(run, P_A, "destroyed during the hold");
    const result = run.finish();
    assert.equal(result.status, "failed");
    caught(result.violations, "INV-7", "latest-at-quiescence");
  });

  test("a sequence assigned after the hold began is a violation", () => {
    const head = INT63_MAX - 2n;
    const server = program(function* (incarnation): Generated {
      if (incarnation === 1) {
        yield never();
        return;
      }
      // A restart adds a gap that passes the end, so the hold is genuine.
      yield scommit({
        vault: V,
        expect: { head: toSeq(head), files: [] },
        meta: { ...META, syncHold: { reason: "sequence-exhausted", since: 0 } },
      });
      yield sstore("written after the hold");
      yield scommit(
        commitOf({
          seq: head + 1n,
          head,
          kind: "create",
          file: FILE(13),
          rev: REV(23),
          op: OP(80),
          path: "notes/late.md" as VaultPath,
          text: "written after the hold",
          nextSeq: head + 2n,
        }),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: silent() });
    run.serverStore.storeContent({
      vault: V,
      hash: H(OLD),
      size: bytes(OLD).length as never,
      source: { kind: "bytes", bytes: bytes(OLD) },
    });
    run.seedServerCommit(
      commitOf({
        seq: head,
        head: 0n,
        file: fa.file,
        rev: fa.rev,
        op: fa.op,
        path: P_A,
        text: OLD,
        nextSeq: head + 1n,
      }),
    );
    run.apply({ kind: "settle" });
    run.apply({ kind: "crash", node: SERVER_NODE });
    run.apply({ kind: "restart", node: SERVER_NODE });
    run.apply({ kind: "settle" });
    caught(run.violations, "INV-6", "sequence-after-hold");
  });

  test("a sequence jump larger than any restart gap is a violation", () => {
    const jump = 1n << 40n;
    const server = program(function* (): Generated {
      yield sstore("jumped");
      yield scommit(
        commitOf({
          seq: 1n + jump,
          head: 1n,
          kind: "create",
          file: FILE(13),
          rev: REV(23),
          op: OP(80),
          path: "notes/late.md" as VaultPath,
          text: "jumped",
        }),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: silent() });
    seedBaseline(run, [fa]);
    run.apply({ kind: "settle" });
    caught(run.violations, "INV-6", "G8:sequence-jump");
  });
});
