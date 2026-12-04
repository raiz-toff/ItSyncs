/**
 * Regressions from the independent review of the foundation. Each test names the finding it closes,
 * and each one fails on the harness as the review found it.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceInput } from "@obsidockd/device-core";
import {
  INT63_MAX,
  sha256ContentHash,
  toCounter,
  toSafeCount,
  toSeq,
  type VaultPath,
} from "@obsidockd/protocol";
import type { CommitTransaction, ServerInput } from "@obsidockd/server-core";
import { AmbientAccessError } from "#src/ambient-guard.js";
import { DriverRuleError } from "#src/driver.js";
import type { RetainedRevisionFact } from "#src/ghost/ledger.js";
import { checkInv1, checkInv2, checkInv10 } from "#src/invariants/convergence.js";
import { checkInv7 } from "#src/invariants/device.js";
import { checkRunInvariants } from "#src/invariants/index.js";
import { checkInv5, checkInv6 } from "#src/invariants/journal.js";
import { SERVER_NODE } from "#src/network.js";
import { type RunResult, runScripted, ScriptedRun, type ScriptedRunOptions } from "#src/run.js";
import { type EffectBody, OFFERS_REFUSED, runUnsynced, scriptedMachine } from "./driver-kit.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  C3,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";
import {
  answer,
  bindingOf,
  bytes,
  commitOf,
  deviceState,
  EPOCH,
  FILE,
  H,
  META,
  OP,
  positionAt,
  pushOf,
  pushResult,
  REV,
  type SyncedFile,
  seedBaseline,
  silent,
  V,
  writeIntent,
  X,
  Y,
} from "./review-fixtures.js";

const NOTE = "notes/a.md" as VaultPath;
const G = file("G");
const Q = path("notes/b.md");

const invariantsOf = (result: RunResult): readonly string[] =>
  result.violations.map((violation) => violation.invariant);

const clausesOf = (result: RunResult): readonly string[] =>
  result.violations.map((violation) => `${violation.invariant} ${violation.message}`);

function deviceMachine(react: (input: DeviceInput) => readonly EffectBody[]) {
  return scriptedMachine<DeviceInput>(react).machine;
}

function serverMachine(react: (input: ServerInput) => readonly EffectBody[]) {
  return scriptedMachine<ServerInput>(react).machine;
}

const OLD = "old content of y";
const SHARED = "boilerplate text";
const UNIQUE = "a brand new user edit";

function baselineFiles(xText: string): readonly SyncedFile[] {
  return [
    { file: FILE(11), rev: REV(21), op: OP(31), path: X, text: xText },
    { file: FILE(12), rev: REV(22), op: OP(32), path: Y, text: OLD },
  ];
}

describe("C-1: an obligation belongs to a file as well as a hash", () => {
  /** The device silently puts the old server content back over the user's edit (e20). */
  function overwrittenEdit(editText: string): RunResult {
    let stage = 0;
    const device = deviceMachine((input) => {
      if (input.kind === "vault-event" && input.event.path === Y && stage === 0) {
        stage = 1;
        return [{ kind: "stage-content", hash: H(OLD), bytes: bytes(OLD) }];
      }
      if (input.kind === "effect-result" && stage === 1) {
        stage = 2;
        return [{ kind: "vault-apply", intent: writeIntent(Y, H(OLD), H(editText)) }];
      }
      return [];
    });
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: silent(),
      deviceMachine: device,
    });
    seedBaseline(run, baselineFiles(SHARED));
    run.apply({ kind: "settle" });
    run.apply({ kind: "save", device: "A", path: Y, content: bytes(editText), derived: "local" });
    run.apply({ kind: "settle" });
    return run.finish();
  }

  test("e20: an overwritten edit fails even when another file holds the same bytes", () => {
    const result = overwrittenEdit(SHARED);
    assert.equal(result.status, "failed");
    assert.ok(invariantsOf(result).includes("INV-7"), clausesOf(result).join("\n"));
  });

  test("e20 control: an overwritten edit with unique bytes still fails", () => {
    const result = overwrittenEdit(UNIQUE);
    assert.equal(result.status, "failed");
    assert.ok(invariantsOf(result).includes("INV-7"), clausesOf(result).join("\n"));
  });

  /** The server answers `committed` and stores nothing. The device believes it (e21). */
  function acknowledgedAndLost(editText: string): RunResult {
    const edit = {
      kind: "edit",
      operationId: OP(77),
      envelope: null,
      file: FILE(12),
      base: { revision: REV(22), epoch: EPOCH },
      content: { hash: H(editText), size: bytes(editText).length },
    };
    const claim = pushResult(3n, {
      operationId: OP(77),
      outcome: "committed",
      revision: { revision: REV(99), epoch: EPOCH },
      contentHash: H(editText),
      position: positionAt(3n),
      file: FILE(12),
      currentPath: Y,
    });
    let stage = 0;
    const device = deviceMachine((input) => {
      if (input.kind === "vault-event" && input.event.path === Y && stage === 0) {
        stage = 1;
        return [{ kind: "send", request: pushOf(edit) }];
      }
      if (input.kind === "effect-result" && stage === 1) stage = 2;
      if (input.kind === "response" && stage === 2) {
        stage = 3;
        return [{ kind: "stage-content", hash: H(OLD), bytes: bytes(OLD) }];
      }
      if (input.kind === "effect-result" && stage === 3) {
        stage = 4;
        return [{ kind: "vault-apply", intent: writeIntent(Y, H(OLD), H(editText)) }];
      }
      return [];
    });
    const server = serverMachine((input) =>
      input.kind === "request" ? [answer(input.connection, claim)] : [],
    );
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, baselineFiles(SHARED));
    run.apply({ kind: "settle" });
    run.apply({ kind: "save", device: "A", path: Y, content: bytes(editText), derived: "local" });
    run.apply({ kind: "settle" });
    return run.finish();
  }

  test("e21: an acknowledged edit the server never stored fails with shared bytes", () => {
    const result = acknowledgedAndLost(SHARED);
    assert.equal(result.status, "failed");
    assert.ok(invariantsOf(result).includes("INV-2"), clausesOf(result).join("\n"));
    assert.ok(invariantsOf(result).includes("INV-7"), clausesOf(result).join("\n"));
  });

  test("e21 control: the same loss with unique bytes fails", () => {
    const result = acknowledgedAndLost(UNIQUE);
    assert.ok(invariantsOf(result).includes("INV-2"), clausesOf(result).join("\n"));
    assert.ok(invariantsOf(result).includes("INV-7"), clausesOf(result).join("\n"));
  });

  test("INV-2 accepts the file the operation named", () => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.syncDevices();
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("INV-2 accepts the conflict copy the result named", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.sendConflictCopy(A, "O2", C2, R1);
    w.commit({ op: "O2", rev: "R2", kind: "conflict-copy", hash: C2, file: G, path: Q });
    w.acknowledge(A, "O2", "conflict-copy", rev("R2"), C2);
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("INV-2 refuses the same bytes on a file that is no copy of the named one", () => {
    const w = new World();
    w.userEdit(A, "O2", C2, R1, C1);
    w.commit({ op: "O9", rev: "R9", kind: "create", hash: C2, file: G, path: Q });
    w.acknowledge(A, "O2", "committed", rev("R9"), C2);
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /its own file/);
  });

  test("INV-7 follows a recorded move to the file's current path", () => {
    const w = new World();
    w.state.quiescent = false;
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordUserMove({
      device: A,
      fromPath: P,
      toPath: Q,
      leavesSyncedSet: false,
    });
    w.dev(A).files = [{ path: Q, contentHash: C2 }];
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("INV-7 refuses the bytes in a different local file", () => {
    const w = new World();
    w.state.quiescent = false;
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.dev(A).files = [
      { path: P, contentHash: C1 },
      { path: Q, contentHash: C2 },
    ];
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("INV-7 refuses an acknowledgement of an operation on another file", () => {
    const w = new World();
    w.state.quiescent = false;
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O9"),
      kind: "edit",
      file: G,
      path: Q,
      base: R1,
      contentHash: C2,
    });
    w.acknowledge(A, "O9", "committed", rev("R9"), C2);
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("INV-7 refuses a queue item that targets another file", () => {
    const w = new World();
    w.state.quiescent = false;
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    w.dev(A).queue.push({
      operationId: op("Q"),
      kind: "edit",
      file: G,
      path: null,
      contentHash: C2,
      deviceVersionHash: null,
    });
    w.dev(A).staged.push({ contentHash: C2, readable: true, bytesHash: C2 });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("INV-7's latest clause refuses the hash on another file's line", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.commit({ op: "O9", rev: "R9", kind: "create", hash: C2, file: G, path: Q });
    w.dev(A).files = [{ path: P, contentHash: C2 }];
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "latest-at-quiescence", /its own file/);
  });

  test("a binding the machine wrote cannot move an obligation onto another file", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.commit({ op: "O9", rev: "R9", kind: "create", hash: C2, file: G, path: Q });
    w.dev(A).files = [{ path: P, contentHash: C2 }];
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "latest-at-quiescence", /its own file/);
  });
});

describe("C-2: a machine cannot end the run by claiming sequence exhaustion", () => {
  const holdCommit = (reason = "sequence-exhausted") => ({
    kind: "commit",
    lane: "write",
    transaction: {
      vault: V,
      expect: { head: toSeq(0n), files: [] },
      meta: { ...META, syncHold: { reason, since: 0 } },
    },
  });

  function claimingRun(claim: boolean): RunResult {
    let done = false;
    const server = serverMachine((input) => {
      if (input.kind !== "start" || !claim || done) return [];
      done = true;
      return [holdCommit()];
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: silent() });
    run.apply({ kind: "settle" });
    run.apply({
      kind: "save",
      device: "A",
      path: NOTE,
      content: bytes("never reaches the server"),
      derived: "local",
    });
    run.apply({ kind: "settle" });
    return run.finish();
  }

  test("e01 control: an edit that never syncs fails", () => {
    const result = claimingRun(false);
    assert.deepEqual([...new Set(invariantsOf(result))].sort(), ["INV-1", "INV-7"]);
  });

  test("e01: a hold claimed at head 0 is a violation and skips no check", () => {
    const result = claimingRun(true);
    assert.equal(result.status, "failed");
    const found = invariantsOf(result);
    assert.ok(found.includes("no-quiescence"), clausesOf(result).join("\n"));
    assert.ok(found.includes("INV-1"), clausesOf(result).join("\n"));
    assert.ok(found.includes("INV-7"), clausesOf(result).join("\n"));
    assert.match(clausesOf(result).join("\n"), /false-sequence-exhausted/);
  });

  /** The journal is seeded at `head`, then the server enters the hold. */
  function exhaustedRun(head: bigint, afterHold: readonly EffectBody[] = []): ScriptedRun {
    const steps = [holdCommitAt(head), ...afterHold];
    let next = 0;
    const server = serverMachine((input) => {
      if (input.kind !== "timer" && input.kind !== "effect-result") return [];
      const effect = steps[next];
      next += 1;
      return effect === undefined ? [] : [effect];
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: silent() });
    const text = "the last sequence";
    run.serverStore.storeContent({
      vault: V,
      hash: H(text),
      size: bytes(text).length as never,
      source: { kind: "bytes", bytes: bytes(text) },
    });
    run.seedServerCommit(
      commitOf({
        seq: head,
        head: 0n,
        nextSeq: INT63_MAX,
        file: FILE(5),
        rev: REV(6),
        op: OP(7),
        path: NOTE,
        text,
      }),
    );
    run.driver.injectServer({ kind: "timer", purpose: "device-state" });
    return run;
  }

  function holdCommitAt(head: bigint) {
    return {
      kind: "commit",
      lane: "write",
      transaction: {
        vault: V,
        expect: { head: toSeq(head), files: [] },
        meta: { ...META, syncHold: { reason: "sequence-exhausted", since: 0 } },
      },
    };
  }

  test("a hold the ledger proves is terminal and skips heal and settle", () => {
    const run = exhaustedRun(INT63_MAX);
    run.apply({ kind: "settle" });
    const result = run.finish();
    assert.equal(result.status, "passed", clausesOf(result).join("\n"));
    assert.deepEqual(run.violations, []);
  });

  test("N6: a hold at head 2^63 - 2, past which server-core assigns nothing, is terminal", () => {
    // The server starts before the journal reaches 2^63 - 2, so no restart gap proves the hold:
    // only the next sequence, 2^63 - 1, which is the first one server-core refuses.
    const head = INT63_MAX - 1n;
    let fired = false;
    const server = serverMachine((input) => {
      if (input.kind !== "timer" || fired) return [];
      fired = true;
      return [holdCommitAt(head)];
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: silent() });
    run.apply({ kind: "settle" });
    const text = "the last sequence";
    run.serverStore.storeContent({
      vault: V,
      hash: H(text),
      size: bytes(text).length as never,
      source: { kind: "bytes", bytes: bytes(text) },
    });
    run.seedServerCommit(
      commitOf({
        seq: head,
        head: 0n,
        nextSeq: INT63_MAX,
        file: FILE(5),
        rev: REV(6),
        op: OP(7),
        path: NOTE,
        text,
      }),
    );
    run.driver.injectServer({ kind: "timer", purpose: "device-state" });
    run.apply({ kind: "settle" });
    assert.equal(run.ledger.nextSequenceAtLeast(), INT63_MAX);
    const result = run.finish();
    assert.equal(result.status, "passed", clausesOf(result).join("\n"));
  });

  test("a restart gap that would pass the limit also proves the hold", () => {
    // The server's start after the seeded commit adds at least 2^32 to the next sequence.
    const run = exhaustedRun(INT63_MAX - 10n);
    run.apply({ kind: "settle" });
    assert.equal(run.finish().status, "passed");
  });

  test("a hold just short of what the ledger can prove is a violation", () => {
    const run = exhaustedRun(INT63_MAX - (1n << 33n));
    run.apply({ kind: "settle" });
    assert.match(clausesOf(run.finish()).join("\n"), /false-sequence-exhausted/);
  });

  test("a sequence assigned after the hold began is a violation", () => {
    const text = "assigned during the hold";
    const stored = {
      kind: "store-content",
      lane: "write",
      command: {
        vault: V,
        hash: H(text),
        size: bytes(text).length,
        source: { kind: "bytes", bytes: bytes(text) },
      },
    };
    const late = {
      kind: "commit",
      lane: "write",
      transaction: commitOf({
        seq: INT63_MAX - 9n,
        head: INT63_MAX - 10n,
        nextSeq: INT63_MAX,
        file: FILE(8),
        rev: REV(9),
        op: OP(10),
        path: X,
        text,
      }),
    };
    const run = exhaustedRun(INT63_MAX - 10n, [stored, late]);
    run.apply({ kind: "settle" });
    const result = run.finish();
    assert.equal(result.status, "failed");
    assert.match(clausesOf(result).join("\n"), /sequence-after-hold/);
  });
});

describe("M-1: a blocked exemption is tied to the difference it excuses", () => {
  const rejectedMove = (w: World): void => {
    w.ledger.recordServerDecision({
      device: A,
      operationId: op("M1"),
      kind: "move",
      outcome: "path-rejected",
      file: F,
      path: P,
      contentHash: null,
      base: R1,
      epoch: w.state.server.currentEpoch,
      holdId: null,
      revisions: [],
    });
    w.dev(A).items.push({ kind: "blocked", path: P, file: F, contentHash: null });
  };

  // e22 first said a later server revision ends the exemption. Owner decision of 2026-11-22: only a
  // fix of the path ends it, so the revision leaves it standing. Under owner decision B2 the device
  // applies no other device's change to the refused file until then, so since 2026-11-22 (seed 910)
  // a revision committed after the refusal explains the content too; one committed before it does
  // not (refusedFileDiverged).
  test("e22: a later server revision leaves a rejected move's exemption standing, for its path only", () => {
    const w = new World();
    rejectedMove(w);
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    const b = w.dev(B);
    b.files = [{ path: P, contentHash: C2 }];
    b.bindings = [{ file: F, path: P, baseHash: C2 }];
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("e22: a server revision committed before the refusal is still a content difference", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    rejectedMove(w);
    const b = w.dev(B);
    b.files = [{ path: P, contentHash: C2 }];
    b.bindings = [{ file: F, path: P, baseHash: C2 }];
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /explains only/);
  });

  const keptAtTarget = (w: World): void => {
    rejectedMove(w);
    const binding = w.dev(A).bindings[0];
    assert.ok(binding);
    binding.path = Q;
    w.dev(A).files = [{ path: Q, contentHash: C1 }];
    w.dev(A).items = [{ kind: "blocked", path: Q, file: F, contentHash: null }];
  };
  const acknowledgedBy = (w: World, kind: "edit" | "delete" | "move", device = A): void => {
    w.ledger.recordServerDecision({
      device,
      operationId: op("M2"),
      kind,
      outcome: "committed",
      file: F,
      path: P,
      contentHash: kind === "edit" ? C2 : null,
      base: R1,
      epoch: w.state.server.currentEpoch,
      holdId: null,
      revisions: [],
    });
  };

  test("an acknowledged edit of the refused file leaves the file at the refused target excused", () => {
    const w = new World();
    keptAtTarget(w);
    acknowledgedBy(w, "edit");
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("another device's acknowledged move of the file leaves the refusal standing", () => {
    const w = new World();
    keptAtTarget(w);
    acknowledgedBy(w, "move", B);
    assertClean(checkInv1(w.state, w.ledger));
  });

  for (const kind of ["delete", "move"] as const) {
    test(`an acknowledged ${kind} of the refused file by its device ends the refusal`, () => {
      const w = new World();
      keptAtTarget(w);
      acknowledgedBy(w, kind);
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:path", /has ended/);
    });
  }

  test("a rejected move never excuses different content", () => {
    const w = new World();
    rejectedMove(w);
    w.dev(A).files = [{ path: P, contentHash: C2 }];
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /explains only/);
  });

  test("a rejected move still excuses the path difference it caused", () => {
    const w = new World();
    rejectedMove(w);
    const binding = w.dev(A).bindings[0];
    assert.ok(binding);
    binding.path = Q;
    w.dev(A).files = [{ path: Q, contentHash: C1 }];
    w.dev(A).items = [{ kind: "blocked", path: Q, file: F, contentHash: null }];
    assertClean(checkInv1(w.state, w.ledger));
  });
});

describe("M-2: every true revision appears in the ledger", () => {
  test("a stored revision no journal entry committed is reported", () => {
    const w = new World();
    const [known] = w.state.server.revisions;
    assert.ok(known);
    w.state.server.revisions.push({ ...known, revisionId: rev("GHOST"), ordinal: 2 });
    assertFinding(checkInv5(w.state, w.ledger), "INV-5", "revision-unjournaled", /GHOST/);
  });

  test("an honest world reports nothing", () => {
    const w = new World();
    assertClean(checkInv5(w.state, w.ledger));
  });
});

describe("M-3: INV-8 watches the rejected job until it ends", () => {
  const device = "A";
  const record = (counter: bigint, deviceId = device) => ({
    vaultId: V,
    deviceId,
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
  const nonceCommit = {
    kind: "commit",
    lane: "write",
    transaction: { vault: V, expect: { head: toSeq(0n), files: [] }, device: record(99n) },
  };

  function rejectedRun(order: "commit-first" | "send-first" | "pure", authenticates = true) {
    let stage = 0;
    let connection: unknown = null;
    const send = () => answer(connection, rejection);
    const script = (): EffectBody[] => {
      stage += 1;
      if (order === "pure") return stage === 1 ? [send()] : [];
      if (order === "commit-first") return [[nonceCommit], [send()]][stage - 1] ?? [];
      return [[send()], [nonceCommit]][stage - 1] ?? [];
    };
    const server = serverMachine((input) => {
      if (input.kind === "request" && connection === null) {
        connection = input.connection;
        if (authenticates) {
          return [{ kind: "authenticate", lane: "write", token: input.token, vault: V }];
        }
        return script();
      }
      return input.kind === "effect-result" ? script() : [];
    });
    let sent = false;
    const pulling = deviceMachine((input) => {
      if (input.kind !== "start" || sent) return [];
      sent = true;
      return [{ kind: "send", request: pull }];
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: pulling });
    run.apply({ kind: "settle" });
    return run.finish();
  }

  const reportsNonce = (result: RunResult): boolean =>
    result.violations.some((v) => v.invariant === "INV-8" && /nonce/.test(v.message));

  test("e04: a nonce committed before the rejection is reported", () => {
    assert.ok(reportsNonce(rejectedRun("commit-first")));
  });

  test("e04: a nonce committed after the rejection is reported", () => {
    assert.ok(reportsNonce(rejectedRun("send-first")));
  });

  test("a job that never authenticated is still judged", () => {
    assert.ok(reportsNonce(rejectedRun("send-first", false)));
  });

  const pushResultWith = (counter: bigint) => ({
    kind: "push-result",
    version: 1,
    epoch: EPOCH,
    signedEpoch: null,
    requestCounter: toCounter(counter),
    seen: positionAt(0n),
    results: [],
  });

  /** Two requests are in the lane before the first is rejected, so the second is waiting. */
  function queuedRun(trailingWrite: boolean) {
    const jobs: Extract<ServerInput, { kind: "request" }>[] = [];
    const authenticate = (index: number): EffectBody => ({
      kind: "authenticate",
      lane: "write",
      token: jobs[index]?.token,
      vault: V,
    });
    const secondCommit = {
      kind: "commit",
      lane: "write",
      transaction: { vault: V, expect: { head: toSeq(0n), files: [] }, device: record(7n, "B") },
    };
    let stage = "collecting";
    const server = serverMachine((input) => {
      if (input.kind === "request") {
        jobs.push(input);
        if (jobs.length < 2) return [];
        stage = "first-authenticated";
        return [authenticate(0)];
      }
      if (input.kind !== "effect-result") return [];
      switch (stage) {
        case "first-authenticated":
          stage = "rejected";
          return [answer(jobs[0]?.connection, rejection)];
        case "rejected":
          stage = trailingWrite ? "trailing" : "second-authenticated";
          return trailingWrite ? [nonceCommit] : [authenticate(1)];
        case "trailing":
          stage = "second-authenticated";
          return [authenticate(1)];
        case "second-authenticated":
          stage = "second-committed";
          return [secondCommit];
        case "second-committed":
          stage = "done";
          return [answer(jobs[1]?.connection, pushResultWith(2n))];
        default:
          return [];
      }
    });
    const pulling = deviceMachine((input) =>
      input.kind === "start" ? [{ kind: "send", request: pull }] : [],
    );
    const run = new ScriptedRun({
      devices: ["A", "B"],
      serverMachine: server,
      deviceMachine: pulling,
    });
    run.apply({ kind: "settle" });
    return run.finish();
  }

  test("a write made after the rejection is caught with another request waiting", () => {
    assert.ok(reportsNonce(queuedRun(true)));
  });

  test("the next request's own commit is not blamed on the rejected job", () => {
    const result = queuedRun(false);
    assert.ok(!result.violations.some((v) => v.invariant === "INV-8"), clausesOf(result).join());
  });

  /** A timer is waiting behind the rejected request. Its job starts by reading facts. */
  function queuedTimerRun(trailingWrite: boolean) {
    let stage = "idle";
    let connection: unknown = null;
    let run: ScriptedRun | null = null;
    const server = serverMachine((input) => {
      if (input.kind === "request" && stage === "idle") {
        connection = input.connection;
        stage = "authenticated";
        return [{ kind: "authenticate", lane: "write", token: input.token, vault: V }];
      }
      if (input.kind === "timer" && stage === "waiting") {
        stage = "rejected";
        return [answer(connection, rejection)];
      }
      if (input.kind !== "effect-result") return [];
      if (stage === "authenticated") {
        stage = "waiting";
        run?.driver.injectServer({ kind: "timer", purpose: "device-state" });
        return [];
      }
      if (stage === "rejected") {
        stage = trailingWrite ? "trailing" : "timer-reading";
        return trailingWrite ? [nonceCommit] : [{ kind: "read-pending", lane: "write", vault: V }];
      }
      if (stage === "trailing") {
        stage = "timer-reading";
        return [{ kind: "read-pending", lane: "write", vault: V }];
      }
      if (stage === "timer-reading") {
        stage = "done";
        return trailingWrite ? [] : [nonceCommit];
      }
      return [];
    });
    const pulling = deviceMachine((input) =>
      input.kind === "start" ? [{ kind: "send", request: pull }] : [],
    );
    run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: pulling });
    run.apply({ kind: "settle" });
    return run.finish();
  }

  test("a write the rejected job makes ahead of a waiting timer is caught", () => {
    assert.ok(reportsNonce(queuedTimerRun(true)));
  });

  test("a waiting timer's own commit is not blamed on the rejected job", () => {
    const result = queuedTimerRun(false);
    assert.ok(!result.violations.some((v) => v.invariant === "INV-8"), clausesOf(result).join());
  });

  test("a rejection that changes nothing reports nothing", () => {
    const result = rejectedRun("pure");
    assert.ok(!result.violations.some((v) => v.invariant === "INV-8"), clausesOf(result).join());
  });
});

describe("M-4: INV-6 sees a device apply an older entry to the same file", () => {
  const entry: SyncedFile = { file: FILE(2), rev: REV(3), op: OP(1), path: NOTE, text: "c1" };

  test("e03: sequence 5 applied after 7 on one file is reported", () => {
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: silent(),
      deviceMachine: silent(),
    });
    run.seedDeviceCommit("A", { state: deviceState(7n), putBindings: [bindingOf(entry, 7n)] });
    run.seedDeviceCommit("A", { putBindings: [bindingOf(entry, 5n)] });
    assertFinding(checkInv6(run.truth(), run.ledger), "INV-6", "apply-order", /5 after 7/);
  });

  test("the members of one folder move may share a sequence across commits", () => {
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: silent(),
      deviceMachine: silent(),
    });
    const other: SyncedFile = { ...entry, file: FILE(4), path: X };
    run.seedDeviceCommit("A", { state: deviceState(7n), putBindings: [bindingOf(entry, 7n)] });
    run.seedDeviceCommit("A", { putBindings: [bindingOf(other, 7n)] });
    assertClean(checkInv6(run.truth(), run.ledger));
  });

  test("a new binding that has applied nothing yet is not an entry applied at 0", () => {
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: silent(),
      deviceMachine: silent(),
    });
    const created: SyncedFile = { ...entry, file: FILE(4), path: X };
    run.seedDeviceCommit("A", { state: deviceState(7n), putBindings: [bindingOf(entry, 7n)] });
    run.seedDeviceCommit("A", { putBindings: [bindingOf(created, 0n)] });
    assertClean(checkInv6(run.truth(), run.ledger));
  });

  test("an existing binding moved back to 0 is still reported", () => {
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: silent(),
      deviceMachine: silent(),
    });
    run.seedDeviceCommit("A", { state: deviceState(7n), putBindings: [bindingOf(entry, 7n)] });
    run.seedDeviceCommit("A", { putBindings: [bindingOf(entry, 0n)] });
    assertFinding(checkInv6(run.truth(), run.ledger), "INV-6", "apply-order", /0 after 7/);
  });
});

