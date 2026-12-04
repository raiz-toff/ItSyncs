/**
 * Restores and their undo points, judged on real runs (FR-126, FR-127, rule G9). A restore is decided
 * from the file's revision when the owner issued it, so it may never overwrite a newer acknowledged
 * edit, and a whole-vault restore's undo point must be committed before its first restored revision.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { ScriptedRun } from "#src/run.js";
import {
  answer,
  bindingOf,
  commitOf,
  dcommit,
  deviceState,
  editOp,
  FILE,
  fileRow,
  H,
  type MachineInput,
  never,
  OP,
  okResult,
  on,
  type Program,
  positionAt,
  program,
  pushOf,
  pushResult,
  REV,
  request,
  response,
  scommit,
  seedBaseline,
  send,
  sstore,
  stage,
  toSeq,
  V,
  vaultEvent,
  vread,
  vwrite,
} from "./ghost-attack-kit.js";
import {
  caught,
  clean,
  copyFileRow,
  editTx,
  P,
  pageOf,
  plain,
  pullRequest,
  retire,
  saveStep,
  startFile,
} from "./round3-kit.js";

type Generated = ReturnType<Program>;
const asked = (input: MachineInput | undefined): MachineInput => input as MachineInput;
const COPY = "notes/a (restored).md" as VaultPath;
const E = "THE USER'S ACKNOWLEDGED EDIT";

/** The store's record of a whole-vault restore's undo point, flushed at this head. */
function undoPointTx(head: bigint) {
  const at = { vaultId: V, seq: toSeq(head), check: positionAt(head).check };
  return {
    vault: V,
    expect: { head: toSeq(head), files: [] },
    undoPoints: [
      {
        undoPointId: "undo-1",
        vaultId: V,
        position: at,
        restorePosition: { vaultId: V, seq: toSeq(1n), check: positionAt(1n).check },
        restoreJobId: "job-1",
      },
    ],
  };
}

type Target = "vault" | "revision" | "file";

/**
 * The owner asks for a restore before the user's edit. The server applies it after the edit was
 * acknowledged: over the edit (the attack), or as a conflict copy that keeps the edit (SP-319).
 */
function staleRestoreRun(target: Target, how: "over" | "copy", retention: boolean) {
  const f = startFile();
  const [r2, r3, g, rg, o2, o3] = [REV(52), REV(53), FILE(13), REV(54), OP(62), OP(70)];
  const device = program(function* (): Generated {
    yield vaultEvent(P);
    yield vread(P);
    yield stage(E);
    yield send(pushOf(editOp(o2, f.file, f.rev, E), 1n));
    yield response();
    yield dcommit({
      state: deviceState(2n),
      putBindings: [bindingOf({ ...f, rev: r2, text: E }, 2n)],
      dropStaged: [H(E)],
    });
    yield on((input) => input.kind === "app-state");
    yield send(pullRequest(2n));
    yield response();
    yield stage(f.text);
    if (how === "over") {
      yield vwrite(P, f.text, H(E));
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf({ ...f, rev: r3, text: f.text }, 3n)],
        dropStaged: [H(f.text)],
      });
    } else {
      yield vwrite(COPY, f.text, "absent");
      yield dcommit({
        state: deviceState(3n),
        putBindings: [
          bindingOf({ ...f, rev: r2, text: E }, 3n),
          bindingOf({ file: g, rev: rg, op: o3, path: COPY, text: f.text }, 3n),
        ],
        dropStaged: [H(f.text)],
      });
    }
    yield never();
  });
  const server = program(function* (): Generated {
    yield on((input) => input.kind === "owner-action");
    if (target === "vault") yield scommit(undoPointTx(1n));
    let i = asked(yield request());
    yield sstore(E);
    yield scommit(editTx(f, { rev: r2, text: E, seq: 2n, base: f.rev, op: o2 }));
    yield answer(i.connection, pushResult(2n, okResult(o2, r2, E, f.file, P, 2n), 1n));
    if (how === "over") {
      yield scommit(
        editTx(f, { rev: r3, text: f.text, seq: 3n, base: r2, op: o3, origin: "restore" }),
      );
    } else {
      const tx = commitOf({
        seq: 3n,
        head: 2n,
        kind: "conflict-copy" as never,
        file: g,
        rev: rg,
        op: o3,
        path: COPY,
        text: f.text,
        operation: null,
      }) as unknown as { revisions: Record<string, unknown>[] };
      yield scommit({
        ...tx,
        revisions: tx.revisions.map((r) => ({ ...r, origin: "restore" })),
        files: [copyFileRow(fileRow(g, rg, COPY), f.file, COPY)],
      });
    }
    i = asked(yield request());
    const line =
      how === "over"
        ? { seq: 3n, file: f.file, rev: r3, text: f.text, path: P }
        : { seq: 3n, kind: "conflict-copy", file: g, rev: rg, text: f.text, path: COPY };
    yield answer(i.connection, pageOf(2n, 2n, 3n, [line]));
    yield never();
  });
  const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
  seedBaseline(run, [f]);
  run.apply({ kind: "settle" });
  const named = { vault: "1", revision: String(f.rev), file: String(f.file) }[target];
  const action = target === "vault" ? "restore-vault" : "restore-file";
  run.apply({ kind: "owner-action", action, target: named });
  run.apply({ kind: "settle" });
  saveStep(run, E);
  run.apply({ kind: "app-state", device: "A", state: "resumed" });
  run.apply({ kind: "settle" });
  if (retention) retire(run, E, r2, 2n, 3n);
  if (how === "over") plain(run, P, f.text);
  else {
    plain(run, P, E);
    plain(run, COPY, f.text);
  }
  return run;
}

