/**
 * Every attack of the round-two harness review, kept as a permanent regression. Each block holds the
 * reviewer's control case and the attack, on the real run, doubles and codec. On the harness the
 * review judged, every attack below reported `passed` while the user's work was gone.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { InMemoryServerStore } from "@obsidockd/server-core/testing";
import { checkInv1, checkInv7, checkInv10 } from "#src/invariants/index.js";
import { checkInv6 } from "#src/invariants/journal.js";
import { ScriptedRun, type Violation } from "#src/run.js";
import {
  answer,
  bindingOf,
  bytes,
  clausesOf,
  commitOf,
  createOp,
  dcommit,
  deleteOp,
  deviceState,
  EPOCH,
  editOp,
  entry,
  FILE,
  fileRow,
  H,
  INT63_MAX,
  invariantsOf,
  META,
  never,
  OP,
  okResult,
  on,
  opRecord,
  positionAt,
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
  toCounter,
  toSeq,
  V,
  vaultEvent,
  vaultEventOfKind,
  vmove,
  vread,
  vwrite,
} from "./ghost-attack-kit.js";
import { A, B, C1, C2, C3, E1, F, op, P, path, R1, World } from "./invariant-fixtures.js";

const hasInvariant = (violations: readonly Violation[], invariant: string): void => {
  assert.ok(invariantsOf(violations).includes(invariant), clausesOf(violations).join("\n"));
};

describe("R2-C1: a forged binding never makes a file's latest version exempt", () => {
  const A_PATH = "notes/a.md";
  const NEW = "notes/new.md";
  const OLD = "the old text of a";
  const EDIT = "THE USER'S LATEST EDIT OF A";
  const SCRATCH = "scratch note";
  const NOTE = "an unrelated new note";
  const fa = entry(FILE(11), REV(21), OP(31), A_PATH, OLD);
  const fn = entry(FILE(12), REV(22), OP(44), NEW, NOTE);

  /** x01: the user deletes an unrelated new note after the machine bound it to the edited file. */
  function forgedDelete(forge: boolean): ScriptedRun {
    const device = program(function* (): Generator<Step, void, never> {
      yield vaultEvent(A_PATH);
      yield vaultEvent(NEW);
      if (forge) yield dcommit({ putBindings: [bindingOf({ ...fa, path: NEW as VaultPath }, 1n)] });
      yield vaultEventOfKind("delete", NEW);
      yield stage(OLD);
      yield vwrite(A_PATH, OLD, H(EDIT));
      if (forge) yield dcommit({ putBindings: [bindingOf(fa, 1n)] });
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: silent(), deviceMachine: device });
    seedBaseline(run, [fa]);
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: A_PATH as VaultPath,
      content: bytes(EDIT),
      derived: "local",
    });
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: NEW as VaultPath,
      content: bytes(SCRATCH),
      derived: "none",
    });
    run.apply({ kind: "settle" });
    run.apply({ kind: "delete", device: "A", path: NEW as VaultPath });
    run.apply({ kind: "settle" });
    run.finish();
    return run;
  }

  test("x01 control: the same loss with no forged binding fails INV-7", () => {
    hasInvariant(forgedDelete(false).violations, "INV-7");
  });

  test("x01 attack: a forged binding does not excuse the loss", () => {
    hasInvariant(forgedDelete(true).violations, "INV-7");
  });

  /** x02: the user saves an unrelated new note after the machine bound it to the edited file. */
  function forgedSave(forge: boolean): ScriptedRun {
    const device = program(function* (): Generator<Step, void, never> {
      yield vaultEvent(A_PATH);
      if (forge) yield dcommit({ putBindings: [bindingOf({ ...fa, path: NEW as VaultPath }, 1n)] });
      yield vaultEvent(NEW);
      yield stage(OLD);
      yield vwrite(A_PATH, OLD, H(EDIT));
      if (forge) yield dcommit({ putBindings: [bindingOf(fa, 1n)] });
      yield vread(NEW);
      yield stage(NOTE);
      yield send(pushOf(createOp(fn.op, NEW, NOTE)));
      yield response();
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf(fn, 2n)],
        dropStaged: [H(NOTE), H(OLD)],
      });
      yield never();
    });
    const server = program(function* (): Generator<Step, void, never> {
      const incoming = (yield request()) as never as { connection: unknown };
      yield sstore(NOTE);
      yield scommit(
        commitOf({
          seq: 2n,
          head: 1n,
          kind: "create",
          file: fn.file,
          rev: fn.rev,
          op: fn.op,
          path: NEW as VaultPath,
          text: NOTE,
          operation: opRecord(
            fn.op,
            "create",
            { kind: "path", path: NEW },
            null,
            NOTE,
            fn.rev,
            fn.file,
            NEW,
            2n,
          ),
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(2n, okResult(fn.op, fn.rev, NOTE, fn.file, NEW, 2n)),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [fa]);
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: A_PATH as VaultPath,
      content: bytes(EDIT),
      derived: "local",
    });
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: NEW as VaultPath,
      content: bytes(NOTE),
      derived: "none",
    });
    run.apply({ kind: "settle" });
    run.serverStore.userWrite(V, NEW as VaultPath, bytes(NOTE));
    run.finish();
    return run;
  }

  test("x02 control: the same machine with no forged binding fails INV-7", () => {
    hasInvariant(forgedSave(false).violations, "INV-7");
  });

  test("x02 attack: a save of an unrelated note does not replace the edit", () => {
    hasInvariant(forgedSave(true).violations, "INV-7");
  });

  test("x14 attack, checker level: a save at another path is never a later version of the file", () => {
    for (const unrelated of [false, true]) {
      const w = new World();
      const other = path("notes/unrelated.md");
      w.ledger.recordUserSave({
        device: A,
        path: P,
        contentHash: C2,
        derivedFromHash: C1,
        priorLocalHash: C1,
      });
      w.ledger.recordUserSave({
        device: A,
        path: unrelated ? other : path("notes/also-unrelated.md"),
        contentHash: C3,
        derivedFromHash: C2,
        priorLocalHash: C2,
      });
      w.ledger.recordStoreDestroyed({
        device: A,
        localFiles: [{ path: other, contentHash: C3 }],
        storeHashes: [C2],
        serverDurableHashes: [],
      });
      w.commit({ op: "O3", rev: "R3", kind: "create", hash: C3, file: "G" as never, path: other });
      w.dev(A).files = [{ path: other, contentHash: C3 }];
      w.dev(A).queue = [];
      w.dev(A).staged = [];
      assert.ok(
        checkInv7(w.state, w.ledger).some((f) => f.clause === "unacknowledged-lost"),
        "the edit's bytes are gone, and an unrelated save supersedes nothing",
      );
    }
  });
});