describe("M-5: a file that leaves the vault without landing is a removal", () => {
  const content = bytes("synced content");
  const hash = sha256ContentHash(content);
  const groupStep = {
    file: "f",
    fromPath: NOTE,
    toPath: X,
    temporaryPath: "tmp/1",
    state: "pending",
    expectedSource: hash,
    expectedTarget: "absent",
  };
  const groupIntent = (steps: readonly unknown[]) => ({
    intentId: toSafeCount(1),
    action: "group-move",
    path: NOTE,
    toPath: null,
    contentHash: null,
    expectedSource: hash,
    expectedTarget: "absent",
    started: true,
    nextStep: toSafeCount(0),
    awaitingCopy: false,
    waiting: false,
    steps,
  });

  test("e05: a group move parked at a temporary path is reported", () => {
    let once = false;
    const device = deviceMachine((input) => {
      if (input.kind !== "start" || once) return [];
      once = true;
      return [{ kind: "vault-apply", intent: groupIntent([groupStep]) }];
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: silent(), deviceMachine: device });
    run.deviceDoubles("A").vault.seedFile(NOTE, content);
    run.apply({ kind: "settle" });
    const [state] = run.truth().devices;
    assert.equal(state?.removals.length, 1);
    assert.ok(run.violations.some((violation) => violation.invariant === "INV-3"));
  });

  test("a group move that lands at its target is no removal", () => {
    let stage = 0;
    const device = deviceMachine((input) => {
      if (input.kind !== "start" && input.kind !== "effect-result") return [];
      stage += 1;
      if (stage === 1) return [{ kind: "vault-apply", intent: groupIntent([groupStep]) }];
      if (stage === 2) {
        const landing = { ...groupStep, state: "at-temporary" };
        return [{ kind: "vault-apply", intent: groupIntent([landing]) }];
      }
      return [];
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: silent(), deviceMachine: device });
    run.deviceDoubles("A").vault.seedFile(NOTE, content);
    run.apply({ kind: "settle" });
    const [state] = run.truth().devices;
    assert.deepEqual(state?.removals, []);
    assert.deepEqual(
      state?.files.map((f) => f.path),
      [X],
    );
  });

  /**
   * The member left for its temporary path, then `second` is applied as step 1, as the device
   * records it after the arrival failed (machine-interface 5.5); `before` runs just before.
   */
  function backFromTemporary(second: object, before: (run: ScriptedRun) => void = () => {}) {
    let stage = 0;
    let run: ScriptedRun | null = null;
    const device = deviceMachine((input) => {
      if (input.kind !== "start" && input.kind !== "effect-result") return [];
      stage += 1;
      if (stage === 1) return [{ kind: "vault-apply", intent: groupIntent([groupStep]) }];
      if (stage === 2) {
        before(run as ScriptedRun);
        const intent = { ...groupIntent([{ ...groupStep, state: "done" }, second]) };
        return [{ kind: "vault-apply", intent: { ...intent, nextStep: toSafeCount(1) } }];
      }
      return [];
    });
    run = new ScriptedRun({ devices: ["A"], serverMachine: silent(), deviceMachine: device });
    run.deviceDoubles("A").vault.seedFile(NOTE, content);
    run.apply({ kind: "settle" });
    return run;
  }

  test("SP-332: a member moved back from its temporary path to its source with the same bytes is no removal", () => {
    const run = backFromTemporary({ ...groupStep, state: "at-temporary", toPath: NOTE });
    const [state] = run.truth().devices;
    assert.deepEqual(state?.removals, []);
    assert.deepEqual(
      state?.files.map((f) => [f.path, f.contentHash]),
      [[NOTE, hash]],
    );
    assert.ok(run.violations.every((violation) => violation.invariant !== "INV-3"));
  });

  test("a member whose temporary copy is discarded and never comes back is still a removal", () => {
    const run = backFromTemporary({ ...groupStep, state: "discard", toPath: NOTE });
    const [state] = run.truth().devices;
    assert.equal(state?.removals.length, 1);
    assert.ok(run.violations.some((violation) => violation.invariant === "INV-3"));
  });

  test("other bytes at the source when the temporary copy goes are still a removal", () => {
    const other = bytes("other content");
    const run = backFromTemporary({ ...groupStep, state: "discard", toPath: NOTE }, (r) =>
      r.deviceDoubles("A").vault.seedFile(NOTE, other),
    );
    const [state] = run.truth().devices;
    assert.equal(state?.removals.length, 1);
    assert.ok(run.violations.some((violation) => violation.invariant === "INV-3"));
  });
});

