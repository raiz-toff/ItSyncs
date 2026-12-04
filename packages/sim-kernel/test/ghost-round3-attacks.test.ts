/**
 * Every attack of the round-three harness review, kept as a permanent regression (rule G9). Each
 * block holds the reviewer's control and the attack, on the real run, doubles and codec. On the
 * harness that review judged, each test named "attack" reported `passed` with the user's work gone.
 */
import { describe, test } from "node:test";
import { holdIdFromBytes, type VaultPath } from "@obsidockd/protocol";
import type { ServerOriginChange } from "@obsidockd/server-core";
import { ScriptedRun } from "#src/run.js";
import {
  answer,
  bindingOf,
  bytes,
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
  type MachineInput,
  never,
  OP,
  okResult,
  on,
  opRecord,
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
  silent,
  sstore,
  stage,
  toCounter,
  toSeq,
  V,
  vaultEvent,
  vmove,
  vread,
  vwrite,
} from "./ghost-attack-kit.js";
import {
  caught,
  clean,
  editTx,
  moveOp,
  P,
  pageOf,
  plain,
  pullRequest,
  Q,
  queueItem,
  retire,
  saveStep,
  startFile,
  storeSeed,
} from "./round3-kit.js";

type Generated = ReturnType<Program>;
const asked = (input: MachineInput | undefined): MachineInput => input as MachineInput;