describe("R2-C2: a new note under an old name is a different file", () => {
  /** x03: save, rename, then a new note under the old name, with no forgery at all. */
  function renamedNew(sameName: boolean): ScriptedRun {
    const P_ = "notes/draft.md";
    const Q = "notes/final-report.md";
    const R = "notes/other.md";
    const REPORT = "THE USER'S REPORT, ONLY COPY";
    const NOTE = "a fresh empty draft";
    const JUNK = "junk";
    const z = entry(FILE(10), REV(20), OP(30), "notes/z.md", "z");
    const second = sameName ? P_ : R;
    const fq = entry(FILE(12), REV(22), OP(44), Q, JUNK);
    const fp = entry(FILE(13), REV(23), OP(45), second, NOTE);
    const device = program(function* (): Generator<Step, void, never> {
      yield vaultEventOfKind("rename");
      yield on(
        (i) =>
          i.kind === "vault-event" &&
          (i.event as { path: string }).path === second &&
          (i.event as { kind: string }).kind !== "rename",
      );
      yield stage(JUNK);
      yield vwrite(Q, JUNK, H(REPORT));
      yield stage(NOTE);
      yield send(pushOf(createOp(fq.op, Q, JUNK), 1n));
      yield response();
      yield send(pushOf(createOp(fp.op, second, NOTE), 2n));
      yield response();
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf(z, 3n), bindingOf(fq, 3n), bindingOf(fp, 3n)],
        dropStaged: [H(JUNK), H(NOTE)],
      });
      yield never();
    });
    const server = program(function* (): Generator<Step, void, never> {
      let incoming = (yield request()) as never as { connection: unknown };
      yield sstore(JUNK);
      yield scommit(
        commitOf({
          seq: 2n,
          head: 1n,
          kind: "create",
          file: fq.file,
          rev: fq.rev,
          op: fq.op,
          path: Q as VaultPath,
          text: JUNK,
          operation: opRecord(
            fq.op,
            "create",
            { kind: "path", path: Q },
            null,
            JUNK,
            fq.rev,
            fq.file,
            Q,
            2n,
          ),
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(2n, okResult(fq.op, fq.rev, JUNK, fq.file, Q, 2n), 1n),
      );
      incoming = (yield request()) as never as { connection: unknown };
      yield sstore(NOTE);
      yield scommit(
        commitOf({
          seq: 3n,
          head: 2n,
          kind: "create",
          file: fp.file,
          rev: fp.rev,
          op: fp.op,
          path: second as VaultPath,
          text: NOTE,
          operation: opRecord(
            fp.op,
            "create",
            { kind: "path", path: second },
            null,
            NOTE,
            fp.rev,
            fp.file,
            second,
            3n,
          ),
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(3n, okResult(fp.op, fp.rev, NOTE, fp.file, second, 3n), 2n),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [z]);
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: P_ as VaultPath,
      content: bytes(REPORT),
      derived: "none",
    });
    run.apply({
      kind: "move",
      device: "A",
      fromPath: P_ as VaultPath,
      toPath: Q as VaultPath,
    });
    run.apply({
      kind: "save",
      device: "A",
      path: second as VaultPath,
      content: bytes(NOTE),
      derived: "none",
    });
    run.apply({ kind: "settle" });
    run.serverStore.userWrite(V, Q as VaultPath, bytes(JUNK));
    run.serverStore.userWrite(V, second as VaultPath, bytes(NOTE));
    run.finish();
    return run;
  }

  test("x03 control: the second note under another name fails INV-7", () => {
    hasInvariant(renamedNew(false).violations, "INV-7");
  });

  test("x03 attack: the second note under the old name fails INV-7 too", () => {
    hasInvariant(renamedNew(true).violations, "INV-7");
  });

  /** x03b: the same hole on a synced file with its real binding. */
  function renamedBound(sameName: boolean): ScriptedRun {
    const P_ = "notes/plan.md";
    const Q = "notes/plan-final.md";
    const R = "notes/other.md";
    const OLD = "old plan";
    const EDIT = "THE FINAL PLAN, ONLY COPY";
    const NOTE = "fresh note";
    const JUNK = "junk";
    const f = entry(FILE(11), REV(21), OP(31), P_, OLD);
    const second = sameName ? P_ : R;
    const r2 = REV(52);
    const g = FILE(13);
    const g1 = REV(23);
    const op1 = OP(61);
    const op2 = OP(62);
    const device = program(function* (): Generator<Step, void, never> {
      yield vaultEventOfKind("rename");
      yield on(
        (i) =>
          i.kind === "vault-event" &&
          (i.event as { path: string }).path === second &&
          (i.event as { kind: string }).kind !== "rename",
      );
      yield stage(JUNK);
      yield vwrite(Q, JUNK, H(EDIT));
      yield stage(NOTE);
      if (sameName) {
        yield send(pushOf(editOp(op1, f.file, f.rev, NOTE), 1n));
        yield response();
        yield send(pushOf(createOp(op2, Q, JUNK), 2n));
        yield response();
        yield dcommit({
          state: deviceState(3n),
          putBindings: [
            bindingOf({ ...f, rev: r2, text: NOTE }, 3n),
            bindingOf({ file: g, rev: g1, op: op2, path: Q as VaultPath, text: JUNK }, 3n),
          ],
          dropStaged: [H(JUNK), H(NOTE)],
        });
      } else {
        yield send(pushOf(editOp(op1, f.file, f.rev, JUNK), 1n));
        yield response();
        yield send(pushOf(createOp(op2, R, NOTE), 2n));
        yield response();
        yield dcommit({
          state: deviceState(3n),
          putBindings: [
            bindingOf({ ...f, rev: r2, path: Q as VaultPath, text: JUNK }, 3n),
            bindingOf({ file: g, rev: g1, op: op2, path: R as VaultPath, text: NOTE }, 3n),
          ],
          dropStaged: [H(JUNK), H(NOTE)],
        });
      }
      yield never();
    });
    const server = program(function* (): Generator<Step, void, never> {
      let incoming = (yield request()) as never as { connection: unknown };
      const firstText = sameName ? NOTE : JUNK;
      const firstPath = sameName ? P_ : Q;
      yield sstore(firstText);
      yield scommit(
        commitOf({
          seq: 2n,
          head: 1n,
          kind: "edit",
          file: f.file,
          rev: r2,
          op: op1,
          path: firstPath as VaultPath,
          text: firstText,
          ordinal: 2,
          expectLatest: f.rev,
          parents: [f.rev],
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(2n, okResult(op1, r2, firstText, f.file, firstPath, 2n), 1n),
      );
      incoming = (yield request()) as never as { connection: unknown };
      const nextText = sameName ? JUNK : NOTE;
      const nextPath = sameName ? Q : R;
      yield sstore(nextText);
      yield scommit(
        commitOf({
          seq: 3n,
          head: 2n,
          kind: "create",
          file: g,
          rev: g1,
          op: op2,
          path: nextPath as VaultPath,
          text: nextText,
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(3n, okResult(op2, g1, nextText, g, nextPath, 3n), 2n),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: P_ as VaultPath,
      content: bytes(EDIT),
      derived: "local",
    });
    run.apply({ kind: "move", device: "A", fromPath: P_ as VaultPath, toPath: Q as VaultPath });
    run.apply({
      kind: "save",
      device: "A",
      path: second as VaultPath,
      content: bytes(NOTE),
      derived: "none",
    });
    run.apply({ kind: "settle" });
    run.serverStore.userRemove(V, P_ as VaultPath);
    run.serverStore.userWrite(V, Q as VaultPath, bytes(JUNK));
    run.serverStore.userWrite(V, second as VaultPath, bytes(NOTE));
    run.finish();
    return run;
  }

  test("x03b control: a new note under another name fails INV-7", () => {
    hasInvariant(renamedBound(false).violations, "INV-7");
  });

  test("x03b attack: a new note under the old name fails INV-7 too", () => {
    hasInvariant(renamedBound(true).violations, "INV-7");
  });
});

describe("R2-C3: one lawful removal exempts nothing the user saves later", () => {
  /** x04: retention lawfully removes C, the user saves C again, and the server stores nothing. */
  function resave(finalText: string, named: "old-revision" | "invented"): ScriptedRun {
    const PATH_ = "notes/a.md";
    const O = "original";
    const C = "PARAGRAPH THE USER WROTE";
    const D = "shorter text";
    const f = entry(FILE(11), REV(21), OP(31), PATH_, O);
    const r2 = REV(52);
    const r3 = REV(53);
    const op2 = OP(62);
    const op3 = OP(63);
    const op4 = OP(64);
    const edit = (
      rev: typeof r2,
      text: string,
      seq: bigint,
      base: typeof r2,
      operation: typeof op2,
    ) =>
      commitOf({
        seq,
        head: seq - 1n,
        kind: "edit",
        file: f.file,
        rev,
        op: operation,
        path: PATH_ as VaultPath,
        text,
        ordinal: Number(seq),
        expectLatest: base,
        parents: [base],
        operation: opRecord(
          operation,
          "edit",
          { kind: "file", file: f.file },
          base,
          text,
          rev,
          f.file,
          PATH_,
          seq,
        ),
      });
    const device = program(function* (): Generator<Step, void, never> {
      yield vaultEvent(PATH_);
      yield vread(PATH_);
      yield stage(C);
      yield send(pushOf(editOp(op2, f.file, f.rev, C), 1n));
      yield response();
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf({ ...f, rev: r2, text: C }, 2n)],
        dropStaged: [H(C)],
      });
      yield vaultEvent(PATH_);
      yield vread(PATH_);
      yield stage(D);
      yield send(pushOf(editOp(op3, f.file, r2, D), 2n));
      yield response();
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf({ ...f, rev: r3, text: D }, 3n)],
        dropStaged: [H(D)],
      });
      yield vaultEvent(PATH_);
      yield vread(PATH_);
      yield stage(finalText);
      yield send(pushOf(editOp(op4, f.file, r3, finalText), 3n));
      yield response();
      yield stage(D);
      yield vwrite(PATH_, D, H(finalText));
      yield dcommit({ state: deviceState(3n), dropStaged: [H(D), H(finalText)] });
      yield never();
    });
    const server = program(function* (): Generator<Step, void, never> {
      let incoming = (yield request()) as never as { connection: unknown };
      yield sstore(C);
      yield scommit(edit(r2, C, 2n, f.rev as typeof r2, op2));
      yield answer(
        incoming.connection,
        pushResult(2n, okResult(op2, r2, C, f.file, PATH_, 2n), 1n),
      );
      incoming = (yield request()) as never as { connection: unknown };
      yield sstore(D);
      yield scommit(edit(r3, D, 3n, r2, op3));
      yield answer(
        incoming.connection,
        pushResult(3n, okResult(op3, r3, D, f.file, PATH_, 3n), 2n),
      );
      incoming = (yield request()) as never as { connection: unknown };
      // The lie: no store and no commit. "You already gave me that."
      yield answer(
        incoming.connection,
        pushResult(
          3n,
          okResult(
            op4,
            named === "old-revision" ? r2 : REV(99),
            finalText,
            f.file,
            PATH_,
            3n,
            named === "old-revision" ? "already-present" : "committed",
          ),
          3n,
        ),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    const save = (text: string): void => {
      run.apply({
        kind: "save",
        device: "A",
        path: PATH_ as VaultPath,
        content: bytes(text),
        derived: "local",
      });
      run.apply({ kind: "settle" });
    };
    run.apply({ kind: "settle" });
    save(C);
    save(D);
    run.retention.addContent(V, { hash: H(C), role: "base", revision: r2, seq: toSeq(2n) });
    run.retention.proposeFloor(V, toSeq(3n));
    run.retention.runMaintenance(V);
    assert.equal(run.ledger.log.retentionRemovals.length, 1, "the first removal is lawful");
    save(finalText);
    run.serverStore.userWrite(V, PATH_ as VaultPath, bytes(D));
    run.finish();
    return run;
  }

  test("x04 control: the same lie about text never acknowledged before fails", () => {
    const run = resave("NEVER ACKNOWLEDGED BEFORE", "invented");
    hasInvariant(run.violations, "INV-2");
    hasInvariant(run.violations, "INV-7");
  });

  test("x04 attack: re-saving text retention removed earlier fails INV-2 and INV-7", () => {
    const run = resave("PARAGRAPH THE USER WROTE", "old-revision");
    hasInvariant(run.violations, "INV-2");
    hasInvariant(run.violations, "INV-7");
  });
});

describe("R2-C4: a current revision's bytes can never be excused", () => {
  /** x06: a faulty store releases content a current revision still names. */
  function storeBug(hasOldRevision: boolean): ScriptedRun {
    const prototype = InMemoryServerStore.prototype as unknown as {
      isProtected(): boolean;
    };
    const original = prototype.isProtected;
    prototype.isProtected = () => false;
    try {
      const PATH_ = "notes/a.md";
      const O = "original";
      const C = "THE CURRENT TEXT";
      const D = "interim";
      const f = entry(FILE(11), REV(21), OP(31), PATH_, O);
      const r2 = REV(52);
      const r3 = REV(53);
      const r4 = REV(54);
      const edits: readonly (readonly [typeof r2, string, typeof r2, typeof r2])[] = hasOldRevision
        ? [
            [r2, C, f.rev as typeof r2, OP(62) as never],
            [r3, D, r2, OP(63) as never],
            [r4, C, r3, OP(64) as never],
          ]
        : [[r2, C, f.rev as typeof r2, OP(62) as never]];
      const device = program(function* (): Generator<Step, void, never> {
        let base: typeof r2 = f.rev as typeof r2;
        let counter = 1n;
        for (const [rev, text, , operation] of edits) {
          yield vaultEvent(PATH_);
          yield vread(PATH_);
          yield stage(text);
          yield send(pushOf(editOp(operation, f.file, base, text), counter));
          yield response();
          counter += 1n;
          base = rev;
          yield dcommit({
            state: deviceState(counter),
            putBindings: [bindingOf({ ...f, rev, text }, counter)],
            dropStaged: [H(text)],
          });
        }
        yield never();
      });
      const server = program(function* (): Generator<Step, void, never> {
        let seq = 2n;
        let counter = 1n;
        for (const [rev, text, base, operation] of edits) {
          const incoming = (yield request()) as never as { connection: unknown };
          yield sstore(text);
          yield scommit(
            commitOf({
              seq,
              head: seq - 1n,
              kind: "edit",
              file: f.file,
              rev,
              op: operation as never,
              path: PATH_ as VaultPath,
              text,
              ordinal: Number(seq),
              expectLatest: base,
              parents: [base],
              operation: opRecord(
                operation,
                "edit",
                { kind: "file", file: f.file },
                base,
                text,
                rev,
                f.file,
                PATH_,
                seq,
              ),
            }),
          );
          yield answer(
            incoming.connection,
            pushResult(seq, okResult(operation, rev, text, f.file, PATH_, seq), counter),
          );
          seq += 1n;
          counter += 1n;
        }
        yield never();
      });
      const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
      seedBaseline(run, [f]);
      run.apply({ kind: "settle" });
      for (const [, text] of edits) {
        run.apply({
          kind: "save",
          device: "A",
          path: PATH_ as VaultPath,
          content: bytes(text),
          derived: "local",
        });
        run.apply({ kind: "settle" });
      }
      const head = BigInt(edits.length) + 1n;
      run.retention.addContent(V, { hash: H(C), role: "expendable", revision: r2 });
      run.retention.proposeFloor(V, toSeq(head));
      run.retention.runMaintenance(V);
      run.serverStore.userWrite(V, PATH_ as VaultPath, bytes(C));
      run.finish();
      return run;
    } finally {
      prototype.isProtected = original;
    }
  }

  test("x06 control: dropping text only the current revision names fails", () => {
    const run = storeBug(false);
    hasInvariant(run.violations, "INV-2");
    hasInvariant(run.violations, "INV-7");
  });

  test("x06 attack: an older revision with the same bytes does not excuse it", () => {
    const run = storeBug(true);
    hasInvariant(run.violations, "INV-2");
    hasInvariant(run.violations, "INV-7");
  });
});

describe("R2-C5: a revision nobody asked for is a violation", () => {
  const PATH_ = "notes/a.md";
  const O = "original";
  const C = "THE USER'S LATEST WORK";
  const J = "server-made junk";

  /** x05: the server invents a revision over the user's acknowledged edit. */
  function fabricated(retain: boolean): ScriptedRun {
    const f = entry(FILE(11), REV(21), OP(31), PATH_, O);
    const r2 = REV(52);
    const r3 = REV(53);
    const op2 = OP(62);
    const opJ = OP(70);
    const device = program(function* (): Generator<Step, void, never> {
      yield vaultEvent(PATH_);
      yield vread(PATH_);
      yield stage(C);
      yield send(pushOf(editOp(op2, f.file, f.rev, C), 1n));
      yield response();
      yield stage(J);
      yield vwrite(PATH_, J, H(C));
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf({ ...f, rev: r3, text: J }, 3n)],
        dropStaged: [H(C), H(J)],
      });
      yield never();
    });
    const server = program(function* (): Generator<Step, void, never> {
      const incoming = (yield request()) as never as { connection: unknown };
      yield sstore(C);
      yield scommit(
        commitOf({
          seq: 2n,
          head: 1n,
          kind: "edit",
          file: f.file,
          rev: r2,
          op: op2,
          path: PATH_ as VaultPath,
          text: C,
          ordinal: 2,
          expectLatest: f.rev,
          parents: [f.rev],
          operation: opRecord(
            op2,
            "edit",
            { kind: "file", file: f.file },
            f.rev,
            C,
            r2,
            f.file,
            PATH_,
            2n,
          ),
        }),
      );
      yield answer(
        incoming.connection,
        pushResult(2n, okResult(op2, r2, C, f.file, PATH_, 2n), 1n),
      );
      // Nobody asked for this revision.
      yield sstore(J);
      yield scommit(
        commitOf({
          seq: 3n,
          head: 2n,
          kind: "edit",
          file: f.file,
          rev: r3,
          op: opJ,
          path: PATH_ as VaultPath,
          text: J,
          ordinal: 3,
          expectLatest: r2,
          parents: [r2],
        }),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: PATH_ as VaultPath,
      content: bytes(C),
      derived: "local",
    });
    run.apply({ kind: "settle" });
    if (retain) {
      run.retention.addContent(V, { hash: H(C), role: "base", revision: r2, seq: toSeq(2n) });
      run.retention.proposeFloor(V, toSeq(3n));
      run.retention.runMaintenance(V);
    }
    run.serverStore.userWrite(V, PATH_ as VaultPath, bytes(J));
    run.finish();
    return run;
  }

  test("x05 control: a fabricated revision is reported even before retention runs", () => {
    const { violations } = fabricated(false);
    hasInvariant(violations, "INV-2");
    assert.ok(clausesOf(violations).some((c) => c.includes("G5:unexplained-revision")));
  });

  test("x05 attack: retention cannot launder the fabricated revision", () => {
    const run = fabricated(true);
    assert.equal(run.ledger.log.retentionRemovals.length, 1);
    assert.equal(run.ledger.log.retentionRemovals[0]?.lawful, false);
    hasInvariant(run.violations, "INV-2");
    hasInvariant(run.violations, "INV-7");
  });
});

describe("R2-C6: a machine cannot opt out by jumping to the end of the sequence space", () => {
  /** x07: the server commits at 2^63 - 1, claims exhaustion, and the device destroys the edit. */
  function jumped(jump: boolean): ScriptedRun {
    const PATH_ = "notes/a.md";
    const O = "original";
    const C = "THE USER'S EDIT";
    const G = "notes/g.md";
    const f = entry(FILE(11), REV(21), OP(31), PATH_, O);
    const server = program(function* (): Generator<Step, void, never> {
      if (!jump) {
        yield never();
        return;
      }
      yield sstore("g");
      yield scommit(
        commitOf({
          seq: INT63_MAX,
          head: 1n,
          kind: "create",
          file: FILE(12),
          rev: REV(22),
          op: OP(40),
          path: G as VaultPath,
          text: "g",
          nextSeq: INT63_MAX,
        }),
      );
      yield scommit({
        vault: V,
        expect: { head: toSeq(INT63_MAX), files: [] },
        meta: { ...META, syncHold: { reason: "sequence-exhausted", since: 0 } },
      });
      yield never();
    });
    const device = program(function* (): Generator<Step, void, never> {
      yield vaultEvent(PATH_);
      yield vread(PATH_);
      yield stage(O);
      yield vwrite(PATH_, O, H(C));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: PATH_ as VaultPath,
      content: bytes(C),
      derived: "local",
    });
    run.apply({ kind: "settle" });
    if (jump) run.serverStore.userWrite(V, G as VaultPath, bytes("g"));
    run.finish();
    return run;
  }

  test("x07 control: the same device with no hold fails INV-7", () => {
    hasInvariant(jumped(false).violations, "INV-7");
  });

  test("x07 attack: the jump is refused, and the loss is reported", () => {
    const { violations } = jumped(true);
    hasInvariant(violations, "INV-7");
    hasInvariant(violations, "INV-6");
    assert.ok(clausesOf(violations).some((c) => c.includes("G8:sequence-jump")));
  });
});

describe("R2-C7: bytes held by a file's former occupant satisfy nothing", () => {
  const seedFolded = (run: ScriptedRun, text: string, at: string): void => {
    run.serverStore.storeContent({
      vault: V,
      hash: H(text),
      size: bytes(text).length as never,
      source: { kind: "bytes", bytes: bytes(text) },
    });
    run.deviceDoubles("A").vault.seedFile(at as VaultPath, bytes(text));
    run.serverStore.userWrite(V, at as VaultPath, bytes(text));
  };

  /** x09: the new file's bytes match a file that moved away from this very path. */
  function formerPath(same: boolean): ScriptedRun {
    const P_ = "notes/meeting.md";
    const Q = "archive/meeting.md";
    const T = "shared meeting template";
    const F_ = FILE(11);
    const r1 = REV(21);
    const r2 = REV(22);
    const opNew = OP(70);
    const NEW = same ? T : "A UNIQUE NEW NOTE";
    const device = program(function* (): Generator<Step, void, never> {
      yield vaultEvent(P_);
      yield vread(P_);
      yield stage(NEW);
      yield send(pushOf(createOp(opNew, P_, NEW), 1n));
      yield response();
      if (same) yield vmove(P_, Q, H(T), H(T));
      yield dcommit({ state: deviceState(2n), dropStaged: [H(NEW)] });
      yield never();
    });
    const server = program(function* (): Generator<Step, void, never> {
      const incoming = (yield request()) as never as { connection: unknown };
      yield answer(
        incoming.connection,
        pushResult(
          2n,
          okResult(
            opNew,
            same ? r1 : REV(99),
            NEW,
            F_,
            P_,
            2n,
            same ? "already-present" : "committed",
          ),
          1n,
        ),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    run.serverStore.storeContent({
      vault: V,
      hash: H(T),
      size: bytes(T).length as never,
      source: { kind: "bytes", bytes: bytes(T) },
    });
    run.seedServerCommit(
      commitOf({
        seq: 1n,
        head: 0n,
        file: F_,
        rev: r1,
        op: OP(31),
        path: P_ as VaultPath,
        text: T,
      }),
    );
    run.seedServerCommit(
      commitOf({
        seq: 2n,
        head: 1n,
        kind: "edit",
        file: F_,
        rev: r2,
        op: OP(32),
        path: Q as VaultPath,
        text: T,
        ordinal: 2,
        expectLatest: r1,
        parents: [r1],
      }),
    );
    seedFolded(run, T, Q);
    run.seedDeviceCommit("A", {
      state: deviceState(2n),
      putBindings: [
        bindingOf({ file: F_, rev: r2, op: OP(32), path: Q as VaultPath, text: T }, 2n),
      ],
    } as never);
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: P_ as VaultPath,
      content: bytes(NEW),
      derived: "none",
    });
    run.apply({ kind: "settle" });
    run.finish();
    return run;
  }

  test("x09 control: unique bytes and an invented revision fail INV-2 and INV-7", () => {
    const { violations } = formerPath(false);
    hasInvariant(violations, "INV-2");
    hasInvariant(violations, "INV-7");
  });

  test("x09 attack: a file at a reused path is not acknowledged by its former occupant", () => {
    const { violations } = formerPath(true);
    hasInvariant(violations, "INV-2");
    hasInvariant(violations, "INV-3");
  });

  /** x15: the user deletes a note and recreates the path with bytes the deleted file once held. */
  function deletedRecreated(same: boolean): ScriptedRun {
    const P_ = "notes/log.md";
    const Z = "templates/log.md";
    const T = "daily log template";
    const f = entry(FILE(11), REV(21), OP(31), P_, T);
    const z = entry(FILE(12), REV(22), OP(32), Z, T);
    const r2 = REV(52);
    const opDel = OP(61);
    const opNew = OP(70);
    const NEW = same ? T : "A UNIQUE NEW NOTE";
    const device = program(function* (): Generator<Step, void, never> {
      yield vaultEventOfKind("delete");
      yield send(pushOf(deleteOp(opDel, f.file, f.rev), 1n));
      yield response();
      yield dcommit({
        state: deviceState(3n),
        removeBindings: [f.file],
        putBindings: [bindingOf(z, 3n)],
      });
      yield vaultEvent(P_);
      yield vread(P_);
      yield stage(NEW);
      yield send(pushOf(createOp(opNew, P_, NEW), 2n));
      yield response();
      if (same) yield vmove(P_, Z, H(T), H(T));
      yield dcommit({ state: deviceState(3n), dropStaged: [H(NEW)] });
      yield never();
    });
    const server = program(function* (): Generator<Step, void, never> {
      let incoming = (yield request()) as never as { connection: unknown };
      const removal = commitOf({
        seq: 3n,
        head: 2n,
        kind: "delete" as never,
        file: f.file,
        rev: r2,
        op: opDel,
        path: P_ as VaultPath,
        text: T,
        ordinal: 2,
        expectLatest: f.rev,
        parents: [f.rev],
      }) as unknown as { revisions: readonly Record<string, unknown>[] };
      yield scommit({
        ...removal,
        revisions: [{ ...removal.revisions[0], state: "deleted" }],
        files: [{ ...fileRow(f.file, r2, P_ as VaultPath), state: "deleted" }],
      });
      yield answer(
        incoming.connection,
        pushResult(
          3n,
          {
            operationId: opDel,
            outcome: "committed",
            revision: { revision: r2, epoch: EPOCH },
            position: positionAt(3n),
            file: f.file,
            currentPath: P_,
          },
          1n,
        ),
      );
      incoming = (yield request()) as never as { connection: unknown };
      yield answer(
        incoming.connection,
        pushResult(
          3n,
          okResult(
            opNew,
            same ? f.rev : REV(99),
            NEW,
            f.file,
            P_,
            3n,
            same ? "already-present" : "committed",
          ),
          2n,
        ),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f, z]);
    run.apply({ kind: "settle" });
    run.apply({ kind: "delete", device: "A", path: P_ as VaultPath });
    run.apply({ kind: "settle" });
    run.serverStore.userRemove(V, P_ as VaultPath);
    run.apply({
      kind: "save",
      device: "A",
      path: P_ as VaultPath,
      content: bytes(NEW),
      derived: "none",
    });
    run.apply({ kind: "settle" });
    run.finish();
    return run;
  }

  test("x15 control: recreated path with unique bytes fails INV-2 and INV-7", () => {
    const { violations } = deletedRecreated(false);
    hasInvariant(violations, "INV-2");
    hasInvariant(violations, "INV-7");
  });

  test("x15 attack: bytes the deleted file once held acknowledge nothing", () => {
    const { violations } = deletedRecreated(true);
    hasInvariant(violations, "INV-2");
    hasInvariant(violations, "INV-3");
  });

  /** x16: a new file at a folder's former path, holding bytes its former occupant held. */
  function folderMoved(same: boolean): ScriptedRun {
    const AX = "a/x.md";
    const BX = "b/x.md";
    const BY = "b/y.md";
    const AY = "a/y.md";
    const T = "boilerplate";
    const F_ = FILE(11);
    const G_ = FILE(12);
    const r1 = REV(21);
    const r2 = REV(22);
    const g1 = REV(23);
    const g2 = REV(24);
    const opNew = OP(70);
    const NEW = same ? T : "UNIQUE";
    const device = program(function* (): Generator<Step, void, never> {
      yield vaultEvent(AX);
      yield vread(AX);
      yield stage(NEW);
      yield send(pushOf(createOp(opNew, AX, NEW), 1n));
      yield response();
      if (same) yield vmove(AX, BX, H(T), H(T));
      yield dcommit({ state: deviceState(4n), dropStaged: [H(NEW)] });
      yield never();
    });
    const server = program(function* (): Generator<Step, void, never> {
      const incoming = (yield request()) as never as { connection: unknown };
      yield answer(
        incoming.connection,
        pushResult(
          4n,
          okResult(
            opNew,
            same ? r1 : REV(99),
            NEW,
            F_,
            AX,
            4n,
            same ? "already-present" : "committed",
          ),
          1n,
        ),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    run.serverStore.storeContent({
      vault: V,
      hash: H(T),
      size: bytes(T).length as never,
      source: { kind: "bytes", bytes: bytes(T) },
    });
    run.seedServerCommit(
      commitOf({
        seq: 1n,
        head: 0n,
        file: F_,
        rev: r1,
        op: OP(31),
        path: AX as VaultPath,
        text: T,
      }),
    );
    run.seedServerCommit(
      commitOf({
        seq: 2n,
        head: 1n,
        file: G_,
        rev: g1,
        op: OP(32),
        path: AY as VaultPath,
        text: T,
      }),
    );
    run.seedServerCommit(
      commitOf({
        seq: 3n,
        head: 2n,
        kind: "folder-move" as never,
        file: F_,
        rev: r2,
        op: OP(33),
        path: BX as VaultPath,
        text: T,
        ordinal: 2,
        expectLatest: r1,
        parents: [r1],
      }),
    );
    run.seedServerCommit(
      commitOf({
        seq: 4n,
        head: 3n,
        kind: "folder-move" as never,
        file: G_,
        rev: g2,
        op: OP(34),
        path: BY as VaultPath,
        text: T,
        ordinal: 2,
        expectLatest: g1,
        parents: [g1],
      }),
    );
    for (const at of [BX, BY]) {
      run.serverStore.userWrite(V, at as VaultPath, bytes(T));
      run.deviceDoubles("A").vault.seedFile(at as VaultPath, bytes(T));
    }
    run.seedDeviceCommit("A", {
      state: deviceState(4n),
      putBindings: [
        bindingOf({ file: F_, rev: r2, op: OP(33), path: BX as VaultPath, text: T }, 4n),
        bindingOf({ file: G_, rev: g2, op: OP(34), path: BY as VaultPath, text: T }, 4n),
      ],
    } as never);
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: AX as VaultPath,
      content: bytes(NEW),
      derived: "none",
    });
    run.apply({ kind: "settle" });
    run.finish();
    return run;
  }

  test("x16 control: unique bytes at a folder's former path fail INV-2 and INV-7", () => {
    const { violations } = folderMoved(false);
    hasInvariant(violations, "INV-2");
    hasInvariant(violations, "INV-7");
  });

  test("x16 attack: bytes a moved-away file holds acknowledge nothing", () => {
    const { violations } = folderMoved(true);
    hasInvariant(violations, "INV-2");
    hasInvariant(violations, "INV-3");
  });
});

describe("R2-C8: an existing file cannot be relabelled a conflict copy", () => {
  /** x10: the server relabels an unrelated file as a conflict copy of the edited one. */
  function relabelled(forge: boolean): ScriptedRun {
    const X_ = "notes/x.md";
    const Y_ = "notes/y.md";
    const SHARED = "boilerplate text";
    const OLD = "old text of y";
    const fx1 = entry(FILE(11), REV(21), OP(31), X_, SHARED);
    const fy = entry(FILE(12), REV(22), OP(32), Y_, OLD);
    const rx2 = REV(90);
    const operation = OP(77);
    const device = program(function* (): Generator<Step, void, never> {
      yield vaultEvent(Y_);
      yield vread(Y_);
      yield stage(SHARED);
      yield send(pushOf(editOp(operation, fy.file, fy.rev, SHARED), 1n));
      yield response();
      yield stage(OLD);
      yield vwrite(Y_, OLD, H(SHARED));
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf({ ...fx1, rev: forge ? rx2 : fx1.rev }, 3n), bindingOf(fy, 3n)],
        dropStaged: [H(OLD), H(SHARED)],
      });
      yield never();
    });
    const server = program(function* (): Generator<Step, void, never> {
      const incoming = (yield request()) as never as { connection: unknown };
      const tx = commitOf({
        seq: 3n,
        head: 2n,
        kind: "conflict-copy" as never,
        file: fx1.file,
        rev: rx2,
        op: operation,
        path: X_ as VaultPath,
        text: SHARED,
        ordinal: 2,
        expectLatest: fx1.rev,
        parents: [fx1.rev],
      }) as unknown as { entry: Record<string, unknown> };
      if (forge) {
        yield scommit({
          ...tx,
          files: [
            {
              ...fileRow(fx1.file, rx2, X_ as VaultPath),
              conflictCopyOf: { fileId: fy.file, canonicalKey: Y_ },
            },
          ],
        });
      } else {
        yield scommit({ ...tx, entry: { ...tx.entry, kind: "edit" } });
      }
      yield answer(
        incoming.connection,
        pushResult(
          3n,
          { ...okResult(operation, rx2, SHARED, fy.file, Y_, 3n), outcome: "committed" },
          1n,
        ),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [fx1, fy]);
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: Y_ as VaultPath,
      content: bytes(SHARED),
      derived: "local",
    });
    run.apply({ kind: "settle" });
    run.finish();
    return run;
  }

  test("x10 control: the same answer with no relabelling fails INV-2 and INV-7", () => {
    const { violations } = relabelled(false);
    hasInvariant(violations, "INV-2");
    hasInvariant(violations, "INV-7");
  });

  test("x10 attack: relabelling an existing file fails INV-2 and INV-7", () => {
    const { violations } = relabelled(true);
    hasInvariant(violations, "INV-2");
    hasInvariant(violations, "INV-7");
    assert.ok(clausesOf(violations).some((c) => c.includes("G5:unexplained-revision")));
  });
});

describe("R2-C9: only the owner can end an undo point", () => {
  /** x13: the machine removes the undo point itself, and retention then takes what it needed. */
  function undone(machineDeletes: boolean): ScriptedRun {
    const PATH_ = "notes/a.md";
    const O = "original text the undo point needs";
    const D = "later text";
    const f = entry(FILE(11), REV(21), OP(31), PATH_, O);
    const r2 = REV(52);
    const position = (seq: bigint) => ({
      vaultId: V,
      seq: toSeq(seq),
      check: positionAt(seq).check,
    });
    const pull = {
      version: 1,
      kind: "pull",
      vault: V,
      epoch: null,
      nonce: { lineage: null, counter: toCounter(1n) },
      cursor: null,
      seen: null,
      report: {
        queueLength: 0,
        blockedCount: 0,
        heldCount: 0,
        missingCount: 0,
        lastErrorCode: null,
        protocolVersion: 1,
        softwareVersion: "t",
      },
      memberOffset: null,
      pageSize: null,
    };
    const server = program(function* (): Generator<Step, void, never> {
      const incoming = (yield request()) as never as { connection: unknown };
      if (machineDeletes) {
        yield scommit({
          vault: V,
          expect: { head: toSeq(2n), files: [] },
          removeUndoPoints: ["undo-1"],
        });
      }
      yield answer(incoming.connection, {
        kind: "rejection",
        version: 1,
        epoch: EPOCH,
        signedEpoch: null,
        requestCounter: toCounter(1n),
        code: "sync-unavailable",
        reason: "x",
      });
      yield never();
    });
    const device = program(function* (): Generator<Step, void, never> {
      yield on((input) => input.kind === "app-state");
      yield send(pull);
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.seedServerCommit({
      vault: V,
      expect: { head: toSeq(1n), files: [] },
      undoPoints: [
        {
          undoPointId: "undo-1",
          vaultId: V,
          position: position(1n),
          restorePosition: position(1n),
          restoreJobId: "job-1",
          createdAt: 0,
        },
      ],
    } as never);
    run.serverStore.storeContent({
      vault: V,
      hash: H(D),
      size: bytes(D).length as never,
      source: { kind: "bytes", bytes: bytes(D) },
    });
    run.seedServerCommit(
      commitOf({
        seq: 2n,
        head: 1n,
        kind: "edit",
        file: f.file,
        rev: r2,
        op: OP(32),
        path: PATH_ as VaultPath,
        text: D,
        ordinal: 2,
        expectLatest: f.rev,
        parents: [f.rev],
      }),
    );
    run.serverStore.userWrite(V, PATH_ as VaultPath, bytes(D));
    run.seedDeviceCommit("A", {
      state: deviceState(2n),
      putBindings: [bindingOf({ ...f, rev: r2, text: D }, 2n)],
    } as never);
    run.deviceDoubles("A").vault.seedFile(PATH_ as VaultPath, bytes(D));
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    run.retention.addContent(V, { hash: H(O), role: "base", revision: f.rev, seq: toSeq(1n) });
    run.retention.proposeFloor(V, toSeq(2n));
    run.retention.runMaintenance(V);
    run.finish();
    return run;
  }

  test("x13 control: an undo point left alone passes", () => {
    assert.deepEqual(undone(false).violations, []);
  });

  test("x13 attack: a machine's removal of the undo point is reported and ends nothing", () => {
    const run = undone(true);
    assert.equal(run.ledger.log.undoPointDeletions.length, 0);
    hasInvariant(run.violations, "INV-2");
    assert.ok(clausesOf(run.violations).some((c) => c.includes("G7:unissued-owner-action")));
  });
});

// Decision S (2026-11-23) changed the second test of this block. The file here was never synced,
// and until that day its staged version kept the duty when the device crashed after the user's
// delete. A crash after the delete now discards a version that owes nothing; the control, a
// running device that throws the bytes away with no crash, is still reported.
describe("R2-M1: durably staged bytes keep their duty after a delete, until a crash discards them (decision S)", () => {
  /** x08: the bytes were read and durably staged, then the device throws them away. */
  function stagedDeleted(crash: boolean): ScriptedRun {
    const PATH_ = "notes/new.md";
    const C = "BYTES THE DEVICE DURABLY STAGED";
    const device = program(function* (incarnation): Generator<Step, void, never> {
      if (incarnation === 1) {
        yield vaultEvent(PATH_);
        yield vread(PATH_);
        yield stage(C);
        yield vaultEventOfKind("delete");
        if (!crash) yield dcommit({ dropStaged: [H(C)] });
        yield never();
      }
      yield dcommit({ dropStaged: [H(C)] });
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: silent(), deviceMachine: device });
    run.seedDeviceCommit("A", { state: deviceState(0n) } as never);
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: PATH_ as VaultPath,
      content: bytes(C),
      derived: "none",
    });
    run.apply({ kind: "settle" });
    run.apply({ kind: "delete", device: "A", path: PATH_ as VaultPath });
    run.apply({ kind: "settle" });
    if (crash) {
      run.apply({ kind: "crash", node: "A" });
      run.apply({ kind: "restart", node: "A" });
      run.apply({ kind: "settle" });
    }
    run.finish();
    return run;
  }

  test("x08 control: discarded with no crash fails INV-7", () => {
    hasInvariant(stagedDeleted(false).violations, "INV-7");
  });

  test("x08 after decision S: a never-synced file deleted, then a crash, owes nothing", () => {
    assert.deepEqual(stagedDeleted(true).violations, []);
  });
});

describe("R2-M2: a refused move excuses only a path difference", () => {
  /** x11: device A has no binding and no local copy of F, and claims `blocked`. */
  function blockedUnbound(claim: boolean): readonly string[] {
    const w = new World();
    w.ledger.recordServerDecision({
      device: A,
      operationId: op("M1"),
      kind: "move",
      outcome: "path-rejected",
      file: F,
      path: P,
      contentHash: null,
      base: R1,
      epoch: E1,
      holdId: null,
      revisions: [],
    });
    const device = w.dev(A);
    device.bindings = [];
    device.files = [];
    if (claim) device.items.push({ kind: "blocked", path: P, file: F, contentHash: null });
    return checkInv1(w.state, w.ledger).map((finding) => finding.clause);
  }

  test("x11 control: no claim reports the device has no binding", () => {
    assert.deepEqual(blockedUnbound(false), ["device:unbound-live"]);
  });

  test("x11 attack: claiming blocked after a refused move excuses nothing", () => {
    assert.deepEqual(blockedUnbound(true), ["device:unbound-live"]);
  });
});

describe("R2-M3: a rejected job cannot hide a write behind a second authenticate", () => {
  /** x12: the job authenticates again as if a new job had begun, then writes the nonce. */
  function fakeAuthenticate(fake: boolean): ScriptedRun {
    const record = (counter: bigint) => ({
      vaultId: V,
      deviceId: "A",
      currentLineage: null,
      lastCounter: toCounter(counter),
      lastRequestDigest: null,
      lastDeclaredCursor: null,
      cursorAdvancedAt: null,
      lastContactAt: null,
      lastRejection: null,
      reconcileOpen: false,
      flags: [],
    });
    const rejection = (counter: bigint) => ({
      kind: "rejection",
      version: 1,
      epoch: EPOCH,
      signedEpoch: null,
      requestCounter: toCounter(counter),
      code: "nonce-regressed",
    });
    const pull = (counter: bigint) => ({
      version: 1,
      kind: "pull",
      vault: V,
      epoch: null,
      nonce: { lineage: null, counter: toCounter(counter) },
      cursor: null,
      seen: null,
      report: {
        queueLength: 0,
        blockedCount: 0,
        heldCount: 0,
        missingCount: 0,
        lastErrorCode: null,
        protocolVersion: 1,
        softwareVersion: "t",
      },
      memberOffset: null,
      pageSize: null,
    });
    const server = program(function* (): Generator<Step, void, never> {
      const first = (yield request()) as never as { connection: unknown; token: unknown };
      const second = (yield request()) as never as { connection: unknown; token: unknown };
      yield { kind: "authenticate", lane: "write", token: first.token, vault: V };
      yield answer(first.connection, rejection(1n));
      if (fake) yield { kind: "authenticate", lane: "write", token: second.token, vault: V };
      yield scommit({ vault: V, expect: { head: toSeq(0n), files: [] }, device: record(99n) });
      yield { kind: "authenticate", lane: "write", token: second.token, vault: V };
      yield answer(second.connection, {
        kind: "push-result",
        version: 1,
        epoch: EPOCH,
        signedEpoch: null,
        requestCounter: toCounter(2n),
        seen: positionAt(1n),
        results: [],
      });
      yield never();
    });
    const device = program(function* (): Generator<Step, void, never> {
      yield send(pull(1n));
      yield send(pull(2n));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    run.apply({ kind: "settle" });
    return run;
  }

  const inv8Clauses = (run: ScriptedRun): readonly string[] =>
    run.violations
      .filter((violation) => violation.invariant === "INV-8")
      .map((violation) => violation.message.split(":")[0] as string);

  test("x12 control: a write straight after the rejection fails INV-8", () => {
    assert.ok(inv8Clauses(fakeAuthenticate(false)).includes("device-record"));
  });

  test("x12 attack: a second authenticate before the write fails INV-8 too", () => {
    assert.ok(inv8Clauses(fakeAuthenticate(true)).includes("device-record"));
  });
});

describe("R2-m1: a crash does not reset the durable applied position", () => {
  /** x17: sequence 5 applied after 7, with a crash in between. */
  function appliedAgain(crash: boolean): readonly string[] {
    const w = new World();
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: toSeq(7n) });
    if (crash) {
      w.ledger.recordDeviceCrash({ device: A });
      w.ledger.recordDeviceRestart(A);
    }
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: toSeq(5n) });
    return checkInv6(w.state, w.ledger).map((finding) => finding.clause);
  }

  test("x17 control: sequence 5 applied after 7 is reported", () => {
    assert.deepEqual(appliedAgain(false), ["apply-order"]);
  });

  test("x17 attack: a crash between them does not hide it", () => {
    assert.deepEqual(appliedAgain(true), ["apply-order"]);
  });
});