describe("R3-C4: a restore never overwrites an edit newer than the owner's action", () => {
  test("control: a restore kept as a conflict copy after a newer edit passes (SP-319)", () => {
    clean(staleRestoreRun("vault", "copy", false));
  });
  test("control: a single-file restore kept as a conflict copy passes", () => {
    clean(staleRestoreRun("revision", "copy", false));
  });
  test("attack: a whole-vault restore applied over a newer acknowledged edit", () => {
    caught(staleRestoreRun("vault", "over", false), "INV-2", /G5:unexplained-revision/);
  });
  test("attack: the same is reported by INV-11", () => {
    caught(staleRestoreRun("vault", "over", false), "INV-11", /differing-revision/);
  });
  test("attack: the same, followed by retention of the edit", () => {
    caught(staleRestoreRun("vault", "over", true), "INV-2", /acknowledged-hash/);
  });
  test("attack: a restore of this file applied over a newer acknowledged edit", () => {
    caught(staleRestoreRun("revision", "over", true), "INV-2", /G5:unexplained-revision/);
  });
  test("attack: a restore naming this file, not a revision, explains nothing", () => {
    caught(staleRestoreRun("file", "over", true), "INV-2", /G5:unexplained-revision/);
  });
});

/** A whole-vault restore after the user's edit. The server flushes the undo point first, or not. */
function undoOrderRun(undoFirst: boolean, retention: boolean) {
  const f = startFile();
  const [r2, r3, o2, o3] = [REV(52), REV(53), OP(62), OP(70)];
  const device = program(function* (): Generated {
    yield vaultEvent(P);
    yield vread(P);
    yield stage(E);
    yield send(pushOf(editOp(o2, f.file, f.rev, E), 1n));
    yield response();
    yield dcommit({
      state: deviceState(2n),
      putBindings: [bindingOf({ ...f, rev: r2, text: E }, 2n)],
      dropStaged: [H(E)],
    });
    yield on((input) => input.kind === "app-state");
    yield send(pullRequest(2n));
    yield response();
    yield stage(f.text);
    yield vwrite(P, f.text, H(E));
    yield dcommit({
      state: deviceState(3n),
      putBindings: [bindingOf({ ...f, rev: r3, text: f.text }, 3n)],
      dropStaged: [H(f.text)],
    });
    yield never();
  });
  const server = program(function* (): Generated {
    let i = asked(yield request());
    yield sstore(E);
    yield scommit(editTx(f, { rev: r2, text: E, seq: 2n, base: f.rev, op: o2 }));
    yield answer(i.connection, pushResult(2n, okResult(o2, r2, E, f.file, P, 2n), 1n));
    yield on((input) => input.kind === "owner-action");
    const restored = editTx(f, {
      rev: r3,
      text: f.text,
      seq: 3n,
      base: r2,
      op: o3,
      origin: "restore",
    });
    if (undoFirst) yield scommit(undoPointTx(2n));
    yield scommit(restored);
    if (!undoFirst) yield scommit(undoPointTx(3n));
    i = asked(yield request());
    yield answer(
      i.connection,
      pageOf(2n, 2n, 3n, [{ seq: 3n, file: f.file, rev: r3, text: f.text, path: P }]),
    );
    yield never();
  });
  const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
  seedBaseline(run, [f]);
  run.apply({ kind: "settle" });
  saveStep(run, E);
  run.apply({ kind: "owner-action", action: "restore-vault", target: "1" });
  run.apply({ kind: "settle" });
  run.apply({ kind: "app-state", device: "A", state: "resumed" });
  run.apply({ kind: "settle" });
  if (retention) retire(run, E, r2, 2n, 3n);
  plain(run, P, f.text);
  return run;
}