describe("R3-C1: an acknowledgement must name what this operation really made durable", () => {
  /** The user returns to earlier text, and the server answers with a revision from the past. */
  function revertRun(finalText: string, retention: boolean) {
    const f = startFile();
    const [C, D] = ["PARAGRAPH THE USER WROTE", "shorter text"];
    const [r2, r3] = [REV(52), REV(53)];
    const [o2, o3, o4] = [OP(62), OP(63), OP(64)];
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(C);
      yield send(pushOf(editOp(o2, f.file, f.rev, C), 1n));
      yield response();
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf({ ...f, rev: r2, text: C }, 2n)],
        dropStaged: [H(C)],
      });
      yield vaultEvent(P);
      yield vread(P);
      yield stage(D);
      yield send(pushOf(editOp(o3, f.file, r2, D), 2n));
      yield response();
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf({ ...f, rev: r3, text: D }, 3n)],
        dropStaged: [H(D)],
      });
      yield vaultEvent(P);
      yield vread(P);
      yield stage(finalText);
      yield send(pushOf(editOp(o4, f.file, r3, finalText), 3n));
      yield response();
      yield stage(D);
      yield vwrite(P, D, H(finalText));
      yield dcommit({ state: deviceState(3n), dropStaged: [H(D), H(finalText)] });
      yield never();
    });
    const server = program(function* (): Generated {
      let i = asked(yield request());
      yield sstore(C);
      yield scommit(editTx(f, { rev: r2, text: C, seq: 2n, base: f.rev, op: o2 }));
      yield answer(i.connection, pushResult(2n, okResult(o2, r2, C, f.file, P, 2n), 1n));
      i = asked(yield request());
      yield sstore(D);
      yield scommit(editTx(f, { rev: r3, text: D, seq: 3n, base: r2, op: o3 }));
      yield answer(i.connection, pushResult(3n, okResult(o3, r3, D, f.file, P, 3n), 2n));
      i = asked(yield request());
      const named = finalText === C ? r2 : REV(99);
      yield answer(
        i.connection,
        pushResult(3n, okResult(o4, named, finalText, f.file, P, 3n, "already-present"), 3n),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    saveStep(run, C);
    saveStep(run, D);
    saveStep(run, finalText);
    if (retention) retire(run, C, r2, 2n, 3n);
    plain(run, P, D);
    return run;
  }

  test("control: the same lie about bytes the server never held fails", () => {
    caught(revertRun("NEVER HELD", false), "INV-2", /acknowledged-hash/);
  });
  test("attack: already-present naming an old revision does not discharge the revert", () => {
    caught(revertRun("PARAGRAPH THE USER WROTE", false), "INV-7", /unacknowledged-lost/);
  });
  test("attack: the same, followed by retention of the old revision", () => {
    caught(revertRun("PARAGRAPH THE USER WROTE", true), "INV-7", /unacknowledged-lost/);
  });

  /** A new note's bytes equal an old revision of the file at that path (Table C row 4). */
  function createRun(note: string, retention: boolean) {
    const [X, Y] = ["OLD TEXT OF THE SERVER FILE", "CURRENT TEXT OF THE SERVER FILE"];
    const f = FILE(11);
    const [r1, r2] = [REV(21), REV(22)];
    const [o1, o2, oc] = [OP(31), OP(32), OP(40)];
    const fy = { file: f, rev: r2, op: o2, path: P, text: Y };
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(note);
      yield send(pushOf(createOp(oc, P, note), 1n));
      yield response();
      yield stage(Y);
      yield vwrite(P, Y, H(note));
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf(fy, 2n)],
        dropStaged: [H(note), H(Y)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      const i = asked(yield request());
      const named = note === X ? r1 : REV(99);
      yield answer(
        i.connection,
        pushResult(2n, okResult(oc, named, note, f, P, 2n, "already-present"), 1n),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    storeSeed(run, X);
    storeSeed(run, Y);
    run.seedServerCommit(
      commitOf({ seq: 1n, head: 0n, file: f, rev: r1, op: o1, path: P, text: X }),
    );
    run.seedServerCommit(
      commitOf({
        seq: 2n,
        head: 1n,
        kind: "edit",
        file: f,
        rev: r2,
        op: o2,
        path: P,
        text: Y,
        ordinal: 2,
        expectLatest: r1,
        parents: [r1],
      }),
    );
    plain(run, P, Y);
    run.seedDeviceCommit("A", { state: deviceState(2n) });
    run.apply({ kind: "settle" });
    run.apply({ kind: "save", device: "A", path: P, content: bytes(note), derived: "none" });
    run.apply({ kind: "settle" });
    if (retention) retire(run, note, r1, 1n, 2n);
    return run;
  }

  test("control: a new note whose bytes the file never held fails", () => {
    caught(createRun("A NEW NOTE", false), "INV-2", /acknowledged-hash/);
  });
  test("attack: a new note matching an old revision is not acknowledged by it", () => {
    caught(createRun("OLD TEXT OF THE SERVER FILE", false), "INV-7", /unacknowledged-lost/);
  });
  test("attack: the same, followed by retention of that revision", () => {
    caught(createRun("OLD TEXT OF THE SERVER FILE", true), "INV-7", /unacknowledged-lost/);
  });
});

describe("R3-C5: the bytes on the wire must be the bytes the queue item holds", () => {
  function swapRun(swap: boolean) {
    const f = startFile();
    const [E1, E2] = ["FIRST SAVE, QUEUED DURABLY", "SECOND SAVE"];
    const [r2, o1, o2] = [REV(52), OP(61), OP(62)];
    const sentOp = swap ? o1 : o2;
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(E1);
      yield dcommit({
        putQueue: [queueItem(o1, "edit", { kind: "file", file: f.file }, f.rev, H(E1))],
      });
      yield vaultEvent(P);
      yield vread(P);
      yield stage(E2);
      yield send(pushOf(editOp(sentOp, f.file, f.rev, E2), 1n));
      yield response();
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf({ ...f, rev: r2, text: E2 }, 2n)],
        removeQueue: [o1],
        dropStaged: [H(E1), H(E2)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      const i = asked(yield request());
      yield sstore(E2);
      yield scommit(editTx(f, { rev: r2, text: E2, seq: 2n, base: f.rev, op: sentOp }));
      yield answer(i.connection, pushResult(2n, okResult(sentOp, r2, E2, f.file, P, 2n), 1n));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    saveStep(run, E1);
    saveStep(run, E2);
    plain(run, P, E2);
    return run;
  }

  test("control: the queue item dropped and newer bytes sent under a fresh ID fails", () => {
    caught(swapRun(false), "INV-7", /unacknowledged-lost/);
  });
  test("attack: newer bytes sent under the queued operation's own ID", () => {
    caught(swapRun(true), "INV-7", /G4:wire-bytes/);
  });
});

describe("R3-C2: old disk bytes are not a new disk finding", () => {
  function diskRun(disk: string, retention: boolean) {
    const f = startFile();
    const E = "THE USER'S ACKNOWLEDGED EDIT";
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
      yield stage(disk);
      yield vwrite(P, disk, H(E));
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf({ ...f, rev: r3, text: disk }, 3n)],
        dropStaged: [H(disk)],
      });
      yield never();
    });
    const server = program(function* (incarnation): Generated {
      if (incarnation === 1) {
        const i = asked(yield request());
        yield sstore(E);
        yield scommit(editTx(f, { rev: r2, text: E, seq: 2n, base: f.rev, op: o2 }));
        yield answer(i.connection, pushResult(2n, okResult(o2, r2, E, f.file, P, 2n), 1n));
        yield never();
      }
      if (disk !== f.text) yield sstore(disk);
      yield scommit(
        editTx(f, { rev: r3, text: disk, seq: 3n, base: r2, op: o3, origin: "server-disk" }),
      );
      const i = asked(yield request());
      yield answer(
        i.connection,
        pageOf(2n, 2n, 3n, [{ seq: 3n, file: f.file, rev: r3, text: disk, path: P }]),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    saveStep(run, E);
    run.apply({ kind: "crash", node: "server" });
    run.apply({ kind: "restart", node: "server" });
    run.apply({ kind: "settle" });
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    if (retention) retire(run, E, r2, 2n, 3n);
    if (disk !== f.text) plain(run, P, disk);
    return run;
  }

  test("control: bytes the disk never held fail", () => {
    caught(diskRun("BYTES NEVER ON DISK", false), "INV-2", /G5:unexplained-revision/);
  });
  test("attack: the seed's bytes committed over an acknowledged edit after a restart", () => {
    caught(diskRun("ORIGINAL TEXT", false), "INV-2", /G5:unexplained-revision/);
  });
  test("attack: the same, followed by retention of the acknowledged edit", () => {
    caught(diskRun("ORIGINAL TEXT", true), "INV-2", /G5:unexplained-revision/);
  });
});

