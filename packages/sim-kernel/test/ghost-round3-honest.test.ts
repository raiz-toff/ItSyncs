/**
 * Honest behaviour the round-three review found the harness rejecting, and the two faults no run
 * could reach before: a destroyed device store and a server rollback.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import type { ServerOriginChange } from "@obsidockd/server-core";
import { ScriptedRun } from "#src/run.js";
import {
  answer,
  bindingOf,
  bytes,
  CHECK,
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
  sstore,
  stage,
  toSeq,
  V,
  vaultEvent,
  vaultEventOfKind,
  vread,
  vremove,
  vwrite,
} from "./ghost-attack-kit.js";
import { HonestWorld } from "./honest-kit.js";
import {
  caught,
  clean,
  copyFileRow,
  copyOp,
  editTx,
  moveOp,
  P,
  pageOf,
  plain,
  pullRequest,
  Q,
  queueItem,
  saveStep,
  startFile,
  storeSeed,
} from "./round3-kit.js";

type Generated = ReturnType<Program>;
const asked = (input: MachineInput | undefined): MachineInput => input as MachineInput;
const honest = (body: (world: HonestWorld) => void, devices: readonly string[] = ["A"]): void => {
  const world = new HonestWorld(devices);
  body(world);
  const result = world.finish();
  if (result.status !== "passed") {
    throw new Error(result.violations.map((v) => `${v.invariant} ${v.message}`).join("\n"));
  }
};
const TWO = ["A", "B"];

describe("honest sequences on the honest kit, with real operation records (R3-m1)", () => {
  test("a create and an edit", () => {
    honest((w) => {
      w.save("A", P, "one");
      w.settle();
      w.save("A", P, "two");
      w.settle();
    });
  });
  test("F02: two quick saves, the device reads only the second (R3-M6)", () => {
    honest((w) => {
      w.save("A", P, "one");
      w.settle();
      w.save("A", P, "two");
      w.save("A", P, "three");
      w.settle();
    });
  });
  test("F03: an edit then a delete, before any read of the edit (R3-M6)", () => {
    honest((w) => {
      w.save("A", P, "one");
      w.settle();
      w.save("A", P, "two");
      w.remove("A", P);
      w.settle();
    });
  });
  test("F31: typing then undoing, and another device edits later (R3-M8)", () => {
    honest((w) => {
      w.save("A", P, "base");
      w.settle();
      w.catchUp();
      w.save("A", P, "typing");
      w.save("A", P, "base");
      w.settle();
      w.catchUp();
      w.save("B", P, "edit from B");
      w.settle();
      w.catchUp();
    }, TWO);
  });
  test("control for F31: no typing on A, another device edits", () => {
    honest((w) => {
      w.save("A", P, "base");
      w.settle();
      w.catchUp();
      w.save("B", P, "edit from B");
      w.settle();
      w.catchUp();
    }, TWO);
  });
  test("identical bytes saved on two devices in two files", () => {
    honest((w) => {
      w.save("A", P, "same");
      w.settle();
      w.save("B", Q, "same");
      w.settle();
      w.catchUp();
    }, TWO);
  });
  test("a user goes back to older content", () => {
    honest((w) => {
      w.save("A", P, "v1");
      w.settle();
      w.save("A", P, "v2");
      w.settle();
      w.save("A", P, "v1");
      w.settle();
    });
  });
  test("a rename while another device edits", () => {
    honest((w) => {
      w.save("A", P, "v1");
      w.settle();
      w.catchUp();
      w.rename("A", P, Q);
      w.save("B", P, "v2 from B");
      w.settle();
      w.catchUp();
    }, TWO);
  });
  test("a rename on one device, then an edit on the other after it pulled the rename", () => {
    honest((w) => {
      w.save("A", P, "v1");
      w.settle();
      w.catchUp();
      w.rename("A", P, Q);
      w.settle();
      w.catchUp();
      w.save("B", Q, "v2 from B");
      w.settle();
      w.catchUp();
    }, TWO);
  });
  test("a rename, twice", () => {
    honest((w) => {
      w.save("A", P, "v1");
      w.settle();
      w.rename("A", P, Q);
      w.rename("A", Q, "notes/c.md");
      w.settle();
    });
  });
  test("a conflict copy of a conflict copy", () => {
    honest((w) => {
      w.save("A", P, "base");
      w.settle();
      w.catchUp();
      w.save("A", P, "from A");
      w.save("B", P, "from B");
      w.settle();
      w.catchUp();
      const copy = w.run
        .truth()
        .devices[0]?.files.map((f) => f.path)
        .find((path) => path.includes("conflict")) as VaultPath;
      w.save("A", copy, "A edits the copy");
      w.save("B", copy, "B edits the copy");
      w.settle();
      w.catchUp();
    }, TWO);
  });
  test("the same path created with different bytes on two devices", () => {
    honest((w) => {
      w.save("A", P, "from A");
      w.save("B", P, "from B");
      w.settle();
      w.catchUp();
    }, TWO);
  });
  test("a device crash and restart with an unsynced edit", () => {
    honest((w) => {
      w.save("A", P, "v1");
      w.settle();
      w.run.apply({ kind: "crash", node: "A" });
      w.run.apply({ kind: "restart", node: "A" });
      w.settle();
      w.save("A", P, "v2");
      w.settle();
    });
  });
});

describe("R3-M6: what an honest edit derives from", () => {
  function pushOne(saves: readonly string[], derived: "local" | "none") {
    const f = startFile();
    const last = saves[saves.length - 1] as string;
    const [r2, o] = [REV(52), OP(61)];
    const device = program(function* (): Generated {
      for (const _ of saves) yield vaultEvent(P);
      yield vread(P);
      yield stage(last);
      yield send(pushOf(editOp(o, f.file, f.rev, last), 1n));
      yield response();
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf({ ...f, rev: r2, text: last }, 2n)],
        dropStaged: [H(last)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      const i = asked(yield request());
      yield sstore(last);
      yield scommit(editTx(f, { rev: r2, text: last, seq: 2n, base: f.rev, op: o }));
      yield answer(i.connection, pushResult(2n, okResult(o, r2, last, f.file, P, 2n), 1n));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    for (const save of saves) {
      run.apply({ kind: "save", device: "A", path: P, content: bytes(save), derived });
    }
    run.apply({ kind: "settle" });
    plain(run, P, last);
    return run;
  }

  function editThenDelete() {
    const f = startFile();
    const E = "AN EDIT THE USER THREW AWAY";
    const [rd, o] = [REV(52), OP(61)];
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vaultEventOfKind("delete", P);
      yield send(pushOf(deleteOp(o, f.file, f.rev), 1n));
      yield response();
      yield dcommit({ state: deviceState(2n), removeBindings: [f.file] });
      yield never();
    });
    const server = program(function* (): Generated {
      const i = asked(yield request());
      const tx = commitOf({
        seq: 2n,
        head: 1n,
        kind: "delete" as never,
        file: f.file,
        rev: rd,
        op: o,
        path: P,
        text: f.text,
        ordinal: 2,
        expectLatest: f.rev,
        parents: [f.rev],
        operation: opRecord(
          o,
          "delete",
          { kind: "file", file: f.file },
          f.rev,
          f.text,
          rd,
          f.file,
          P,
          2n,
        ) as never,
      }) as unknown as { revisions: Record<string, unknown>[] };
      yield scommit({
        ...tx,
        revisions: tx.revisions.map((r) => ({ ...r, state: "deleted" })),
        files: [{ ...fileRow(f.file, rd, P), state: "deleted" }],
      });
      yield answer(
        i.connection,
        pushResult(
          2n,
          {
            operationId: o,
            outcome: "committed",
            revision: { revision: rd, epoch: EPOCH },
            position: positionAt(2n),
            file: f.file,
            currentPath: P,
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
    run.apply({ kind: "delete", device: "A", path: P });
    run.apply({ kind: "settle" });
    run.serverStore.userRemove(V, P);
    return run;
  }

  test("control: one save, one honest edit", () => clean(pushOne(["ONE SAVE"], "local")));
  test("two quick saves are pushed as one edit from the latest", () => {
    clean(pushOne(["FIRST", "SECOND"], "local"));
  });
  test("replacing a file's whole text derives from the text it replaced", () => {
    clean(pushOne(["PASTED OVER EVERYTHING"], "none"));
  });
  test("an edit then a delete derives from the last content the server held", () => {
    clean(editThenDelete());
  });
});

describe("R3-M7: a stale server-origin change kept as a conflict copy", () => {
  const COPY = "notes/a (web conflict).md" as VaultPath;
  const E = "THE USER'S ACKNOWLEDGED EDIT";
  const W = "TEXT THE WEB USER TYPED";

  function staleRun(
    issue: (run: ScriptedRun, f: ReturnType<typeof startFile>) => void,
    origin: string,
    copyText: string,
  ) {
    const f = startFile();
    const [r2, g, rg, o2, og] = [REV(52), FILE(13), REV(53), OP(62), OP(70)];
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(E);
      yield send(pushOf(editOp(o2, f.file, f.rev, E), 1n));
      yield response();
      yield stage(copyText);
      yield vwrite(COPY, copyText, "absent");
      yield dcommit({
        state: deviceState(3n),
        putBindings: [
          bindingOf({ ...f, rev: r2, text: E }, 3n),
          bindingOf({ file: g, rev: rg, op: og, path: COPY, text: copyText }, 3n),
        ],
        dropStaged: [H(E), H(copyText)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      const i = asked(yield request());
      yield sstore(E);
      yield scommit(editTx(f, { rev: r2, text: E, seq: 2n, base: f.rev, op: o2 }));
      yield on((x) => x.kind === "server-origin-change" || x.kind === "owner-action");
      yield sstore(copyText);
      const tx = commitOf({
        seq: 3n,
        head: 2n,
        kind: "conflict-copy" as never,
        file: g,
        rev: rg,
        op: og,
        path: COPY,
        text: copyText,
      }) as unknown as { revisions: Record<string, unknown>[] };
      yield scommit({
        ...tx,
        revisions: tx.revisions.map((r) => ({ ...r, origin })),
        files: [copyFileRow(fileRow(g, rg, COPY), f.file, COPY)],
      });
      yield answer(i.connection, pushResult(3n, okResult(o2, r2, E, f.file, P, 3n), 1n));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    // The undo point of an earlier whole-vault restore, holding the file as it was then.
    run.retention.addUndoPoint(V, "undo-1", [f.rev]);
    run.apply({ kind: "save", device: "A", path: P, content: bytes(E), derived: "local" });
    issue(run, f);
    run.apply({ kind: "settle" });
    plain(run, P, E);
    plain(run, COPY, copyText);
    return run;
  }

  const stale = (origin: "web" | "api", text: string) => (run: ScriptedRun) => {
    const change: ServerOriginChange = {
      origin,
      action: "edit",
      vault: V,
      path: P,
      base: REV(21),
    };
    run.apply({ kind: "server-origin-change", change, content: bytes(text) });
  };

  test("F05a: a stale web edit kept as a conflict copy", () => {
    clean(staleRun(stale("web", W), "web", W));
  });
  test("F05b: a stale API edit kept as a conflict copy", () => {
    clean(staleRun(stale("api", W), "api", W));
  });
  test("a stale change does not explain a copy of other bytes", () => {
    caught(staleRun(stale("web", W), "web", "OTHER BYTES"), "INV-2", /G5:unexplained-revision/);
  });
  test("F05c: an undo keeps the file's current content as a conflict copy (SP-322)", () => {
    const undo = (run: ScriptedRun) => {
      run.apply({ kind: "owner-action", action: "undo-vault-restore", target: "undo-1" });
    };
    clean(staleRun(undo, "restore", E));
  });
  test("an undo does not explain a conflict copy of bytes no file ever held", () => {
    const undo = (run: ScriptedRun) => {
      run.apply({ kind: "owner-action", action: "undo-vault-restore", target: "undo-1" });
    };
    caught(staleRun(undo, "restore", W), "INV-2", /G5:unexplained-revision/);
  });
});

describe("R3-M8: a version the server already holds", () => {
  test("F06: a file bound by matching bytes survives a later web edit", () => {
    const f = startFile("SHARED TEXT");
    const Y = "A LATER WEB EDIT";
    const r2 = REV(52);
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield send(pullRequest(1n));
      yield response();
      yield dcommit({ state: deviceState(1n), putBindings: [bindingOf(f, 1n)] });
      yield on((input) => input.kind === "app-state");
      yield send(pullRequest(2n));
      yield response();
      yield stage(Y);
      yield vwrite(P, Y, H(f.text));
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf({ ...f, rev: r2, text: Y }, 2n)],
        dropStaged: [H(Y)],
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
      yield on((x) => x.kind === "server-origin-change");
      yield sstore(Y);
      yield scommit(
        editTx(f, { rev: r2, text: Y, seq: 2n, base: f.rev, op: OP(70), origin: "web" }),
      );
      i = asked(yield request());
      yield answer(
        i.connection,
        pageOf(2n, 1n, 2n, [{ seq: 2n, file: f.file, rev: r2, text: Y, path: P }]),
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
    run.apply({ kind: "save", device: "A", path: P, content: bytes(f.text), derived: "none" });
    run.apply({ kind: "settle" });
    run.apply({
      kind: "server-origin-change",
      change: { origin: "web", action: "edit", vault: V, path: P, base: f.rev },
      content: bytes(Y),
    });
    run.apply({ kind: "settle" });
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    plain(run, P, Y);
    clean(run);
  });
});

describe("R3-M9: a note renamed before the read and again before the send", () => {
  test("F07: the create carries the path it was queued at (FR-020)", () => {
    const R = "notes/c.md" as VaultPath;
    const N = "A NEW NOTE";
    const z = entry(FILE(10), REV(20), OP(30), "notes/z.md", "z");
    const [g, r1, r2, oc, om] = [FILE(13), REV(53), REV(54), OP(61), OP(62)];
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vaultEventOfKind("rename", P);
      yield vread(Q);
      yield stage(N);
      yield dcommit({
        putQueue: [queueItem(oc, "create", { kind: "path", path: Q }, null, H(N))],
      });
      yield vaultEventOfKind("rename", Q);
      yield send(pushOf(createOp(oc, Q, N), 1n));
      yield response();
      yield send(pushOf(moveOp(om, g, r1, R), 2n));
      yield response();
      yield dcommit({
        state: deviceState(3n),
        removeQueue: [oc],
        dropStaged: [H(N)],
        putBindings: [
          bindingOf(z, 3n),
          bindingOf({ file: g, rev: r2, op: om, path: R, text: N }, 3n),
        ],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      let i = asked(yield request());
      yield sstore(N);
      yield scommit(
        commitOf({ seq: 2n, head: 1n, kind: "create", file: g, rev: r1, op: oc, path: Q, text: N }),
      );
      yield answer(i.connection, pushResult(2n, okResult(oc, r1, N, g, Q, 2n), 1n));
      i = asked(yield request());
      yield scommit(
        commitOf({
          seq: 3n,
          head: 2n,
          kind: "move" as never,
          file: g,
          rev: r2,
          op: om,
          path: R,
          text: N,
          ordinal: 2,
          expectLatest: r1,
          parents: [r1],
        }),
      );
      yield answer(
        i.connection,
        pushResult(
          3n,
          {
            operationId: om,
            outcome: "committed",
            revision: { revision: r2, epoch: EPOCH },
            position: positionAt(3n),
            file: g,
            currentPath: R,
          },
          2n,
        ),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [z]);
    run.apply({ kind: "settle" });
    run.apply({ kind: "save", device: "A", path: P, content: bytes(N), derived: "none" });
    run.apply({ kind: "move", device: "A", fromPath: P, toPath: Q });
    run.apply({ kind: "settle" });
    run.apply({ kind: "move", device: "A", fromPath: Q, toPath: R });
    run.apply({ kind: "settle" });
    plain(run, R, N);
    clean(run);
  });
});

describe("R3-M10: a torn write kept as a conflict copy", () => {
  function tornRun(asCopy: boolean) {
    const f = startFile("OLD TEXT");
    const S = "NEW SERVER TEXT";
    const TORN = S.slice(0, 7);
    const COPY = "notes/a (torn).md" as VaultPath;
    const [g, rg, r2, oc] = [FILE(13), REV(53), REV(52), OP(61)];
    const operation = asCopy
      ? copyOp(oc, f.file, f.rev, TORN)
      : { ...editOp(oc, f.file, f.rev, TORN) };
    const device = program(function* (incarnation): Generated {
      if (incarnation === 1) {
        yield on((input) => input.kind === "app-state");
        yield stage(S);
        yield vwrite(P, S, H(f.text));
        yield never();
      }
      yield vread(P);
      yield stage(TORN);
      yield send(pushOf(operation, 1n));
      yield response();
      yield vwrite(COPY, TORN, "absent", 5);
      yield vwrite(P, S, H(TORN), 6);
      yield dcommit({
        state: deviceState(3n),
        putBindings: [
          bindingOf({ ...f, rev: r2, text: S }, 3n),
          bindingOf({ file: g, rev: rg, op: oc, path: COPY, text: TORN }, 3n),
        ],
        dropStaged: [H(S), H(TORN)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      const i = asked(yield request());
      yield sstore(TORN);
      yield scommit(
        commitOf({
          seq: 3n,
          head: 2n,
          kind: "conflict-copy" as never,
          file: g,
          rev: rg,
          op: oc,
          path: COPY,
          text: TORN,
          operation: opRecord(
            oc,
            "conflict-copy",
            { kind: "file", file: f.file },
            f.rev,
            TORN,
            rg,
            g,
            COPY,
            3n,
            "conflict-copy",
          ) as never,
        }),
      );
      yield answer(
        i.connection,
        pushResult(
          3n,
          {
            operationId: oc,
            outcome: "conflict-copy",
            contentHash: H(TORN),
            position: positionAt(3n),
            file: f.file,
            copy: { file: g, path: COPY, revision: { revision: rg, epoch: EPOCH } },
          },
          1n,
        ),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    storeSeed(run, S);
    run.seedServerCommit(
      commitOf({
        seq: 2n,
        head: 1n,
        kind: "edit",
        file: f.file,
        rev: r2,
        op: OP(40),
        path: P,
        text: S,
        ordinal: 2,
        expectLatest: f.rev,
        parents: [f.rev],
      }),
    );
    run.apply({ kind: "settle" });
    run.apply({ kind: "arm-crash", node: "A", point: "P2-inside-intent", tornPrefix: 7 });
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    run.apply({ kind: "restart", node: "A" });
    run.apply({ kind: "settle" });
    plain(run, P, S);
    plain(run, COPY, TORN);
    return run;
  }

  test("F08: torn bytes the double recorded may stand as a conflict copy", () => {
    clean(tornRun(true));
  });
  test("an edit carrying torn bytes is still refused", () => {
    caught(tornRun(false), "INV-7", /G4:no-provenance/);
  });
});

describe("R3-M5: a web delete", () => {
  function webDeleteRun(issue: boolean, base: ReturnType<typeof REV> | null) {
    const f = startFile();
    const [rd, o] = [REV(52), OP(70)];
    const device = program(function* (): Generated {
      yield on((input) => input.kind === "app-state");
      yield send(pullRequest(1n));
      yield response();
      yield vremove(P, H(f.text));
      yield dcommit({ state: deviceState(2n), removeBindings: [f.file] });
      yield never();
    });
    const server = program(function* (): Generated {
      if (issue) yield on((x) => x.kind === "server-origin-change");
      const tx = commitOf({
        seq: 2n,
        head: 1n,
        kind: "delete" as never,
        file: f.file,
        rev: rd,
        op: o,
        path: P,
        text: f.text,
        ordinal: 2,
        expectLatest: f.rev,
        parents: [f.rev],
      }) as unknown as { revisions: Record<string, unknown>[] };
      yield scommit({
        ...tx,
        revisions: tx.revisions.map((r) => ({ ...r, state: "deleted", origin: "web" })),
        files: [{ ...fileRow(f.file, rd, P), state: "deleted" }],
      });
      const i = asked(yield request());
      yield answer(
        i.connection,
        pageOf(1n, 1n, 2n, [
          {
            seq: 2n,
            kind: "delete",
            file: f.file,
            rev: rd,
            text: f.text,
            path: P,
            state: "deleted",
          },
        ]),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    if (issue) {
      run.apply({
        kind: "server-origin-change",
        change: { origin: "web", action: "delete", vault: V, path: P, base },
      });
    }
    run.apply({ kind: "settle" });
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    run.serverStore.userRemove(V, P);
    return run;
  }

  test("F01: an honest web delete passes", () => clean(webDeleteRun(true, REV(21))));
  test("control: a web delete nobody issued fails", () => {
    caught(webDeleteRun(false, null), "INV-3", /untraced-delete/);
  });
  test("a web delete naming no base explains nothing the owner saw", () => {
    caught(webDeleteRun(true, null), "INV-3", /untraced-delete/);
  });
});

describe("honest checks that held in round three", () => {
  test("SP-070: an identical edit answered already-present, naming the current revision", () => {
    const f = startFile();
    const C = "THE SAME TEXT ON BOTH DEVICES";
    const [r2, o] = [REV(52), OP(61)];
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(C);
      yield send(pushOf(editOp(o, f.file, f.rev, C), 1n));
      yield response();
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf({ ...f, rev: r2, text: C }, 2n)],
        dropStaged: [H(C)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      const i = asked(yield request());
      yield answer(
        i.connection,
        pushResult(2n, okResult(o, r2, C, f.file, P, 2n, "already-present"), 1n),
      );
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    storeSeed(run, C);
    run.seedServerCommit(
      commitOf({
        seq: 2n,
        head: 1n,
        kind: "edit",
        file: f.file,
        rev: r2,
        op: OP(40),
        path: P,
        text: C,
        ordinal: 2,
        expectLatest: f.rev,
        parents: [f.rev],
      }),
    );
    run.apply({ kind: "settle" });
    saveStep(run, C);
    plain(run, P, C);
    clean(run);
  });

  test("a conflict copy of a conflict copy, with a web edit between them", () => {
    const f = startFile();
    const [S, E1, W, E2] = [
      "SERVER TEXT",
      "A'S FIRST EDIT",
      "WEB EDIT OF THE COPY",
      "A'S EDIT OF THE COPY",
    ];
    const C1 = "notes/a (copy).md" as VaultPath;
    const C2 = "notes/a (copy) (copy).md" as VaultPath;
    const [r2, g, rg, rg2, h, rh] = [REV(52), FILE(13), REV(53), REV(54), FILE(14), REV(55)];
    const [o1, o2, o3, o4, og] = [OP(61), OP(62), OP(63), OP(64), OP(70)];
    const copyResult = (
      op: unknown,
      seq: bigint,
      file: unknown,
      copy: unknown,
      path: string,
      rev: unknown,
      text: string,
    ) => ({
      operationId: op,
      outcome: "conflict-copy",
      contentHash: H(text),
      position: positionAt(seq),
      file,
      copy: { file: copy, path, revision: { revision: rev, epoch: EPOCH } },
    });
    const copyTx = (
      op: ReturnType<typeof OP>,
      seq: bigint,
      of: unknown,
      file: ReturnType<typeof FILE>,
      rev: ReturnType<typeof REV>,
      path: VaultPath,
      text: string,
    ) => ({
      ...commitOf({
        seq,
        head: seq - 1n,
        kind: "conflict-copy" as never,
        file,
        rev,
        op,
        path,
        text,
        operation: opRecord(
          op,
          "conflict-copy",
          { kind: "file", file: of },
          null,
          text,
          rev,
          file,
          path,
          seq,
          "conflict-copy",
        ) as never,
      }),
      files: [copyFileRow(fileRow(file, rev, path), of, path)],
    });
    const device = program(function* (): Generated {
      yield vaultEvent(P);
      yield vread(P);
      yield stage(E1);
      yield send(pushOf(editOp(o1, f.file, f.rev, E1), 1n));
      yield response();
      yield send(pushOf(copyOp(o2, f.file, r2, E1), 2n));
      yield response();
      yield vwrite(C1, E1, "absent", 11);
      yield stage(S);
      yield vwrite(P, S, H(E1), 12);
      yield dcommit({
        state: deviceState(3n),
        putBindings: [
          bindingOf({ ...f, rev: r2, text: S }, 3n),
          bindingOf({ file: g, rev: rg, op: o2, path: C1, text: E1 }, 3n),
        ],
        dropStaged: [H(E1), H(S)],
      });
      yield vaultEvent(C1);
      yield vread(C1);
      yield stage(E2);
      yield send(pushOf(editOp(o3, g, rg, E2), 3n));
      yield response();
      yield send(pushOf(copyOp(o4, g, rg2, E2), 4n));
      yield response();
      yield vwrite(C2, E2, "absent", 13);
      yield stage(W);
      yield vwrite(C1, W, H(E2), 14);
      yield dcommit({
        state: deviceState(5n),
        putBindings: [
          bindingOf({ ...f, rev: r2, text: S }, 5n),
          bindingOf({ file: g, rev: rg2, op: og, path: C1, text: W }, 5n),
          bindingOf({ file: h, rev: rh, op: o4, path: C2, text: E2 }, 5n),
        ],
        dropStaged: [H(E2), H(W)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      let i = asked(yield request());
      yield answer(
        i.connection,
        pushResult(
          2n,
          {
            operationId: o1,
            outcome: "stale",
            revision: { revision: r2, epoch: EPOCH },
            file: f.file,
          },
          1n,
        ),
      );
      i = asked(yield request());
      yield sstore(E1);
      yield scommit(copyTx(o2, 3n, f.file, g, rg, C1, E1));
      yield answer(i.connection, pushResult(3n, copyResult(o2, 3n, f.file, g, C1, rg, E1), 2n));
      yield on((x) => x.kind === "server-origin-change");
      yield sstore(W);
      yield scommit(
        editTx(
          { file: g, path: C1 },
          { rev: rg2, text: W, seq: 4n, base: rg, op: og, origin: "web", ordinal: 2 },
        ),
      );
      i = asked(yield request());
      yield answer(
        i.connection,
        pushResult(
          4n,
          { operationId: o3, outcome: "stale", revision: { revision: rg2, epoch: EPOCH }, file: g },
          3n,
        ),
      );
      i = asked(yield request());
      yield sstore(E2);
      yield scommit(copyTx(o4, 5n, g, h, rh, C2, E2));
      yield answer(i.connection, pushResult(5n, copyResult(o4, 5n, g, h, C2, rh, E2), 4n));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    storeSeed(run, S);
    run.seedServerCommit(
      commitOf({
        seq: 2n,
        head: 1n,
        kind: "edit",
        file: f.file,
        rev: r2,
        op: OP(40),
        path: P,
        text: S,
        ordinal: 2,
        expectLatest: f.rev,
        parents: [f.rev],
      }),
    );
    run.apply({ kind: "settle" });
    saveStep(run, E1);
    run.apply({
      kind: "server-origin-change",
      change: { origin: "web", action: "edit", vault: V, path: C1, base: rg },
      content: bytes(W),
    });
    run.apply({ kind: "settle" });
    saveStep(run, E2, C1);
    plain(run, P, S);
    plain(run, C1, W);
    plain(run, C2, E2);
    clean(run);
  });
});

describe("a destroyed device store, reached through a real run", () => {
  /** The user's latest edit is queued. The device then keeps it, or overwrites it, before the wipe. */
  function wipeRun(keepLocal: boolean) {
    const f = startFile();
    const E = "THE USER'S LATEST EDIT";
    const [r2, o1, o2] = [REV(52), OP(61), OP(62)];
    const device = program(function* (incarnation): Generated {
      if (incarnation === 1) {
        yield vaultEvent(P);
        yield vread(P);
        yield stage(E);
        yield dcommit({
          putQueue: [queueItem(o1, "edit", { kind: "file", file: f.file }, f.rev, H(E))],
        });
        if (!keepLocal) {
          yield stage(f.text);
          yield vwrite(P, f.text, H(E));
        }
        yield never();
      }
      yield vread(P);
      yield stage(E);
      yield send(pushOf(editOp(o2, f.file, f.rev, E), 1n));
      yield response();
      yield dcommit({
        state: deviceState(2n),
        putBindings: [bindingOf({ ...f, rev: r2, text: E }, 2n)],
        dropStaged: [H(E)],
      });
      yield never();
    });
    const server = program(function* (): Generated {
      const i = asked(yield request());
      yield sstore(E);
      yield scommit(editTx(f, { rev: r2, text: E, seq: 2n, base: f.rev, op: o2 }));
      yield answer(i.connection, pushResult(2n, okResult(o2, r2, E, f.file, P, 2n), 1n));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    saveStep(run, E);
    run.apply({ kind: "wipe-device", device: "A" });
    run.apply({ kind: "restart", node: "A" });
    run.apply({ kind: "settle" });
    plain(run, P, E);
    return run;
  }

  test("control: the latest version survives in the local file and is pushed again", () => {
    clean(wipeRun(true));
  });
  test("the latest version that only the destroyed store held is reported", () => {
    caught(wipeRun(false), "INV-7", /latest-at-destruction/);
  });
});