describe("R3-M4: a whole-vault restore's undo point comes first (FR-127)", () => {
  test("control: the undo point flushed before the restored revision passes", () => {
    clean(undoOrderRun(true, false));
  });
  test("attack: the restored revision committed before the undo point is reported", () => {
    caught(undoOrderRun(false, false), "INV-2", /FR-127:undo-point-after-restore/);
  });
  test("attack: retention after a late undo point is not lawful", () => {
    caught(undoOrderRun(false, true), "INV-2", /acknowledged-hash/);
  });
  test("control: retention after the undo point came first passes", () => {
    clean(undoOrderRun(true, true));
  });
});

describe("restore-file names the revision it restores (G9)", () => {
  test("control: restoring the named revision, with nothing newer, passes", () => {
    const f = startFile();
    const [r2, r3, o2, o3] = [REV(52), REV(53), OP(62), OP(70)];
    const issued: (MachineInput | undefined)[] = [];
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(E);
      yield send(pushOf(editOp(o2, f.file, f.rev, E), 1n));
      yield response();
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf({ ...f, rev: r2, text: E }, 2n)],
        dropStaged: [H(E)],
      });
      yield on((input) => input.kind === "app-state");
      yield send(pullRequest(2n));
      yield response();
      yield stage(f.text);
      yield vwrite(P, f.text, H(E));
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf({ ...f, rev: r3, text: f.text }, 3n)],
        dropStaged: [H(f.text)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      let i = asked(yield request());
      yield sstore(E);
      yield scommit(editTx(f, { rev: r2, text: E, seq: 2n, base: f.rev, op: o2 }));
      yield answer(i.connection, pushResult(2n, okResult(o2, r2, E, f.file, P, 2n), 1n));
      issued.push(yield on((input) => input.kind === "owner-action"));
      yield scommit(
        editTx(f, { rev: r3, text: f.text, seq: 3n, base: r2, op: o3, origin: "restore" }),
      );
      i = asked(yield request());
      yield answer(
        i.connection,
        pageOf(2n, 2n, 3n, [{ seq: 3n, file: f.file, rev: r3, text: f.text, path: P }]),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    saveStep(run, E);
    run.apply({ kind: "owner-action", action: "restore-file", target: String(f.rev) });
    run.apply({ kind: "settle" });
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    plain(run, P, f.text);
    clean(run);
    // The kernel names the file's current revision when the owner acts as the base (FR-038).
    assert.deepEqual(
      (issued[0]?.action as { readonly base?: unknown } | undefined)?.base,
      r2,
      "the restore names R2, the revision the owner saw",
    );
  });
});