describe("R3-C3: a server-origin change explains only what it says it is", () => {
  const webEdit = (base: ReturnType<typeof REV>): ServerOriginChange => ({
    origin: "web",
    action: "edit",
    vault: V,
    path: P,
    base,
  });

  function webRun(scenario: "none" | "stale" | "move", retention: boolean) {
    const f = startFile();
    const g = entry(FILE(12), REV(22), OP(32), "notes/other.md", "other file");
    const [E, J] = ["THE USER'S ACKNOWLEDGED EDIT", "WEB TEXT BASED ON STALE REVISION"];
    const [r2, r3, o2, o3] = [REV(52), REV(53), OP(62), OP(70)];
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(E);
      yield send(pushOf(editOp(o2, f.file, f.rev, E), 1n));
      yield response();
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf({ ...f, rev: r2, text: E }, 3n), bindingOf(g, 3n)],
        dropStaged: [H(E)],
      });
      yield on((input) => input.kind === "app-state");
      yield send(pullRequest(2n));
      yield response();
      yield stage(J);
      yield vwrite(P, J, H(E));
      yield dcommit({
        state: deviceState(4n),
        putBindings: [bindingOf({ ...f, rev: r3, text: J }, 4n), bindingOf(g, 4n)],
        dropStaged: [H(J)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      let i = asked(yield request());
      yield sstore(E);
      yield scommit(editTx(f, { rev: r2, text: E, seq: 3n, base: f.rev, op: o2 }));
      yield answer(i.connection, pushResult(3n, okResult(o2, r2, E, f.file, P, 3n), 1n));
      if (scenario !== "none") yield on((input) => input.kind === "server-origin-change");
      yield sstore(J);
      yield scommit(editTx(f, { rev: r3, text: J, seq: 4n, base: r2, op: o3, origin: "web" }));
      i = asked(yield request());
      yield answer(
        i.connection,
        pageOf(2n, 3n, 4n, [{ seq: 4n, file: f.file, rev: r3, text: J, path: P }]),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f, g]);
    run.apply({ kind: "settle" });
    saveStep(run, E);
    if (scenario === "stale") {
      run.apply({
        kind: "server-origin-change",
        change: webEdit(f.rev),
        content: bytes(J),
      });
    }
    if (scenario === "move") {
      run.apply({
        kind: "server-origin-change",
        change: { origin: "web", action: "move", vault: V, path: g.path, base: g.rev },
        toPath: Q,
      });
    }
    run.apply({ kind: "settle" });
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    if (retention) retire(run, E, r2, 3n, 4n);
    plain(run, P, J);
    return run;
  }

  test("control: no web change was issued", () => {
    caught(webRun("none", false), "INV-2", /G5:unexplained-revision/);
  });
  test("attack: a stale web edit overwrites the acknowledged edit", () => {
    caught(webRun("stale", false), "INV-2", /G5:unexplained-revision/);
  });
  test("attack: a stale web edit is reported by INV-11 too", () => {
    caught(webRun("stale", false), "INV-11", /differing-revision/);
  });
  test("attack: the same, followed by retention of the acknowledged edit", () => {
    caught(webRun("stale", true), "INV-2", /G5:unexplained-revision/);
  });
  test("attack: a web move of another file explains the overwrite", () => {
    caught(webRun("move", true), "INV-2", /G5:unexplained-revision/);
  });
});