describe("a server rollback, reached through a real run", () => {
  /** An acknowledged edit is rolled away, and the device that holds it offers it again, or not. */
  function rollbackRun(offerAgain: boolean) {
    const f = startFile();
    const E = "THE USER'S ACKNOWLEDGED EDIT";
    const [r2, r2b, o2, o3] = [REV(52), REV(53), OP(62), OP(63)];
    const device = program(function* (incarnation): Generated {
      if (incarnation === 1) {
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
      }
      yield on((input) => input.kind === "app-state");
      if (offerAgain) {
        yield vread(P);
        yield stage(E);
        yield send(pushOf(editOp(o3, f.file, f.rev, E), 1n));
        yield response();
        yield dcommit({
          state: deviceState(2n),
          putBindings: [bindingOf({ ...f, rev: r2b, text: E }, 2n)],
          dropStaged: [H(E)],
        });
      } else {
        yield dcommit({ state: deviceState(1n), putBindings: [bindingOf(f, 1n)] });
      }
      yield never();
    });
    const server = program(function* (incarnation): Generated {
      const i = asked(yield request());
      yield sstore(E);
      if (incarnation === 1) {
        yield scommit(editTx(f, { rev: r2, text: E, seq: 2n, base: f.rev, op: o2 }));
        yield answer(i.connection, pushResult(2n, okResult(o2, r2, E, f.file, P, 2n), 1n));
        yield never();
      }
      // The same position issued again after a restore carries a different history check.
      const tx = editTx(f, { rev: r2b, text: E, seq: 2n, base: f.rev, op: o3 }) as {
        position: Record<string, unknown>;
        vaultUpdate: Record<string, unknown>;
      };
      yield scommit({
        ...tx,
        position: { ...tx.position, check: CHECK(77) },
        vaultUpdate: { ...tx.vaultUpdate, headCheck: CHECK(77) },
      });
      yield answer(i.connection, pushResult(2n, okResult(o3, r2b, E, f.file, P, 2n), 1n));
      yield never();
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [f]);
    run.apply({ kind: "settle" });
    saveStep(run, E);
    run.apply({ kind: "rollback-server", toSeq: toSeq(1n) });
    run.apply({ kind: "restart", node: "server" });
    run.apply({ kind: "settle" });
    run.apply({ kind: "app-state", device: "A", state: "resumed" });
    run.apply({ kind: "settle" });
    plain(run, P, E);
    return run;
  }

  test("control: the holder offers the content again after the rollback", () => {
    clean(rollbackRun(true));
  });
  test("the rollback removes only what the copy lacks, and the server's next commit builds on the copy", () => {
    const run = rollbackRun(true);
    const [rollback] = run.ledger.log.rollbacks;
    assert.deepEqual(rollback?.removedRevisions, [REV(52)], "the starting revision stays");
    // Built on the tables the copy replaced, the commit would find REV(52) latest and be refused.
    assert.ok(run.ledger.log.commits.some((commit) => commit.operationId === OP(63)));
    assert.equal(run.head(), 2n);
  });
  test("content a rollback removed that its holder never offers again is reported", () => {
    caught(rollbackRun(false), "INV-2", /rollback-holder/);
  });
});