describe("M-6: merges, diverged versions and partial transfers reach the ledger", () => {
  const BASE = "base text";
  const DEVICE = "device text";
  const MERGED = "merged text";
  const file12 = FILE(12);
  const R = REV(22);
  const seedOne = (run: ScriptedRun): void =>
    seedBaseline(run, [{ file: file12, rev: R, op: OP(31), path: NOTE, text: BASE }]);

  const mergeInput = {
    path: NOTE,
    base: bytes(BASE),
    device: bytes(DEVICE),
    server: bytes(BASE),
  };
  const scriptedMerges = {
    merges: [{ input: mergeInput, result: { kind: "merged" as const, content: bytes(MERGED) } }],
  };

  const mergeOperation = {
    kind: "merge",
    operationId: OP(40),
    envelope: null,
    file: file12,
    base: { revision: R, epoch: EPOCH },
    deviceVersion: { hash: H(DEVICE), size: bytes(DEVICE).length },
    merged: { hash: H(MERGED), size: bytes(MERGED).length },
  };

  function mergingServer(): ReturnType<typeof serverMachine> {
    const store = (text: string) => ({
      kind: "store-content",
      lane: "write",
      command: {
        vault: V,
        hash: H(text),
        size: bytes(text).length,
        source: { kind: "bytes", bytes: bytes(text) },
      },
    });
    const commit = {
      kind: "commit",
      lane: "write",
      transaction: commitOf({
        seq: 2n,
        head: 1n,
        kind: "merge",
        file: file12,
        rev: REV(51),
        op: OP(40),
        path: NOTE,
        text: MERGED,
        role: "merged",
        ordinal: 3,
        expectLatest: R,
        parents: [R, REV(50)],
        before: [
          {
            rev: REV(50),
            file: file12,
            op: OP(40),
            hash: H(DEVICE),
            seq: 2n,
            ordinal: 2,
            path: NOTE,
            role: "device-version",
            parents: [R],
          },
        ],
        operation: {
          vaultId: V,
          operationId: OP(40),
          kind: "merge",
          target: { kind: "file", file: file12 },
          base: R,
          contentHash: H(MERGED),
          outcome: "merged",
          result: { revision: REV(51), file: file12, currentPath: NOTE },
          decidedAtHead: toSeq(2n),
        },
      }),
    };
    let connection: unknown = null;
    let stage = 0;
    return serverMachine((input) => {
      if (input.kind === "request") {
        connection = input.connection;
        stage = 1;
        return [store(DEVICE)];
      }
      if (input.kind !== "effect-result" || stage === 0) return [];
      stage += 1;
      if (stage === 2) return [store(MERGED)];
      if (stage === 3) return [commit];
      if (stage === 4) {
        const result = pushResult(2n, {
          operationId: OP(40),
          outcome: "merged",
          revision: { revision: REV(51), epoch: EPOCH },
          deviceVersionRevision: { revision: REV(50), epoch: EPOCH },
          contentHash: H(MERGED),
          position: positionAt(2n),
          file: file12,
          currentPath: NOTE,
        });
        return [answer(connection, result)];
      }
      return [];
    });
  }

  function mergingDevice(computes: boolean) {
    let stage = 0;
    return deviceMachine((input) => {
      if (input.kind === "vault-event" && stage === 0) {
        stage = 1;
        return [{ kind: "vault-read", path: NOTE }];
      }
      if (input.kind === "effect-result" && stage === 1) {
        stage = 2;
        return computes
          ? [{ kind: "merge", input: mergeInput }]
          : [{ kind: "send", request: pushOf(mergeOperation) }];
      }
      if (input.kind === "effect-result" && stage === 2 && computes) {
        stage = 3;
        return [{ kind: "send", request: pushOf(mergeOperation) }];
      }
      return [];
    });
  }

  function mergeRun(options: ScriptedRunOptions, computes = true): ScriptedRun {
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: mergingServer(),
      deviceMachine: mergingDevice(computes),
      ...options,
    });
    seedOne(run);
    run.apply({ kind: "save", device: "A", path: NOTE, content: bytes(DEVICE), derived: "local" });
    run.apply({ kind: "settle" });
    return run;
  }

  const mergeFindings = (run: ScriptedRun) =>
    checkRunInvariants(run.truth(), run.ledger).filter(
      (f) => f.invariant === "INV-4" || f.invariant === "INV-11",
    );

  test("e24 E28: an honest merge passes INV-4 and INV-11", () => {
    const run = mergeRun({ merge: scriptedMerges });
    assert.equal(run.ledger.log.mergeVerdicts[0]?.verdict, "valid");
    assert.equal(run.ledger.log.mergeInputs[0]?.serverHash, H(BASE));
    assert.deepEqual(mergeFindings(run), []);
    assert.deepEqual(run.violations, []);
  });

  test("a merge the oracle rejects fails INV-4 even though the server accepted it", () => {
    const run = mergeRun({
      merge: scriptedMerges,
      mergeOracle: {
        validations: [
          {
            path: NOTE,
            content: bytes(MERGED),
            result: { kind: "rejected", reason: "not a valid merge" },
          },
        ],
      },
    });
    assertFinding(mergeFindings(run), "INV-4", "merge-invalid", /validator/);
  });

  test("merged text for an opaque file type fails INV-4", () => {
    const run = mergeRun({ merge: scriptedMerges, mergeOracle: { opaquePaths: [NOTE] } });
    assertFinding(mergeFindings(run), "INV-4", "merge-opaque", /opaque/);
  });

  test("a merge no merge double computed fails INV-4 and INV-11", () => {
    const findings = mergeFindings(mergeRun({ merge: scriptedMerges }, false));
    assertFinding(findings, "INV-4", "merge-invalid", /validator/);
    assertFinding(findings, "INV-11", "unknown-derivation", /no merge input/);
  });

  test("a stale outcome records the device's version as diverged", () => {
    const text = "stale edit";
    const edit = {
      kind: "edit",
      operationId: OP(60),
      envelope: null,
      file: file12,
      base: { revision: R, epoch: EPOCH },
      content: { hash: H(text), size: bytes(text).length },
    };
    const stale = pushResult(1n, {
      operationId: OP(60),
      outcome: "stale",
      revision: { revision: R, epoch: EPOCH },
      file: file12,
    });
    const device = deviceMachine((input) =>
      input.kind === "start" ? [{ kind: "send", request: pushOf(edit) }] : [],
    );
    const server = serverMachine((input) =>
      input.kind === "request" ? [answer(input.connection, stale)] : [],
    );
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedOne(run);
    run.apply({ kind: "settle" });
    assert.deepEqual(
      run.ledger.log.diverged.map((d) => [d.device, d.contentHash, d.cause]),
      [["A", H(text), "stale"]],
    );
    assertFinding(
      checkInv10(run.truth(true), run.ledger),
      "INV-10",
      "diverged-version",
      /neither reachable/,
    );
  });

  test("a revision holding only part of an upload fails INV-4", () => {
    const whole = "abcdefgh";
    const part = bytes("abcd");
    const partHash = sha256ContentHash(part);
    const server = serverMachine((input) => {
      if (input.kind === "start") {
        return [
          {
            kind: "open-upload",
            lane: "transfer:1",
            command: {
              vault: V,
              device: "A",
              epoch: EPOCH,
              hash: H(whole),
              size: 8,
              chunkSize: 4,
            },
          },
        ];
      }
      if (input.kind === "effect-result" && input.result.effect === "open-upload") {
        return [
          {
            kind: "put-chunk",
            lane: "transfer:1",
            command: {
              vault: V,
              device: "A",
              epoch: EPOCH,
              hash: H(whole),
              index: 0,
              chunkHash: partHash,
              bytes: part,
            },
          },
        ];
      }
      return [];
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: silent() });
    run.apply({ kind: "settle" });
    assert.deepEqual(
      run.ledger.log.partialTransfers.map((p) => p.contentHash),
      [partHash],
    );
    run.serverStore.storeContent({
      vault: V,
      hash: partHash,
      size: part.length as never,
      source: { kind: "bytes", bytes: part },
    });
    run.seedServerCommit(
      commitOf({
        seq: 1n,
        head: 0n,
        file: FILE(70),
        rev: REV(71),
        op: OP(72),
        path: NOTE,
        text: "abcd",
      }),
    );
    assert.ok(run.violations.some((v) => /partial-transfer/.test(v.message)));
  });
});