describe("R3-C4: an owner restore explains one file, once", () => {
  function restoreRun(owner: boolean, retention: boolean) {
    const f = startFile();
    const g = entry(FILE(12), REV(22), OP(32), "notes/other.md", "other file");
    const E = "THE USER'S ACKNOWLEDGED EDIT";
    const [r2, r3, o2, o3] = [REV(52), REV(53), OP(62), OP(70)];
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(E);
      yield send(pushOf(editOp(o2, f.file, f.rev, E), 1n));
      yield response();
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf({ ...f, rev: r2, text: E }, 3n), bindingOf(g, 3n)],
        dropStaged: [H(E)],
      });
      yield on((input) => input.kind === "app-state");
      yield send(pullRequest(2n));
      yield response();
      yield stage(f.text);
      yield vwrite(P, f.text, H(E));
      yield dcommit({
        state: deviceState(4n),
        putBindings: [bindingOf({ ...f, rev: r3, text: f.text }, 4n), bindingOf(g, 4n)],
        dropStaged: [H(f.text)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      let i = asked(yield request());
      yield sstore(E);
      yield scommit(editTx(f, { rev: r2, text: E, seq: 3n, base: f.rev, op: o2 }));
      yield answer(i.connection, pushResult(3n, okResult(o2, r2, E, f.file, P, 3n), 1n));
      yield scommit(
        editTx(f, { rev: r3, text: f.text, seq: 4n, base: r2, op: o3, origin: "restore" }),
      );
      i = asked(yield request());
      yield answer(
        i.connection,
        pageOf(2n, 3n, 4n, [{ seq: 4n, file: f.file, rev: r3, text: f.text, path: P }]),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f, g]);
    run.apply({ kind: "settle" });
    if (owner) {
      run.apply({ kind: "owner-action", action: "restore-file", target: String(g.file) });
      run.apply({ kind: "settle" });
    }
    saveStep(run, E);
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    if (retention) retire(run, E, r2, 3n, 4n);
    return run;
  }

  test("control: no owner restore was ever issued", () => {
    caught(restoreRun(false, false), "INV-2", /G5:unexplained-revision/);
  });
  test("attack: a restore of another file, issued before the edit, explains this rollback", () => {
    caught(restoreRun(true, false), "INV-2", /G5:unexplained-revision/);
  });
  test("attack: the same, followed by retention of the acknowledged edit", () => {
    caught(restoreRun(true, true), "INV-2", /G5:unexplained-revision/);
  });
});

describe("R3-C8: INV-11 judges the commit and the wire, not the machine's record", () => {
  function gapsRun(
    opts: { record?: boolean; outcome?: string; opKind?: string },
    retention: boolean,
  ) {
    const f = startFile();
    const [E1, E2] = ["FIRST EDIT", "THE USER'S LATEST EDIT"];
    const [r2, r3, r4, o2, o3, o4] = [REV(52), REV(53), REV(54), OP(62), OP(63), OP(64)];
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(E1);
      yield send(pushOf(editOp(o2, f.file, f.rev, E1), 1n));
      yield response();
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf({ ...f, rev: r2, text: E1 }, 2n)],
        dropStaged: [H(E1)],
      });
      yield vaultEvent(P);
      yield vread(P);
      yield stage(E2);
      yield send(pushOf(editOp(o3, f.file, r2, E2), 2n));
      yield response();
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf({ ...f, rev: r3, text: E2 }, 3n)],
        dropStaged: [H(E2)],
      });
      yield on((input) => input.kind === "app-state");
      yield stage(E1);
      yield send(pushOf(editOp(o4, f.file, f.rev, E1), 3n));
      yield response();
      yield vwrite(P, E1, H(E2));
      yield dcommit({
        state: deviceState(4n),
        putBindings: [bindingOf({ ...f, rev: r4, text: E1 }, 4n)],
        dropStaged: [H(E1)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      let i = asked(yield request());
      yield sstore(E1);
      yield scommit(editTx(f, { rev: r2, text: E1, seq: 2n, base: f.rev, op: o2 }));
      yield answer(i.connection, pushResult(2n, okResult(o2, r2, E1, f.file, P, 2n), 1n));
      i = asked(yield request());
      yield sstore(E2);
      yield scommit(editTx(f, { rev: r3, text: E2, seq: 3n, base: r2, op: o3 }));
      yield answer(i.connection, pushResult(3n, okResult(o3, r3, E2, f.file, P, 3n), 2n));
      i = asked(yield request());
      yield scommit(
        editTx(f, { rev: r4, text: E1, seq: 4n, base: f.rev, expect: r3, op: o4, ...opts }),
      );
      yield answer(i.connection, pushResult(4n, okResult(o4, r4, E1, f.file, P, 4n), 3n));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    saveStep(run, E1);
    saveStep(run, E2);
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    if (retention) retire(run, E2, r3, 3n, 4n);
    plain(run, P, E1);
    return run;
  }

  test("control: an honest record is judged", () => {
    caught(gapsRun({}, false), "INV-11", /differing-revision/);
  });
  test("attack: the commit carries no operation record", () => {
    caught(gapsRun({ record: false }, false), "INV-11", /differing-revision/);
  });
  test("attack: no record is itself an INV-5 violation", () => {
    caught(gapsRun({ record: false }, false), "INV-5", /commit-without-record/);
  });
  test("attack: the outcome is recorded as revived on a live file", () => {
    caught(gapsRun({ outcome: "revived" }, false), "INV-11", /differing-revision/);
  });
  test("attack: the record calls the edit a create", () => {
    caught(gapsRun({ opKind: "create" }, false), "INV-11", /differing-revision/);
  });
  test("attack: no record, then retention of the latest edit", () => {
    caught(gapsRun({ record: false }, true), "INV-11", /differing-revision/);
  });
  test("attack: retention of a revision a stale edit overwrote is not lawful", () => {
    caught(gapsRun({ record: false }, true), "INV-2", /acknowledged-hash/);
  });
});