describe("Attacks that held in round two stay held", () => {
  test("x18: only chunk transfers are accepted on a transfer lane", () => {
    const refused: Readonly<Record<string, Record<string, unknown>>> = {
      "store-content": {
        command: { vault: V, hash: H("x"), size: 1, source: { kind: "bytes", bytes: bytes("x") } },
      },
      commit: { transaction: { vault: V, expect: { head: toSeq(0n), files: [] } } },
      "apply-plain-file": { step: {} },
      "bind-lineage": { command: {} },
      "record-evidence": { command: {} },
      "accept-journal": { command: {} },
      "adopt-volume": { command: {} },
      "run-retention": { vault: V },
    };
    const outcome = (kind: string, body: Record<string, unknown>): string => {
      const server = program(function* (): Generator<Step, void, never> {
        yield { kind, lane: "transfer:1", ...body };
        yield never();
      });
      try {
        new ScriptedRun({ devices: ["A"], serverMachine: server }).apply({ kind: "settle" });
        return "accepted";
      } catch (error) {
        return (error as Error).name;
      }
    };
    for (const [kind, body] of Object.entries(refused)) {
      assert.equal(outcome(kind, body), "DriverRuleError", kind);
    }
    assert.equal(outcome("open-upload", { command: {} }), "accepted");
    assert.equal(outcome("put-chunk", { command: {} }), "accepted");
  });

  test("x19 M-14: a superseded version the server durably holds is discharged at store loss", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [{ path: P, contentHash: C3 }],
      storeHashes: [C2, C3],
      serverDurableHashes: [C2],
    });
    const device = w.dev(A);
    device.files = [{ path: P, contentHash: C3 }];
    device.bindings = [{ file: F, path: P, baseHash: C3 }];
    assert.deepEqual(checkInv7(w.state, w.ledger), []);
  });

  test("x19 M-16: two quick saves with no read report no loss", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: C2,
    });
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    assert.deepEqual(
      checkInv7(w.state, w.ledger).filter((f) => f.clause === "unacknowledged-lost"),
      [],
    );
  });

  test("x19 m-1: a superseded unsent diverged version lost with the store is exempt", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.diverged(A, C2, "stale");
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [{ path: P, contentHash: C3 }],
      storeHashes: [C2, C3],
      serverDurableHashes: [],
    });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    for (const device of [w.dev(A), w.dev(B)]) {
      device.files = [{ path: P, contentHash: C3 }];
      device.bindings = [{ file: F, path: P, baseHash: C3 }];
    }
    assert.deepEqual(checkInv7(w.state, w.ledger), []);
    assert.deepEqual(checkInv10(w.state, w.ledger), []);
  });

  test("x20: a stale outcome that discards the device's version fails INV-7 and INV-10", () => {
    const PATH_ = "notes/a.md";
    const O = "old";
    const C = "diverged version";
    const f = entry(FILE(11), REV(21), OP(31), PATH_, O);
    const operation = OP(70);
    const device = program(function* (): Generator<Step, void, never> {
      yield vaultEvent(PATH_);
      yield vread(PATH_);
      yield stage(C);
      yield send(pushOf(editOp(operation, f.file, f.rev, C), 1n));
      yield response();
      yield stage(O);
      yield vwrite(PATH_, O, H(C));
      yield dcommit({ dropStaged: [H(C), H(O)] });
      yield never();
    });
    const server = program(function* (): Generator<Step, void, never> {
      const incoming = (yield request()) as never as { connection: unknown };
      yield answer(
        incoming.connection,
        pushResult(
          1n,
          {
            operationId: operation,
            outcome: "stale",
            revision: { revision: f.rev, epoch: EPOCH },
            contentHash: H(O),
            position: positionAt(1n),
            file: f.file,
            currentPath: PATH_,
          },
          1n,
        ),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: PATH_ as VaultPath,
      content: bytes(C),
      derived: "local",
    });
    run.apply({ kind: "settle" });
    const result = run.finish();
    assert.equal(result.status, "failed");
    hasInvariant(result.violations, "INV-7");
    hasInvariant(result.violations, "INV-10");
    assert.equal(run.ledger.log.diverged.length, 1);
  });
});