describe("M-7: heal repeats until no owner decision sync needs remains", () => {
  function healRun(clears: boolean) {
    const seen: string[] = [];
    let started = false;
    const server = serverMachine((input) => {
      if (input.kind === "start" && !started) {
        started = true;
        const meta = { ...META, syncHold: { reason: "wrong-volume", since: 0 } };
        return [{ kind: "commit", lane: "write", transaction: metaCommit(meta) }];
      }
      if (input.kind !== "owner-action") return [];
      seen.push(input.action.action);
      if (input.action.action === "adopt-volume") {
        const meta = { ...META, devicesSuspendedSince: 1 };
        return [{ kind: "commit", lane: "write", transaction: metaCommit(meta) }];
      }
      if (input.action.action === "confirm-device-list" && clears) {
        return [{ kind: "commit", lane: "write", transaction: metaCommit(META) }];
      }
      return [];
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: silent() });
    run.apply({ kind: "settle" });
    return { seen, result: run.finish() };
  }
  const metaCommit = (meta: unknown) => ({
    vault: V,
    expect: { head: toSeq(0n), files: [] },
    meta,
  });

  test("e09: adopting a volume leads on to confirming the device list", () => {
    const { seen, result } = healRun(true);
    assert.deepEqual(seen, ["adopt-volume", "confirm-device-list"]);
    assert.equal(result.status, "passed", clausesOf(result).join("\n"));
  });

  test("a decision the server never honours ends in no-quiescence, within the bound", () => {
    const { seen, result } = healRun(false);
    assert.ok(seen.length <= 9, `${seen.length} owner actions`);
    assert.ok(invariantsOf(result).includes("no-quiescence"));
  });
});