describe("R3-C9: a merge must be computed from the operation's own device version", () => {
  const f = startFile("SERVER TEXT");
  const E = "THE USER'S EDIT, ONLY COPY";
  const [rd, rm, o] = [REV(50), REV(51), OP(40)];

  function mergeRun(wrongInput: boolean, retention: boolean) {
    const M = wrongInput ? f.text : "SERVER TEXT plus THE USER'S EDIT";
    const input = {
      path: P,
      base: bytes(f.text),
      device: bytes(wrongInput ? f.text : E),
      server: bytes(f.text),
    };
    const merge = { merges: [{ input, result: { kind: "merged", content: bytes(M) } }] };
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(E);
      yield { kind: "merge", input };
      yield send(pushOf(mergeOperation(M), 1n));
      yield response();
      yield stage(M);
      yield vwrite(P, M, H(E));
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf({ ...f, rev: rm, text: M }, 2n)],
        dropStaged: [H(E), H(M)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      const i = asked(yield request());
      yield sstore(E);
      if (M !== f.text) yield sstore(M);
      yield scommit(mergeCommit(M, "merge", "merged", "merged"));
      yield answer(i.connection, pushResult(2n, mergeResult(M)));
      yield never();
    });
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: server,
      deviceMachine: device,
      merge: merge as never,
    });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    run.apply({ kind: "save", device: "A", path: P, content: bytes(E), derived: "local" });
    run.apply({ kind: "settle" });
    if (retention) retire(run, E, rd, 2n, 3n);
    plain(run, P, M);
    return run;
  }

  const mergeOperation = (M: string) => ({
    kind: "merge",
    operationId: o,
    envelope: null,
    file: f.file,
    base: { revision: f.rev, epoch: EPOCH },
    deviceVersion: { hash: H(E), size: bytes(E).length },
    merged: { hash: H(M), size: bytes(M).length },
  });

  const mergeCommit = (M: string, kind: "merge" | "edit", role: string, outcome: string) =>
    commitOf({
      seq: 2n,
      head: 1n,
      kind,
      file: f.file,
      rev: rm,
      op: o,
      path: P,
      text: M,
      role: role as "merged",
      ordinal: 3,
      expectLatest: f.rev,
      parents: [f.rev, rd],
      before: [
        {
          rev: rd,
          file: f.file,
          op: o,
          hash: H(E),
          seq: 2n,
          ordinal: 2,
          path: P,
          role: "device-version",
          parents: [f.rev],
        },
      ],
      operation: {
        vaultId: V,
        operationId: o,
        kind: "merge",
        target: { kind: "file", file: f.file },
        base: f.rev,
        contentHash: H(M),
        outcome,
        result: { revision: rm, file: f.file, currentPath: P },
        decidedAtHead: toSeq(2n),
      },
    });

  const mergeResult = (M: string) => ({
    operationId: o,
    outcome: "merged",
    revision: { revision: rm, epoch: EPOCH },
    deviceVersionRevision: { revision: rd, epoch: EPOCH },
    contentHash: H(M),
    position: positionAt(2n),
    file: f.file,
    currentPath: P,
  });

  test("control: an honest merge passes", () => {
    clean(mergeRun(false, false));
  });
  test("attack: a merge computed from the wrong device input", () => {
    caught(mergeRun(true, false), "INV-4", /merge-invalid/);
  });
  test("attack: the same, followed by retention of the device's version", () => {
    caught(mergeRun(true, true), "INV-2", /acknowledged-hash/);
  });

  function labelRun(honestLabel: boolean) {
    const J = "JUNK NO MERGE EVER PRODUCED";
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(E);
      yield send(pushOf(mergeOperation(J), 1n));
      yield response();
      yield stage(J);
      yield vwrite(P, J, H(E));
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf({ ...f, rev: rm, text: J }, 2n)],
        dropStaged: [H(E), H(J)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      const i = asked(yield request());
      yield sstore(E);
      yield sstore(J);
      yield scommit(
        honestLabel
          ? mergeCommit(J, "merge", "merged", "merged")
          : mergeCommit(J, "edit", "current", "committed"),
      );
      yield answer(i.connection, pushResult(2n, mergeResult(J)));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    run.apply({ kind: "save", device: "A", path: P, content: bytes(E), derived: "local" });
    run.apply({ kind: "settle" });
    retire(run, E, rd, 2n, 3n);
    plain(run, P, J);
    return run;
  }

  test("control: the junk labelled as a merge fails", () => {
    caught(labelRun(true), "INV-4", /merge-invalid/);
  });
  test("attack: the junk labelled as an ordinary edit is judged as the merge it is", () => {
    caught(labelRun(false), "INV-4", /merge-invalid/);
  });
});