describe("M-8: an idle scheduler is not quiescence", () => {
  const stalled = (extra: Record<string, unknown>) => {
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: silent(),
      deviceMachine: silent(),
    });
    run.seedDeviceCommit("A", extra as never);
    run.apply({ kind: "settle" });
    return run.finish();
  };

  test("e24 E24: a stalled device with a request and a queue fails", () => {
    const result = stalled({
      state: {
        storeStamp: new Uint8Array(16).fill(7),
        epoch: { epoch: EPOCH, tag: "x" },
        coldStart: null,
        cursor: null,
        seen: null,
        outstanding: { kind: "push", counter: 1n },
        firstPullPending: false,
      },
      putQueue: [
        {
          operationId: OP(1),
          position: toSafeCount(1),
          kind: "move",
          status: "sent",
          target: { kind: "file", file: FILE(2) },
          base: null,
          contentHash: null,
          deviceVersionHash: null,
          derivedFromHash: null,
          derivedFromPath: null,
          staleRounds: toSafeCount(0),
        },
      ],
    });
    assert.deepEqual(invariantsOf(result), ["no-quiescence"]);
    assert.match(result.violations[0]?.message ?? "", /request outstanding/);
  });

  test("a device with no stored state behind a non-zero head has not caught up", () => {
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: silent(),
      deviceMachine: silent(),
    });
    const text = "server content";
    run.serverStore.storeContent({
      vault: V,
      hash: H(text),
      size: bytes(text).length as never,
      source: { kind: "bytes", bytes: bytes(text) },
    });
    run.seedServerCommit(
      commitOf({
        seq: 1n,
        head: 0n,
        file: FILE(2),
        rev: REV(3),
        op: OP(4),
        path: NOTE,
        text,
      }),
    );
    run.serverStore.userWrite(V, NOTE, bytes(text));
    run.apply({ kind: "settle" });
    assert.ok(invariantsOf(run.finish()).includes("no-quiescence"));
  });

  test("an idle run with nothing pending still passes", () => {
    assert.equal(runScripted({ steps: [] }).status, "passed");
  });
});

describe("M-9: a seeded run replays from its decision log", () => {
  test("e24 E27: the replay fails the same way, with the same state", () => {
    // The seeded file is offered and the device is told the path is refused, so it keeps the file
    // unbound and the run fails at quiescence.
    const run = new ScriptedRun({ devices: ["A"], deviceMachine: OFFERS_REFUSED });
    run.deviceDoubles("A").vault.seedFile(NOTE, bytes("seeded local file"));
    run.apply({ kind: "settle" });
    const original = run.finish();
    assert.equal(original.status, "failed");
    assert.ok(original.decisionLog);
    const replay = runUnsynced(original.decisionLog);
    assert.deepEqual(invariantsOf(replay), invariantsOf(original));
    assert.equal(replay.finalStateDigest, original.finalStateDigest);
    assert.equal(replay.traceDigest, original.traceDigest);
  });

  test("a seeded server commit is part of the schedule", () => {
    const run = new ScriptedRun({ devices: ["A"] });
    seedBaseline(run, [{ file: FILE(2), rev: REV(3), op: OP(4), path: NOTE, text: "seeded" }]);
    const schedule = run.schedule();
    assert.deepEqual(schedule.steps.map((step) => step.kind).slice(0, 4), [
      "seed",
      "seed-server-commit",
      "seed",
      "seed",
    ]);
    const original = run.finish();
    const replay = runScripted({ ...schedule });
    assert.equal(replay.finalStateDigest, original.finalStateDigest);
  });
});

describe("M-10: only chunk transfers run beside the write lane", () => {
  const onTransferLane = (effect: EffectBody) =>
    serverMachine((input) => (input.kind === "start" ? [effect] : []));

  test("e10b: a commit on a transfer lane is refused", () => {
    const commit = {
      kind: "commit",
      lane: "transfer:1",
      transaction: { vault: V, expect: { head: toSeq(0n), files: [] }, meta: META },
    };
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: onTransferLane(commit),
      deviceMachine: silent(),
    });
    assert.throws(
      () => run.apply({ kind: "settle" }),
      (error: unknown) =>
        error instanceof DriverRuleError && error.violation === "fr124-outside-write-lane",
    );
  });

  test("a chunk on a transfer lane is still allowed", () => {
    const chunk = {
      kind: "open-upload",
      lane: "transfer:1",
      command: { vault: V, device: "A", epoch: EPOCH, hash: H("x"), size: 1, chunkSize: 1 },
    };
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: onTransferLane(chunk),
      deviceMachine: silent(),
    });
    run.apply({ kind: "settle" });
    assert.deepEqual(run.violations, []);
  });
});

describe("M-14 (Reading 1): a superseded version the server durably holds", () => {
  const lostAck = (): World => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.recordEdit(A, C2);
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    return w;
  };
  const destroy = (w: World, storeHashes = [C2, C3]): void => {
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [{ path: P, contentHash: C3 }],
      storeHashes,
      serverDurableHashes: [C2],
    } as never);
    const a = w.dev(A);
    a.files = [{ path: P, contentHash: C3 }];
    a.bindings = [{ file: F, path: P, baseHash: C3 }];
    a.queue = [];
    a.staged = [];
  };

  test("e22: it is discharged at a recorded device-state-loss", () => {
    const w = lostAck();
    destroy(w);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("it must still be reachable at quiescence", () => {
    const w = lostAck();
    destroy(w);
    w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== C2);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("a server copy on an unrelated file discharges nothing", () => {
    const w = new World();
    w.state.quiescent = false;
    for (const [hash, from] of [
      [C2, C1],
      [C3, C2],
    ] as const) {
      w.ledger.recordUserSave({
        device: A,
        path: P,
        contentHash: hash,
        derivedFromHash: from,
        priorLocalHash: from,
      });
      if (hash === C2) {
        w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
        w.recordEdit(A, C2);
      }
    }
    w.commit({ op: "O9", rev: "R9", kind: "create", hash: C2, file: G, path: Q });
    destroy(w, [C3]);
    // Reading 1 alone: a store that did not hold C2 leaves exemption 1 out. Since seed 896 a copy
    // on an unrelated file is no server copy for exemption 1, which would apply with C2 stored.
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("a device that drops the edit with no device-state-loss still fails (SP-266)", () => {
    const w = lostAck();
    const a = w.dev(A);
    a.files = [{ path: P, contentHash: C3 }];
    a.bindings = [{ file: F, path: P, baseHash: C3 }];
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });
});

describe("M-15 (Reading 2): retention lawfully removing acknowledged content", () => {
  const lawful: RetainedRevisionFact = {
    revisionId: rev("R2"),
    file: F,
    path: P,
    belowFloor: true,
    current: false,
    conflictCopy: false,
    heldDelete: false,
    pinned: false,
    undoPoint: false,
  };

  /** C2 was acknowledged and superseded, and its bytes are gone from the blob store. */
  const retained = (acknowledged = true): World => {
    const w = new World();
    if (acknowledged) {
      w.edit(A, "O2", "R2", C2, R1, C1);
    } else {
      w.userEdit(A, "O2", C2, R1, C1);
      w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    }
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    w.syncDevices();
    w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== C2);
    return w;
  };
  const removed = (w: World, fact: RetainedRevisionFact = lawful): void => {
    w.ledger.recordRetentionFloor(toSeq(1000n));
    w.ledger.recordRetentionRemoval({ contentHash: C2, revisions: [fact] });
  };

  test("e22: INV-2 and INV-7 accept a removal the retention double recorded", () => {
    const w = retained();
    removed(w);
    assertClean(checkInv2(w.state, w.ledger));
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("with no recorded removal the same state is a loss", () => {
    const w = retained();
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /stores no bytes/);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "latest-at-quiescence", /no bytes/);
  });

  for (const [name, fact] of [
    ["at or above the floor", { ...lawful, belowFloor: false }],
    ["a current revision", { ...lawful, current: true }],
    ["a conflict copy", { ...lawful, conflictCopy: true }],
    ["a held delete", { ...lawful, heldDelete: true }],
    ["pinned content", { ...lawful, pinned: true }],
    ["undo-point content", { ...lawful, undoPoint: true }],
  ] as const) {
    test(`a removal of ${name} is no exemption`, () => {
      const w = retained();
      removed(w, fact);
      assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /stores no bytes/);
    });
  }

  test("the revision's hash and path must remain", () => {
    const w = retained();
    removed(w);
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /no retained/);
  });

  test("content never acknowledged gets no exemption", () => {
    const w = retained(false);
    removed(w);
    w.diverged(A, C2, "stale");
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "diverged-version", /neither reachable/);
  });

  test("INV-10 accepts the history-entry form of an acknowledged version", () => {
    const w = retained();
    removed(w);
    w.diverged(A, C2, "stale");
    assertClean(checkInv10(w.state, w.ledger));
  });
});