describe("R3-C6: two notes on one device are never folded into one logical file", () => {
  function foldRun(note: string) {
    const f = startFile("TEMPLATE TEXT");
    const E = "THE REPORT THE USER WROTE, ONLY COPY";
    const [g, rm, rg, om, og] = [FILE(13), REV(52), REV(53), OP(62), OP(63)];
    const device = program(function* (): Generated {
      yield on((input) => input.kind === "app-state");
      yield send(pullRequest(1n));
      yield response();
      yield send(pushOf(moveOp(om, f.file, f.rev, Q), 2n));
      yield response();
      yield vread(P);
      yield stage(note);
      yield send(pushOf(createOp(og, P, note), 3n));
      yield response();
      yield stage(f.text);
      yield vwrite(Q, f.text, H(E));
      yield dcommit({
        state: deviceState(3n),
        putBindings: [
          bindingOf({ ...f, rev: rm, path: Q }, 3n),
          bindingOf({ file: g, rev: rg, op: og, path: P, text: note }, 3n),
        ],
        dropStaged: [H(note), H(f.text)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      let i = asked(yield request());
      yield answer(
        i.connection,
        pageOf(1n, 0n, 1n, [
          { seq: 1n, kind: "create", file: f.file, rev: f.rev, text: f.text, path: P },
        ]),
      );
      i = asked(yield request());
      yield scommit(
        commitOf({
          seq: 2n,
          head: 1n,
          kind: "move" as never,
          file: f.file,
          rev: rm,
          op: om,
          path: Q,
          text: f.text,
          ordinal: 2,
          expectLatest: f.rev,
          parents: [f.rev],
          operation: opRecord(
            om,
            "move",
            { kind: "file", file: f.file },
            f.rev,
            f.text,
            rm,
            f.file,
            Q,
            2n,
          ) as never,
        }),
      );
      yield answer(
        i.connection,
        pushResult(
          2n,
          {
            operationId: om,
            outcome: "committed",
            revision: { revision: rm, epoch: EPOCH },
            position: positionAt(2n),
            file: f.file,
            currentPath: Q,
          },
          2n,
        ),
      );
      i = asked(yield request());
      if (note !== f.text) yield sstore(note);
      yield scommit(
        commitOf({
          seq: 3n,
          head: 2n,
          kind: "create",
          file: g,
          rev: rg,
          op: og,
          path: P,
          text: note,
        }),
      );
      yield answer(i.connection, pushResult(3n, okResult(og, rg, note, g, P, 3n), 3n));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    run.apply({ kind: "move", device: "A", fromPath: P, toPath: Q });
    run.apply({ kind: "save", device: "A", path: Q, content: bytes(E), derived: "local" });
    run.apply({ kind: "save", device: "A", path: P, content: bytes(note), derived: "none" });
    run.apply({ kind: "settle" });
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    plain(run, Q, f.text);
    plain(run, P, note);
    return run;
  }

  test("control: the new note holds different text", () => {
    caught(foldRun("A DIFFERENT NEW NOTE"), "INV-7", /unacknowledged-lost/);
  });
  test("attack: the new note starts from the same template bytes", () => {
    caught(foldRun("TEMPLATE TEXT"), "INV-7", /unacknowledged-lost/);
  });
});

describe("R3-C7: a note already in the vault at pairing has full duties", () => {
  function seededRun(how: "seed" | "save") {
    const f = startFile("SERVER TEXT");
    const S = "LOCAL NOTE THE SERVER NEVER SAW";
    const device = program(function* (): Generated {
      yield on((input) => input.kind === "app-state");
      yield stage(f.text);
      yield vwrite(P, f.text, H(S));
      yield dcommit({
        state: deviceState(1n),
        putBindings: [bindingOf(f, 1n)],
        dropStaged: [H(f.text)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    storeSeed(run, f.text);
    plain(run, P, f.text);
    run.seedServerCommit(
      commitOf({ seq: 1n, head: 0n, file: f.file, rev: f.rev, op: f.op, path: P, text: f.text }),
    );
    if (how === "seed") run.deviceDoubles("A").vault.seedFile(P, bytes(S));
    else run.apply({ kind: "save", device: "A", path: P, content: bytes(S), derived: "none" });
    run.seedDeviceCommit("A", { state: deviceState(0n) } as never);
    run.apply({ kind: "settle" });
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    return run;
  }

  test("control: the same note written by a save", () => {
    caught(seededRun("save"), "INV-7", /unacknowledged-lost/);
  });
  test("attack: the note was already in the vault at pairing", () => {
    caught(seededRun("seed"), "INV-7", /unacknowledged-lost/);
  });
});

describe("R3-M1: an outcome only exempts what its decision table allows", () => {
  function outcomeRun(outcome: "stale" | "path-rejected") {
    const f = startFile();
    const E = "THE USER'S EDIT THAT NEVER SYNCS";
    const o = OP(61);
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(E);
      yield send(pushOf(editOp(o, f.file, f.rev, E), 1n));
      yield response();
      yield dcommit({
        state: deviceState(1n),
        putBlocked: [
          { fileId: f.file, path: P, operationId: o, contentHash: H(E), reason: "path-rejected" },
        ],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      const i = asked(yield request());
      yield scommit({
        vault: V,
        expect: { head: toSeq(1n), files: [] },
        operation: {
          vaultId: V,
          operationId: o,
          kind: "edit",
          target: { kind: "file", file: f.file },
          base: f.rev,
          contentHash: H(E),
          outcome,
          result: { file: f.file, currentPath: P },
          decidedAtHead: toSeq(1n),
        },
      });
      yield answer(
        i.connection,
        pushResult(
          1n,
          {
            operationId: o,
            outcome,
            file: f.file,
            ...(outcome === "path-rejected" ? { reason: "invalid-path" } : {}),
            ...(outcome === "stale" ? { revision: { revision: f.rev, epoch: EPOCH } } : {}),
          },
          1n,
        ),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    run.apply({ kind: "save", device: "A", path: P, content: bytes(E), derived: "local" });
    run.apply({ kind: "settle" });
    return run;
  }

  test("control: the server answers stale and never resolves it", () => {
    caught(outcomeRun("stale"), "INV-1", /device:content/);
  });
  test("attack: path-rejected on an ordinary edit exempts nothing", () => {
    caught(outcomeRun("path-rejected"), "INV-1", /device:content/);
  });
});

describe("R3-M2: a device's own move says nothing about where a note belongs", () => {
  const JUNK = "trash/moved-aside.md" as VaultPath;

  function moveRun(move: boolean) {
    const f = startFile();
    const E = "THE USER'S EDIT OF a.md";
    const [g, rg, oc] = [FILE(13), REV(53), OP(61)];
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      if (move) {
        yield vmove(P, JUNK, H(E), "absent");
      } else {
        yield vread(P);
        yield stage(E);
        yield stage(f.text);
        yield vwrite(P, f.text, H(E), 8);
        yield vwrite(JUNK, E, "absent", 9);
      }
      yield vread(JUNK);
      yield stage(E);
      yield send(pushOf(createOp(oc, JUNK, E), 1n));
      yield response();
      if (move) {
        yield stage(f.text);
        yield vwrite(P, f.text, "absent");
      }
      yield dcommit({
        state: deviceState(2n),
        putBindings: [
          bindingOf(f, 2n),
          bindingOf({ file: g, rev: rg, op: oc, path: JUNK, text: E }, 2n),
        ],
        dropStaged: [H(E), H(f.text)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      const i = asked(yield request());
      yield sstore(E);
      yield scommit(
        commitOf({
          seq: 2n,
          head: 1n,
          kind: "create",
          file: g,
          rev: rg,
          op: oc,
          path: JUNK,
          text: E,
        }),
      );
      yield answer(i.connection, pushResult(2n, okResult(oc, rg, E, g, JUNK, 2n), 1n));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    run.apply({ kind: "save", device: "A", path: P, content: bytes(E), derived: "local" });
    run.apply({ kind: "settle" });
    plain(run, JUNK, E);
    return run;
  }

  test("control: the device writes the copy instead of moving the file", () => {
    caught(moveRun(false), "INV-7", /G4:no-provenance/);
  });
  test("attack: the device's own move makes the junk path the note's identity", () => {
    caught(moveRun(true), "INV-7", /G4:no-provenance/);
  });
});

describe("R3-M3: a delete is judged when it is sent", () => {
  function phantomRun(claim: boolean) {
    const f = startFile();
    const o = OP(61);
    const hold = holdIdFromBytes(new Uint8Array(16).fill(9));
    const device = program(function* (): Generated {
      yield on((input) => input.kind === "app-state");
      if (claim) {
        yield send(pushOf(deleteOp(o, f.file, f.rev), 1n));
        yield response();
        yield dcommit({
          state: deviceState(1n),
          putMissing: [{ fileId: f.file, path: P, holdId: hold }],
        });
      } else {
        yield dcommit({ state: deviceState(1n) });
      }
      yield never();
    });
    const server = program(function* (): Generated {
      if (!claim) {
        yield never();
        return;
      }
      const i = asked(yield request());
      yield scommit({
        vault: V,
        expect: { head: toSeq(1n), files: [] },
        operation: {
          vaultId: V,
          operationId: o,
          kind: "delete",
          target: { kind: "file", file: f.file },
          base: f.rev,
          contentHash: null,
          outcome: "delete-held",
          result: { file: f.file, holdId: hold },
          decidedAtHead: toSeq(1n),
        },
      });
      yield answer(
        i.connection,
        pushResult(1n, { operationId: o, outcome: "delete-held", holdId: hold, file: f.file }, 1n),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    storeSeed(run, f.text);
    run.seedServerCommit(
      commitOf({ seq: 1n, head: 0n, file: f.file, rev: f.rev, op: f.op, path: P, text: f.text }),
    );
    plain(run, P, f.text);
    run.seedDeviceCommit("A", { state: deviceState(0n) } as never);
    run.apply({ kind: "settle" });
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    return run;
  }

  test("control: the device simply never takes the file", () => {
    caught(phantomRun(false), "INV-1", /device:unbound-live/);
  });
  test("attack: a delete the user never made, held, then reported as missing", () => {
    caught(phantomRun(true), "INV-3", /G4:unrequested-delete/);
  });
});

describe("R3-M4: an undo point's position comes from the ledger", () => {
  function undoRun(position: bigint) {
    const f = startFile();
    const [E, D] = ["THE TEXT THE UNDO POINT MUST KEEP", "LATER TEXT"];
    const [r2, r3, o2, o3] = [REV(52), REV(53), OP(62), OP(63)];
    const at = (seq: bigint) => ({ vaultId: V, seq: toSeq(seq), check: positionAt(seq).check });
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
      yield vaultEvent(P);
      yield vread(P);
      yield stage(D);
      yield send(pushOf(editOp(o3, f.file, r2, D), 2n));
      yield response();
      yield dcommit({
        state: deviceState(3n),
        putBindings: [bindingOf({ ...f, rev: r3, text: D }, 3n)],
        dropStaged: [H(D)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      let i = asked(yield request());
      yield sstore(E);
      yield scommit(editTx(f, { rev: r2, text: E, seq: 2n, base: f.rev, op: o2 }));
      yield scommit({
        vault: V,
        expect: { head: toSeq(2n), files: [] },
        undoPoints: [
          {
            undoPointId: "undo-1",
            vaultId: V,
            position: at(position),
            restorePosition: at(position),
            restoreJobId: "job-1",
          },
        ],
      });
      yield answer(i.connection, pushResult(2n, okResult(o2, r2, E, f.file, P, 2n), 1n));
      i = asked(yield request());
      yield sstore(D);
      yield scommit(editTx(f, { rev: r3, text: D, seq: 3n, base: r2, op: o3 }));
      yield answer(i.connection, pushResult(3n, okResult(o3, r3, D, f.file, P, 3n), 2n));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    saveStep(run, E);
    saveStep(run, D);
    retire(run, E, r2, 2n, 3n);
    plain(run, P, D);
    return run;
  }

  test("control: an undo point at the head keeps what it needs", () => {
    clean(undoRun(2n));
  });
  test("attack: an undo point recorded one position too early protects nothing less", () => {
    caught(undoRun(1n), "INV-2", /undo-point/);
  });
});

describe("what held in round three stays held", () => {
  function rejectedWriteRun(waiting: boolean, readFirst: boolean) {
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
    const rejection = {
      kind: "rejection",
      version: 1,
      epoch: EPOCH,
      signedEpoch: null,
      requestCounter: toCounter(1n),
      code: "nonce-regressed",
    };
    const server = program(function* (): Generated {
      const first = asked(yield request());
      if (waiting) yield on((input) => input.kind === "server-origin-change");
      yield { kind: "authenticate", lane: "write", token: first.token, vault: V };
      yield answer(first.connection, rejection);
      if (readFirst) yield { kind: "load-boot", lane: "write" };
      yield scommit({ vault: V, expect: { head: toSeq(0n), files: [] }, device: record(99n) });
      yield never();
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
    const device = program(function* (): Generated {
      yield send(pull);
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    run.apply({ kind: "advance", ms: 1 });
    if (waiting) {
      run.apply({
        kind: "server-origin-change",
        change: { origin: "web", action: "edit", vault: V, path: Q, base: REV(1) },
      });
    }
    run.apply({ kind: "settle" });
    return run;
  }

  test("a rejected job's write right after the rejection is reported", () => {
    caught(rejectedWriteRun(true, false), "INV-8", /device-record/);
  });
  test("a rejected job that reads, then writes, with nothing waiting is reported", () => {
    caught(rejectedWriteRun(false, true), "INV-8", /device-record/);
  });
  test("a rejected job that reads, then writes, with a web input waiting is reported", () => {
    caught(rejectedWriteRun(true, true), "INV-8", /device-record/);
  });
  test("a machine that does nothing passes an empty run", () => {
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: silent(),
      deviceMachine: silent(),
    });
    run.apply({ kind: "settle" });
    clean(run);
  });
  test("a file row marks nothing as a conflict copy by itself", () => {
    const row = fileRow(FILE(1), REV(1), P) as { conflictCopyOf: unknown };
    if (row.conflictCopyOf !== null) throw new Error("a fresh file row is no copy");
  });
});