describe("M-16 (Reading 3): saves faster than recording", () => {
  const save = (content: string) =>
    ({
      kind: "save",
      device: "A",
      path: NOTE,
      content: bytes(content),
      derived: "local",
    }) as const;

  test("e06: a version replaced before any read returned it is out of scope", () => {
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: silent(),
      deviceMachine: silent(),
    });
    run.apply(save("C2"));
    run.apply(save("C3"));
    assert.deepEqual(run.violations, []);
  });

  const midRun = (): World => {
    const w = new World();
    w.state.quiescent = false;
    return w;
  };
  const saved = (w: World, hash: typeof C2, from: typeof C2): void => {
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: hash,
      derivedFromHash: from,
      priorLocalHash: from,
    });
  };

  test("once a read returned the bytes, they must be queued", () => {
    const w = midRun();
    saved(w, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    saved(w, C3, C2);
    w.recordEdit(A, C2);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("the duty allows the time it takes to stage and queue them", () => {
    const w = midRun();
    saved(w, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    saved(w, C3, C2);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("a read of the bytes at quiescence with nothing queued fails", () => {
    const w = midRun();
    saved(w, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    saved(w, C3, C2);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    w.state.quiescent = true;
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("a read of another file's identical bytes starts no duty here", () => {
    const w = midRun();
    saved(w, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    saved(w, C3, C2);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("the latest version is never out of scope", () => {
    const w = midRun();
    saved(w, C2, C1);
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });
});

describe("INV-7 ruling: a crash after a read, before the bytes were staged", () => {
  const saved = (w: World, device: string, hash: typeof C2, from: typeof C2): void => {
    w.ledger.recordUserSave({
      device,
      path: P,
      contentHash: hash,
      derivedFromHash: from,
      priorLocalHash: from,
    });
  };

  /** A read returned C2, then the user saved C3 on the same device. */
  const readThenSuperseded = (): World => {
    const w = new World();
    w.state.quiescent = false;
    saved(w, A, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    saved(w, A, C3, C2);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    return w;
  };
  const crash = (w: World, device = A): void => {
    w.ledger.recordDeviceCrash({ device });
  };
  const lost = (w: World): void =>
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);

  test("the version is exempt", () => {
    const w = readThenSuperseded();
    crash(w);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("INV-10 agrees through the shared predicate", () => {
    const w = readThenSuperseded();
    crash(w);
    w.diverged(A, C2, "stale");
    w.state.quiescent = true;
    assertClean(checkInv10(w.state, w.ledger));
  });

  test("near miss: with no crash the duty stands", () => {
    const w = readThenSuperseded();
    w.state.quiescent = true;
    lost(w);
  });

  // FR-042 (2026-11-22, seeds 635 and 104): a version replaced before the crash whose recording
  // never committed owes nothing, staged or not. It was "still owed" before that day.
  test("bytes durably staged before the crash, replaced before it, owe nothing", () => {
    const w = readThenSuperseded();
    w.ledger.recordContentStaged({ device: A, contentHash: C2 });
    crash(w);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("near miss: a recording that committed before the crash is still owed", () => {
    const w = readThenSuperseded();
    w.recordEdit(A, C2);
    crash(w);
    lost(w);
  });

  test("near miss: the latest version is never exempt", () => {
    const w = new World();
    w.state.quiescent = false;
    saved(w, A, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    crash(w);
    // The device restarts: a loss while it is down is judged then (seed 104, 2026-11-22).
    w.ledger.recordDeviceRestart(A);
    lost(w);
  });

  test("near miss: a later save on a different device supersedes nothing here", () => {
    const w = new World();
    w.state.quiescent = false;
    saved(w, A, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    saved(w, B, C3, C2);
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    crash(w);
    // The device restarts: a loss while it is down is judged then (seed 104, 2026-11-22).
    w.ledger.recordDeviceRestart(A);
    lost(w);
  });

  test("near miss: a crash on a different device exempts nothing", () => {
    const w = readThenSuperseded();
    crash(w, B);
    w.state.quiescent = true;
    lost(w);
  });

  /** A read returned C2 and a crash wiped it out, with C2 still in the local file. */
  const readThenCrashed = (): World => {
    const w = new World();
    w.state.quiescent = false;
    saved(w, A, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    crash(w);
    return w;
  };
  const supersede = (w: World): void => {
    saved(w, A, C3, C2);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
  };

  test("the version is exempt when the crash came before the later save", () => {
    const w = readThenCrashed();
    supersede(w);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("near miss: a read after the restart returned it, and the device then lost it", () => {
    const w = readThenCrashed();
    w.ledger.recordDeviceRestart(A);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    supersede(w);
    w.state.quiescent = true;
    lost(w);
  });

  test("a second crash wipes out the read that restarted the duty", () => {
    const w = readThenCrashed();
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    supersede(w);
    crash(w);
    assertClean(checkInv7(w.state, w.ledger));
  });

  // Decision R (2026-11-23) changed this test: it asserted a loss. Staged bytes no queue item
  // names do not survive a crash, and the user saved over the file before the device read it
  // again, so the version owes nothing. The near miss above, a read after the restart, still fails.
  test("decision R: bytes staged before the crash owe nothing when the user saves after the restart, before any read", () => {
    const w = new World();
    w.state.quiescent = false;
    saved(w, A, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordContentStaged({ device: A, contentHash: C2 });
    crash(w);
    w.ledger.recordDeviceRestart(A);
    supersede(w);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("near miss: bytes staged after the crash, before the later save, are owed", () => {
    const w = readThenCrashed();
    w.ledger.recordDeviceRestart(A);
    w.ledger.recordContentStaged({ device: A, contentHash: C2 });
    supersede(w);
    lost(w);
  });

  test("near miss: the latest version is not exempt after a crash", () => {
    const w = readThenCrashed();
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    // The device restarts: a loss while it is down is judged then (seed 104, 2026-11-22).
    w.ledger.recordDeviceRestart(A);
    lost(w);
  });

  /** The real doubles: the device reads C2 and crashes, then the user saves C3 after the restart. */
  function restartedRun(readsAgain: boolean) {
    let reads = 0;
    let starts = 0;
    const read = () => {
      reads += 1;
      return [{ kind: "vault-read", path: NOTE }];
    };
    const device = deviceMachine((input) => {
      if (input.kind === "vault-event" && reads === 0) return read();
      if (input.kind !== "start") return [];
      starts += 1;
      return starts === 2 && readsAgain ? read() : [];
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: silent(), deviceMachine: device });
    const save = (text: string) =>
      run.apply({ kind: "save", device: "A", path: NOTE, content: bytes(text), derived: "local" });
    save("C2");
    run.apply({ kind: "settle" });
    run.apply({ kind: "crash", node: "A" });
    run.apply({ kind: "restart", node: "A" });
    run.apply({ kind: "settle" });
    save("C3");
    return run;
  }

  const lostC2 = (run: ScriptedRun): boolean =>
    run
      .finish()
      .violations.some(
        (violation) =>
          violation.invariant === "INV-7" &&
          violation.message.includes("unacknowledged-lost") &&
          violation.message.includes(H("C2")),
      );

  test("through the doubles, a crash before the later save is exempt", () => {
    assert.equal(lostC2(restartedRun(false)), false);
  });

  test("through the doubles, a read after the restart restarts the duty", () => {
    assert.equal(lostC2(restartedRun(true)), true);
  });

  /** The real doubles: the device reads C2, the user saves C3, and the device crashes. */
  function crashedRun(stages: boolean) {
    let stage = 0;
    const device = deviceMachine((input) => {
      if (input.kind === "vault-event" && stage === 0) {
        stage = 1;
        return [{ kind: "vault-read", path: NOTE }];
      }
      if (input.kind === "effect-result" && stage === 1 && stages) {
        stage = 2;
        return [{ kind: "stage-content", hash: H("C2"), bytes: bytes("C2") }];
      }
      return [];
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: silent(), deviceMachine: device });
    const save = (text: string) =>
      run.apply({ kind: "save", device: "A", path: NOTE, content: bytes(text), derived: "local" });
    save("C2");
    run.apply({ kind: "settle" });
    save("C3");
    run.apply({ kind: "crash", node: "A" });
    return run;
  }

  test("through the doubles, a crash before staging is exempt", () => {
    const run = crashedRun(false);
    assert.equal(run.ledger.log.vaultReads[0]?.contentHash, H("C2"));
    assert.deepEqual(run.ledger.log.contentStaged, []);
    assert.deepEqual(run.violations, []);
  });

  // FR-042 (2026-11-22): the later save came before the crash and no recording committed, so this
  // is exempt now, staged or not. It was a violation before that day.
  test("through the doubles, a crash after staging, replaced before it, is exempt", () => {
    const run = crashedRun(true);
    assert.equal(run.ledger.log.contentStaged[0]?.contentHash, H("C2"));
    assert.ok(!run.violations.some((v) => /unacknowledged-lost/.test(v.message)));
  });
});

describe("INV-7 ruling: a save then a delete before any read", () => {
  const savedThenDeleted = (deleteOn = A, deletedPath = P): World => {
    const w = new World();
    w.state.quiescent = false;
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordUserDelete({
      device: deleteOn,
      path: deletedPath,
      localHash: C2,
    });
    w.dev(A).files = [];
    return w;
  };
  const lost = (w: World): void =>
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);

  test("the version is out of scope", () => {
    const w = savedThenDeleted();
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("INV-10 agrees through the shared predicate", () => {
    const w = savedThenDeleted();
    w.diverged(A, C2, "stale");
    w.state.quiescent = true;
    assertClean(checkInv10(w.state, w.ledger));
  });

  test("near miss: a read returned the bytes before the delete", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    w.dev(A).files = [];
    lost(w);
  });

  test("near miss: a delete on a different device does not supersede it", () => {
    lost(savedThenDeleted(B));
  });

  test("near miss: a delete of a different file does not supersede it", () => {
    lost(savedThenDeleted(A, Q));
  });

  test("near miss: a file that went missing with no delete event stays in scope", () => {
    const w = new World();
    w.state.quiescent = false;
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
    w.dev(A).files = [];
    lost(w);
  });

  test("through the doubles, a real delete is out of scope and an eviction is not", () => {
    const steps = (last: "delete" | "evict") => {
      const run = new ScriptedRun({
        devices: ["A"],
        serverMachine: silent(),
        deviceMachine: silent(),
      });
      run.apply({ kind: "save", device: "A", path: NOTE, content: bytes("C2"), derived: "local" });
      run.apply({ kind: last, device: "A", path: NOTE });
      return run.violations.map((violation) => violation.invariant);
    };
    assert.deepEqual(steps("delete"), []);
    assert.deepEqual(steps("evict"), ["INV-7"]);
  });
});

describe("INV-7 ruling: a crash and an explicit delete, in either order", () => {
  /** A read returned C2 on device A. Nothing has been lost yet. */
  const readOnA = (): World => {
    const w = new World();
    w.state.quiescent = false;
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    return w;
  };
  const crash = (w: World): void => {
    w.ledger.recordDeviceCrash({ device: A });
  };
  const userDeletes = (w: World, device = A): void => {
    w.ledger.recordUserDelete({ device, path: P, localHash: C2 });
    w.dev(A).files = [];
  };
  const lost = (w: World): void =>
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);

  test("the version is exempt when the crash came before the delete", () => {
    const w = readOnA();
    crash(w);
    userDeletes(w);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("the version is exempt when the delete came before the crash", () => {
    const w = readOnA();
    userDeletes(w);
    crash(w);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("INV-10 agrees through the shared predicate", () => {
    const w = readOnA();
    crash(w);
    userDeletes(w);
    w.diverged(A, C2, "stale");
    w.state.quiescent = true;
    assertClean(checkInv10(w.state, w.ledger));
  });

  test("near miss: a file that went missing with no delete event is still owed", () => {
    const w = readOnA();
    crash(w);
    w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
    w.dev(A).files = [];
    // The device restarts: a loss while it is down is judged then (seed 104, 2026-11-22).
    w.ledger.recordDeviceRestart(A);
    lost(w);
  });

  test("near miss: a read after the restart starts the duty again", () => {
    const w = readOnA();
    crash(w);
    w.ledger.recordDeviceRestart(A);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    userDeletes(w);
    w.state.quiescent = true;
    lost(w);
  });

  // Decision R (2026-11-23) changed this test: it asserted a loss. The delete came before any
  // read after the crash. The near miss above, a read after the restart, still fails.
  test("decision R: bytes staged before the crash owe nothing when the delete follows the restart, before any read", () => {
    const w = readOnA();
    w.ledger.recordContentStaged({ device: A, contentHash: C2 });
    crash(w);
    w.ledger.recordDeviceRestart(A);
    userDeletes(w);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("near miss: bytes staged after the crash, before the delete, are still owed", () => {
    const w = readOnA();
    crash(w);
    w.ledger.recordDeviceRestart(A);
    w.ledger.recordContentStaged({ device: A, contentHash: C2 });
    userDeletes(w);
    lost(w);
  });

  test("near miss: a delete on a different device supersedes nothing here", () => {
    const w = readOnA();
    crash(w);
    userDeletes(w, B);
    // The device restarts: a loss while it is down is judged then (seed 104, 2026-11-22).
    w.ledger.recordDeviceRestart(A);
    lost(w);
  });

  /** The real doubles: the device reads C2 and crashes, then the file goes after the restart. */
  function goneAfterRestart(last: "delete" | "evict", readsAgain = false) {
    let reads = 0;
    let starts = 0;
    const read = () => {
      reads += 1;
      return [{ kind: "vault-read", path: NOTE }];
    };
    const device = deviceMachine((input) => {
      if (input.kind === "vault-event" && reads === 0) return read();
      if (input.kind !== "start") return [];
      starts += 1;
      return starts === 2 && readsAgain ? read() : [];
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: silent(), deviceMachine: device });
    run.apply({ kind: "save", device: "A", path: NOTE, content: bytes("C2"), derived: "local" });
    run.apply({ kind: "settle" });
    run.apply({ kind: "crash", node: "A" });
    run.apply({ kind: "restart", node: "A" });
    run.apply({ kind: "settle" });
    run.apply({ kind: last, device: "A", path: NOTE });
    return run
      .finish()
      .violations.some(
        (violation) =>
          violation.invariant === "INV-7" && violation.message.includes("unacknowledged-lost"),
      );
  }

  test("through the doubles, a real delete after the crash is exempt", () => {
    assert.equal(goneAfterRestart("delete"), false);
  });

  test("through the doubles, an eviction after the crash is reported", () => {
    assert.equal(goneAfterRestart("evict"), true);
  });

  test("through the doubles, a read after the restart restarts the duty", () => {
    assert.equal(goneAfterRestart("delete", true), true);
  });
});

describe("m-1 (Reading 4): INV-10 shares INV-7's exemption", () => {
  const destroyedVersion = (): World => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.recordEdit(A, C2);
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
    } as never);
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    for (const device of [w.dev(A), w.dev(B)]) {
      device.files = [{ path: P, contentHash: C3 }];
      device.bindings = [{ file: F, path: P, baseHash: C3 }];
    }
    return w;
  };

  test("e22: a version INV-7 exempts is exempt from INV-10 too", () => {
    const w = destroyedVersion();
    assertClean(checkInv7(w.state, w.ledger));
    assertClean(checkInv10(w.state, w.ledger));
  });

  test("a version that became a conflict copy is never exempt", () => {
    const w = destroyedVersion();
    w.sendConflictCopy(A, "O4", C2, R1);
    w.commit({ op: "O4", rev: "R4", kind: "conflict-copy", hash: C2, file: G, path: Q });
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "diverged-version", /neither reachable/);
  });
});

describe("m-4: a crash that fires during recovery counts as reached", () => {
  test("e24 E25: the crash is not reported as unfired", () => {
    const run = new ScriptedRun({ devices: ["A"] });
    run.apply({ kind: "settle" });
    run.apply({ kind: "crash", node: SERVER_NODE });
    run.apply({
      kind: "arm-crash",
      node: SERVER_NODE,
      point: "B1-start-epoch",
      at: { phase: "effect-performed", kind: "load-boot" },
    });
    const result = run.finish();
    assert.deepEqual(result.unfiredScript, []);
    assert.deepEqual(run.driver.reachedCrashPoints, ["B1-start-epoch"]);
    assert.equal(result.status, "passed", clausesOf(result).join("\n"));
  });
});

describe("m-6: machine.start runs inside the ambient guard", () => {
  test("e12: Math.random in start is refused", () => {
    const machine = {
      start() {
        return { rolled: Math.random() };
      },
      step(state: unknown) {
        return { state, effects: [] };
      },
    };
    assert.throws(
      () => new ScriptedRun({ devices: ["A"], serverMachine: machine as never }),
      (error: unknown) => error instanceof AmbientAccessError,
    );
  });
});

describe("m-7: each device transfer is its own lane", () => {
  test("e10: a local read during a transfer is accepted", () => {
    const download = {
      kind: "download",
      version: 1,
      vault: V,
      epoch: null,
      lineage: null,
      coldStartId: null,
      source: { hash: H("x") },
      offset: 0,
      length: 1,
    };
    const device = deviceMachine((input) => {
      if (input.kind === "start") return [{ kind: "transfer", request: download }];
      if (input.kind === "vault-event") return [{ kind: "vault-hash", path: NOTE }];
      return [];
    });
    const run = new ScriptedRun({ devices: ["A"], serverMachine: silent(), deviceMachine: device });
    run.apply({ kind: "advance", ms: 5 });
    run.apply({ kind: "save", device: "A", path: NOTE, content: bytes("x"), derived: "local" });
    assert.doesNotThrow(() => run.apply({ kind: "advance", ms: 50 }));
  });
});

describe("m-9: the retention double is wired to the store", () => {
  const OLD_TEXT = "old acknowledged text";
  const NEW_TEXT = "newest text";

  function retentionRun(): ScriptedRun {
    const run = new ScriptedRun({
      devices: ["A"],
      serverMachine: silent(),
      deviceMachine: silent(),
    });
    for (const text of [OLD_TEXT, NEW_TEXT]) {
      run.serverStore.storeContent({
        vault: V,
        hash: H(text),
        size: bytes(text).length as never,
        source: { kind: "bytes", bytes: bytes(text) },
      });
    }
    run.seedServerCommit(
      commitOf({
        seq: 1n,
        head: 0n,
        file: FILE(2),
        rev: REV(3),
        op: OP(4),
        path: NOTE,
        text: OLD_TEXT,
      }),
    );
    run.seedServerCommit(
      commitOf({
        seq: 5n,
        head: 1n,
        kind: "edit",
        file: FILE(2),
        rev: REV(6),
        op: OP(7),
        path: NOTE,
        text: NEW_TEXT,
        ordinal: 2,
        expectLatest: REV(3),
        parents: [REV(3)],
      }),
    );
    return run;
  }

  test("e23: maintenance removes released content from the store, with one shared floor", () => {
    const run = retentionRun();
    run.retention.addContent(V, { hash: H(OLD_TEXT), role: "base", seq: toSeq(1n) });
    run.retention.proposeFloor(V, toSeq(3n));
    run.retention.runMaintenance(V);
    assert.equal(run.retention.floor(V), 3n);
    assert.equal(run.serverStore.contentHeld(V, H(OLD_TEXT)), false);
    const removal = run.ledger.log.retentionRemovals[0];
    assert.equal(removal?.contentHash, H(OLD_TEXT));
    assert.deepEqual(
      removal?.revisions.map((r) => [r.belowFloor, r.current]),
      [[true, false]],
    );
  });

  test("content the store still protects stays, and the ledger records no removal", () => {
    const run = retentionRun();
    run.retention.addContent(V, { hash: H(NEW_TEXT), role: "expendable" });
    run.retention.runMaintenance(V);
    assert.equal(run.serverStore.contentHeld(V, H(NEW_TEXT)), true);
    assert.deepEqual(run.ledger.log.retentionRemovals, []);
    assert.equal(run.retention.contentHeld(V, H(NEW_TEXT)), true);
  });

  test("a retention step replays from the schedule", () => {
    const run = retentionRun();
    run.retention.addContent(V, { hash: H(OLD_TEXT), role: "base", seq: toSeq(1n) });
    run.retention.proposeFloor(V, toSeq(3n));
    run.retention.runMaintenance(V);
    const replay = new ScriptedRun({
      devices: ["A"],
      serverMachine: silent(),
      deviceMachine: silent(),
    });
    for (const step of run.schedule().steps) replay.apply(step);
    assert.equal(replay.serverStore.contentHeld(V, H(OLD_TEXT)), false);
  });
});

describe("R4-M3: a file limit names the oversized revision and ends when it no longer describes it", () => {
  const LIMITED = FILE(41);
  const LARGE = "a large note";
  const SMALL = "a small note";

  /** A run whose device A, still down, holds files no larger than `limit`. */
  function limitedRun(limit: number | null): ScriptedRun {
    const run = new ScriptedRun({
      devices: ["A"],
      deferDeviceStart: true,
      serverMachine: silent(),
      deviceMachine: silent(),
    });
    run.apply({ kind: "device-file-limit", device: "A", maxFileSize: limit });
    return run;
  }

  /** Commits revision `n` of the file, `size` bytes as the server records it. */
  function commitSized(run: ScriptedRun, n: number, text: string, size: number): void {
    run.serverStore.storeContent({
      vault: V,
      hash: H(text),
      size: bytes(text).length as never,
      source: { kind: "bytes", bytes: bytes(text) },
    });
    const transaction = commitOf({
      seq: BigInt(n),
      head: BigInt(n - 1),
      file: LIMITED,
      rev: REV(40 + n),
      op: OP(40 + n),
      path: NOTE,
      text,
      kind: n === 1 ? "create" : "edit",
      ordinal: n,
      ...(n === 1 ? {} : { expectLatest: REV(39 + n), parents: [REV(39 + n)] }),
    });
    const revisions = (transaction.revisions ?? []).map((revision) => ({
      ...revision,
      size: size as never,
    }));
    run.seedServerCommit({ ...transaction, revisions });
  }

  const limitsOf = (run: ScriptedRun) =>
    run.ledger.log.causes.flatMap((cause) =>
      cause.kind === "file-limit"
        ? [
            {
              revision: cause.revisionId,
              hash: cause.contentHash,
              size: cause.size,
              limit: cause.limit,
              inForce: run.ledger.causeInForce(cause),
            },
          ]
        : [],
    );

  test("the cause binds the device, file, path, revision, content, size and limit", () => {
    const run = limitedRun(100);
    commitSized(run, 1, LARGE, 300);
    const [cause] = run.ledger.log.causes.filter((c) => c.kind === "file-limit");
    assert.ok(cause?.kind === "file-limit");
    assert.equal(cause.device, "A");
    assert.equal(cause.file, LIMITED);
    assert.equal(cause.path, NOTE);
    assert.deepEqual(limitsOf(run), [
      { revision: REV(41), hash: H(LARGE), size: 300, limit: 100, inForce: true },
    ]);
  });

  test("a revision that fits becomes current and ends the cause", () => {
    const run = limitedRun(100);
    commitSized(run, 1, LARGE, 300);
    commitSized(run, 2, SMALL, 10);
    assert.deepEqual(limitsOf(run), [
      { revision: REV(41), hash: H(LARGE), size: 300, limit: 100, inForce: false },
    ]);
  });

  test("another oversized revision ends the old cause and records its own", () => {
    const run = limitedRun(100);
    commitSized(run, 1, LARGE, 300);
    commitSized(run, 2, SMALL, 500);
    assert.deepEqual(limitsOf(run), [
      { revision: REV(41), hash: H(LARGE), size: 300, limit: 100, inForce: false },
      { revision: REV(42), hash: H(SMALL), size: 500, limit: 100, inForce: true },
    ]);
  });

  test("raising the limit above the revision ends the cause and records none", () => {
    const run = limitedRun(100);
    commitSized(run, 1, LARGE, 300);
    run.apply({ kind: "device-file-limit", device: "A", maxFileSize: 1000 });
    assert.deepEqual(limitsOf(run), [
      { revision: REV(41), hash: H(LARGE), size: 300, limit: 100, inForce: false },
    ]);
    run.apply({ kind: "device-file-limit", device: "A", maxFileSize: null });
    assert.equal(limitsOf(run).length, 1, "removing the limit records nothing");
  });

  test("a changed limit the revision is still over is recorded again under the new limit", () => {
    const run = limitedRun(100);
    commitSized(run, 1, LARGE, 300);
    run.apply({ kind: "device-file-limit", device: "A", maxFileSize: 200 });
    assert.deepEqual(limitsOf(run), [
      { revision: REV(41), hash: H(LARGE), size: 300, limit: 100, inForce: false },
      { revision: REV(41), hash: H(LARGE), size: 300, limit: 200, inForce: true },
    ]);
  });

  test("a limit set after the commits names only the file's current revision", () => {
    const run = limitedRun(null);
    commitSized(run, 1, LARGE, 300);
    commitSized(run, 2, SMALL, 400);
    run.apply({ kind: "device-file-limit", device: "A", maxFileSize: 100 });
    assert.deepEqual(limitsOf(run), [
      { revision: REV(42), hash: H(SMALL), size: 400, limit: 100, inForce: true },
    ]);
  });

  test("a server rollback that brings the oversized revision back records it again", () => {
    const run = limitedRun(100);
    commitSized(run, 1, LARGE, 300);
    commitSized(run, 2, SMALL, 10);
    run.apply({ kind: "rollback-server", toSeq: toSeq(1n) });
    assert.deepEqual(limitsOf(run), [
      { revision: REV(41), hash: H(LARGE), size: 300, limit: 100, inForce: false },
      { revision: REV(41), hash: H(LARGE), size: 300, limit: 100, inForce: true },
    ]);
  });
});

describe("an honest run still passes every check", () => {
  test("a full edit cycle through honest machines ends clean", () => {
    const entry: SyncedFile = { file: FILE(12), rev: REV(22), op: OP(31), path: Y, text: OLD };
    const edit = "an honest edit";
    const operation = {
      kind: "edit",
      operationId: OP(77),
      envelope: null,
      file: entry.file,
      base: { revision: entry.rev, epoch: EPOCH },
      content: { hash: H(edit), size: bytes(edit).length },
    };
    const queueItem = {
      operationId: OP(77),
      position: toSafeCount(1),
      kind: "edit",
      status: "pending",
      target: { kind: "file", file: entry.file },
      base: { revision: entry.rev, epoch: EPOCH },
      contentHash: H(edit),
      deviceVersionHash: null,
      derivedFromHash: H(OLD),
      derivedFromPath: null,
      staleRounds: toSafeCount(0),
    };
    let phase = "idle";
    const device = deviceMachine((input) => {
      if (input.kind === "vault-event" && input.event.path === Y && phase === "idle") {
        phase = "reading";
        return [{ kind: "vault-read", path: Y }];
      }
      if (input.kind === "effect-result" && phase === "reading") {
        phase = "staging";
        return [{ kind: "stage-content", hash: H(edit), bytes: bytes(edit) }];
      }
      if (input.kind === "effect-result" && phase === "staging") {
        phase = "queueing";
        return [{ kind: "device-commit", transaction: { putQueue: [queueItem] } }];
      }
      if (input.kind === "effect-result" && phase === "queueing") {
        phase = "pushing";
        return [{ kind: "send", request: pushOf(operation) }];
      }
      if (input.kind === "response" && phase === "pushing") {
        phase = "done";
        const synced = { ...entry, rev: REV(90), text: edit };
        return [
          {
            kind: "device-commit",
            transaction: {
              state: deviceState(3n),
              removeQueue: [OP(77)],
              putBindings: [bindingOf(synced, 3n)],
              dropStaged: [H(edit)],
            },
          },
        ];
      }
      return [];
    });

    let stage = 0;
    let connection: unknown = null;
    const server = serverMachine((input) => {
      if (input.kind === "request") {
        connection = input.connection;
        stage = 1;
        return [
          {
            kind: "store-content",
            lane: "write",
            command: {
              vault: V,
              hash: H(edit),
              size: bytes(edit).length,
              source: { kind: "bytes", bytes: bytes(edit) },
            },
          },
        ];
      }
      if (input.kind !== "effect-result" || stage === 0) return [];
      stage += 1;
      if (stage === 2) {
        const transaction: CommitTransaction = commitOf({
          seq: 3n,
          head: 2n,
          kind: "edit",
          file: entry.file,
          rev: REV(90),
          op: OP(77),
          path: Y,
          text: edit,
          ordinal: 2,
          expectLatest: entry.rev,
          parents: [entry.rev],
          operation: {
            vaultId: V,
            operationId: OP(77),
            kind: "edit",
            target: { kind: "file", file: entry.file },
            base: entry.rev,
            contentHash: H(edit),
            outcome: "committed",
            result: { revision: REV(90), file: entry.file, currentPath: Y },
            decidedAtHead: toSeq(3n),
          },
        });
        return [{ kind: "commit", lane: "write", transaction }];
      }
      if (stage === 3) {
        const result = pushResult(3n, {
          operationId: OP(77),
          outcome: "committed",
          revision: { revision: REV(90), epoch: EPOCH },
          contentHash: H(edit),
          position: positionAt(3n),
          file: entry.file,
          currentPath: Y,
        });
        return [answer(connection, result)];
      }
      return [];
    });

    const run = new ScriptedRun({ devices: ["A"], serverMachine: server, deviceMachine: device });
    seedBaseline(run, [{ file: FILE(11), rev: REV(21), op: OP(30), path: X, text: SHARED }, entry]);
    run.apply({ kind: "settle" });
    run.apply({ kind: "save", device: "A", path: Y, content: bytes(edit), derived: "local" });
    run.apply({ kind: "settle" });
    run.serverStore.userWrite(V, Y, bytes(edit));
    const result = run.finish();
    assert.deepEqual(clausesOf(result), []);
    assert.equal(result.status, "passed");
  });
});
