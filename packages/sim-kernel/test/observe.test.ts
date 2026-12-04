/** The ledger observer writes exactly what the doubles and the wire show, and nothing a machine says. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  ContentHash,
  DeviceId,
  EpochId,
  FileId,
  OperationId,
  RevisionId,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import { sha256ContentHash, utf8Encode } from "@obsidockd/protocol";
import { ScriptedMergePolicy } from "@obsidockd/protocol/testing";
import { GhostLedger } from "#src/ghost/ledger.js";
import { LedgerObserver } from "#src/observe.js";
import { newDeviceDisk, newServerDisk } from "#src/truth.js";

const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
const OTHER_EPOCH = "22222222-2222-4222-8222-222222222222" as EpochId;
const hash = (text: string): ContentHash => sha256ContentHash(utf8Encode(text));
const F = "F" as FileId;
const P = "notes/a.md" as VaultPath;
const Q = "notes/b.md" as VaultPath;
const A: DeviceId = "A";

function rig() {
  const ledger = new GhostLedger();
  const serverDisk = newServerDisk(EPOCH);
  const deviceDisk = newDeviceDisk();
  const observer = new LedgerObserver({
    ledger,
    serverDisk,
    deviceDisk: () => deviceDisk,
    deviceOfConnection: () => A,
    changed: () => {},
    oracle: new ScriptedMergePolicy(),
  });
  return { ledger, serverDisk, deviceDisk, observer };
}

const revision = (id: string, text: string, path: VaultPath = P) => ({
  revisionId: id as RevisionId,
  fileId: F,
  fileOrdinal: 1,
  contentHash: hash(text),
  path,
  state: "live",
  origin: "device",
  role: "current",
  seq: 1n,
  operationId: "O1",
});

function commit(id: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    entry: { seq: 1n as Seq, kind: "create", operationId: "O1" as OperationId },
    position: { check: "c1" },
    revisions: [revision(id, text)],
    ...extra,
  } as never;
}

const operation = (outcome: string, result: Record<string, unknown>, target: unknown) => ({
  operationId: "O1",
  kind: "edit",
  outcome,
  contentHash: hash("x"),
  base: null,
  target,
  result,
});

describe("what a commit records", () => {
  test("a new epoch is recorded, and a commit under the same epoch adds none", () => {
    const { ledger, observer } = rig();
    observer.serverCommitted({ meta: { currentEpoch: EPOCH } } as never);
    assert.equal(ledger.log.epochs.length, 1);
    observer.serverCommitted({ meta: { currentEpoch: OTHER_EPOCH } } as never);
    assert.deepEqual(
      ledger.log.epochs.map((e) => e.epoch),
      [EPOCH, OTHER_EPOCH],
    );
  });

  test("a plain-file change with no source path adds only its target", () => {
    const { ledger, observer } = rig();
    ledger.identity.seedOperation("O1" as OperationId);
    observer.serverCommitted(commit("R1", "x", { pendingPlain: [{ fromPath: null, toPath: P }] }));
    assert.deepEqual(ledger.log.commits[0]?.plainChangePaths, [P]);
  });

  test("a decision takes its file and path from the operation's target", () => {
    const byFile = rig();
    byFile.observer.serverCommitted({
      operation: operation("stale", {}, { kind: "file", file: F }),
    } as never);
    assert.equal(byFile.ledger.log.decisions[0]?.file, F);
    assert.equal(byFile.ledger.log.decisions[0]?.path, null);

    const byPath = rig();
    byPath.observer.serverCommitted({
      operation: operation("stale", {}, { kind: "path", path: P }),
    } as never);
    assert.equal(byPath.ledger.log.decisions[0]?.file, null);
    assert.equal(byPath.ledger.log.decisions[0]?.path, P);
  });

  test("a diverging outcome is recorded only for an operation seen on the wire", () => {
    const { ledger, observer } = rig();
    observer.serverCommitted({
      operation: operation("stale", {}, { kind: "file", file: F }),
    } as never);
    assert.equal(ledger.log.diverged.length, 0);
  });

  test("an acknowledging outcome diverges nothing", () => {
    const { ledger, observer } = rig();
    observer.requestSent(A, {
      kind: "push",
      operations: [
        {
          kind: "edit",
          operationId: "O1",
          file: F,
          base: { revision: "R1" },
          content: { hash: hash("x") },
        },
      ],
    } as never);
    observer.serverCommitted({
      operation: operation("committed", {}, { kind: "file", file: F }),
    } as never);
    assert.equal(ledger.log.diverged.length, 0);
    observer.serverCommitted({
      operation: operation("stale", {}, { kind: "file", file: F }),
    } as never);
    assert.equal(ledger.log.diverged.length, 1);
  });

  const mergeSent = (observer: LedgerObserver) =>
    observer.requestSent(A, {
      kind: "push",
      operations: [
        {
          kind: "merge",
          operationId: "O1",
          file: F,
          base: { revision: "R2" },
          deviceVersion: { hash: hash("C2") },
          merged: { hash: hash("C4") },
        },
      ],
    } as never);

  test("FR-029, FR-035, INV-10: a stale merge diverges its device version, never its merged output", () => {
    const { ledger, observer } = rig();
    mergeSent(observer);
    observer.serverCommitted({
      operation: { ...operation("stale", {}, { kind: "file", file: F }), kind: "merge" },
    } as never);
    // Near miss: the user's own version C2 still has to stay reachable.
    assert.deepEqual(
      ledger.log.diverged.map((d) => [d.contentHash, d.cause, d.device]),
      [[hash("C2"), "stale", A]],
    );
  });

  test("INV-10: an operation that carries no content diverges nothing", () => {
    const { ledger, observer } = rig();
    observer.requestSent(A, {
      kind: "push",
      operations: [
        { kind: "move", operationId: "O1", file: F, base: { revision: "R1" }, toPath: Q },
      ],
    } as never);
    observer.serverCommitted({
      operation: { ...operation("stale", {}, { kind: "file", file: F }), kind: "move" },
    } as never);
    assert.equal(ledger.log.diverged.length, 0);
  });

  test("INV-10: an edit's diverged version is its content", () => {
    const { ledger, observer } = rig();
    observer.requestSent(A, {
      kind: "push",
      operations: [
        {
          kind: "edit",
          operationId: "O1",
          file: F,
          base: { revision: "R1" },
          content: { hash: hash("C2") },
        },
      ],
    } as never);
    observer.serverCommitted({
      operation: operation("stale", {}, { kind: "file", file: F }),
    } as never);
    assert.deepEqual(
      ledger.log.diverged.map((d) => d.contentHash),
      [hash("C2")],
    );
  });
});

describe("what a device commit records", () => {
  const queued = (target: unknown, id = "Q1") =>
    ({
      putQueue: [
        { operationId: id, target, contentHash: hash("x"), deviceVersionHash: null, kind: "edit" },
      ],
    }) as never;

  test("a queue item at a path keeps the read of that path, and one after a queued item too", () => {
    const { ledger, deviceDisk, observer } = rig();
    ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: hash("x"),
      derivedFromHash: null,
      priorLocalHash: null,
    });
    ledger.recordVaultRead({ device: A, path: P, contentHash: hash("x") });
    observer.deviceCommitted(A, queued({ kind: "path", path: P }), deviceDisk.tables);
    assert.notEqual(ledger.log.editsRecorded[0]?.version, null);
    observer.deviceCommitted(
      A,
      queued({ kind: "queued", operationId: "Q1" }, "Q2"),
      deviceDisk.tables,
    );
    assert.notEqual(ledger.log.editsRecorded[1]?.version, null);
  });

  test("a reconcile starts and finishes when the stored state says so", () => {
    const { ledger, deviceDisk, observer } = rig();
    const open = { coldStart: { beganUnder: EPOCH } };
    const closed = { coldStart: null };
    observer.deviceCommitted(A, { state: closed } as never, deviceDisk.tables);
    assert.equal(ledger.log.reconcileStarts.length + ledger.log.reconcileFinishes.length, 0);
    observer.deviceCommitted(A, { state: open } as never, deviceDisk.tables);
    assert.equal(ledger.log.reconcileStarts.length, 1);
    const during = { ...deviceDisk.tables, state: open } as never;
    observer.deviceCommitted(A, { state: open } as never, during);
    assert.equal(ledger.log.reconcileStarts.length, 1);
    assert.equal(ledger.log.reconcileFinishes.length, 0);
    observer.deviceCommitted(A, { state: closed } as never, during);
    assert.equal(ledger.log.reconcileFinishes.length, 1);
  });

  test("INV-6: bindings a reconcile makes from its manifest are not applied entries", () => {
    const { ledger, deviceDisk, observer } = rig();
    const binding = (appliedSeq: bigint) =>
      [{ fileId: F, path: P, appliedSeq: appliedSeq as Seq }] as never;
    const held = { epoch: { epoch: EPOCH }, coldStart: null };
    observer.deviceCommitted(
      A,
      { state: held, putBindings: binding(120n) } as never,
      {
        ...deviceDisk.tables,
        state: held,
      } as never,
    );
    assert.deepEqual(
      ledger.log.applied.map((a) => a.seq),
      [120n],
    );
    // The reconcile binds F at the manifest's last sequence, 100, under the epoch held before.
    const open = { epoch: { epoch: EPOCH }, coldStart: { beganUnder: OTHER_EPOCH } };
    observer.deviceCommitted(
      A,
      { state: open, putBindings: binding(100n) } as never,
      {
        ...deviceDisk.tables,
        state: held,
      } as never,
    );
    assert.deepEqual(
      ledger.log.applied.map((a) => a.seq),
      [120n],
    );
  });
});

describe("what the wire records", () => {
  test("a merge links to a computation with the same device, output and device input", () => {
    const merged = (device: DeviceId, output: string, input: string) => {
      const { ledger, observer } = rig();
      observer.mergeComputed(
        device,
        { path: P, base: utf8Encode("b"), device: utf8Encode(input), server: utf8Encode("s") },
        utf8Encode(output),
      );
      observer.requestSent(A, {
        kind: "push",
        operations: [
          {
            kind: "merge",
            operationId: "O1",
            file: F,
            base: { revision: "R1" },
            deviceVersion: { hash: hash("d") },
            merged: { hash: hash("m") },
          },
        ],
      } as never);
      return ledger.log.mergeInputs.length;
    };
    assert.equal(merged(A, "m", "d"), 1);
    assert.equal(merged("B", "m", "d"), 0);
    assert.equal(merged(A, "other", "d"), 0);
    assert.equal(merged(A, "m", "other"), 0);
  });

  test("FR-017: a result in a reconcile is judged by the epoch the reconcile began under", () => {
    const { ledger, deviceDisk, observer } = rig();
    observer.requestSent(A, {
      kind: "offer",
      offers: [
        {
          kind: "reconcile-offer",
          operationId: "O1",
          path: P,
          content: { hash: hash("x") },
          fromQueuedOperation: true,
        },
      ],
    } as never);
    // The device still holds the epoch it had before the reconcile, which began under another.
    (deviceDisk.tables as { state: unknown }).state = {
      epoch: { epoch: EPOCH },
      coldStart: { beganUnder: OTHER_EPOCH },
    };
    observer.responseArrived(A, {
      kind: "offer-result",
      epoch: OTHER_EPOCH,
      results: [{ operationId: "O1", outcome: "committed", revision: { revision: "R1" } }],
    } as never);
    assert.equal(ledger.log.acknowledgements[0]?.heldEpoch, OTHER_EPOCH);
  });

  test("only a server start is recorded as one", () => {
    const { ledger, observer } = rig();
    observer.serverInput({ kind: "timer" });
    assert.equal(ledger.log.serverStarts.length, 0);
    observer.serverInput({ kind: "start" });
    assert.equal(ledger.log.serverStarts.length, 1);
  });

  test("FR-131: the server leaving a hold runs startup again, which counts as a start, and an operator ending one does not", () => {
    const held = (reason: string | null) =>
      ({ meta: { currentEpoch: EPOCH, syncHold: reason === null ? null : { reason } } }) as never;
    const { ledger, observer } = rig();
    observer.serverCommitted(held(null));
    observer.serverCommitted(held("restore-suspected"));
    observer.serverCommitted(held("restore-suspected"));
    observer.serverCommitted(held("wrong-volume"));
    assert.equal(ledger.log.serverStarts.length, 0, "beginning or changing a hold is no start");
    observer.serverCommitted(held(null));
    assert.equal(ledger.log.serverStarts.length, 1);
    observer.serverCommitted(held(null));
    assert.equal(ledger.log.serverStarts.length, 1, "only the commit that ends it");
    observer.serverCommitted(held("rebuild-running"), "operator");
    observer.serverCommitted(held(null), "operator");
    assert.equal(ledger.log.serverStarts.length, 1, "the server is down, and its start counts");
    assert.deepEqual(
      ledger.log.syncHolds.map((change) => change.reason),
      ["restore-suspected", "wrong-volume", null, "rebuild-running", null],
    );
  });

  test("a device restart is a device's second incarnation", () => {
    const { ledger, observer } = rig();
    observer.nodeStarted(A, 1);
    observer.nodeStarted("server", 2);
    assert.equal(ledger.log.restarts.length, 0);
    observer.nodeStarted(A, 2);
    assert.equal(ledger.log.restarts.length, 1);
  });

  const moved = (result: Record<string, unknown>) => {
    const { ledger, observer } = rig();
    ledger.recordSeedFile({ device: A, path: P, contentHash: hash("x") });
    ledger.identity.seedOperation("O1" as OperationId);
    ledger.recordCommit({
      epoch: EPOCH,
      seq: 1n as Seq,
      check: "c1" as never,
      kind: "create",
      operationId: "O1" as OperationId,
      revisions: [
        {
          revisionId: "R1" as RevisionId,
          file: F,
          ordinal: 1,
          contentHash: hash("x"),
          path: P,
          state: "live",
          origin: "device",
          role: "current",
        },
      ],
      plainChangePaths: [],
    });
    ledger.recordCommit({
      epoch: EPOCH,
      seq: 2n as Seq,
      check: "c2" as never,
      kind: "move",
      operationId: "O1" as OperationId,
      revisions: [
        {
          revisionId: "R2" as RevisionId,
          file: F,
          ordinal: 2,
          contentHash: hash("x"),
          path: Q,
          state: "live",
          origin: "device",
          role: "current",
        },
      ],
      plainChangePaths: [],
    });
    observer.responseArrived(A, { kind: "push-result", epoch: EPOCH, results: [result] } as never);
    return ledger.identity.deliveredMove(A, P, Q);
  };

  test("a result delivers a file's state only when it names the file, revision and path", () => {
    const named = { operationId: "O9", outcome: "committed", file: F, currentPath: Q };
    assert.ok(moved({ ...named, revision: { revision: "R2" } }));
    assert.equal(moved({ operationId: "O9", outcome: "committed", currentPath: Q }), false);
    assert.equal(moved({ ...named, currentPath: undefined, revision: { revision: "R2" } }), false);
    assert.equal(moved(named), false);
    assert.ok(
      moved({
        operationId: "O9",
        outcome: "conflict-copy",
        copy: { file: F, path: Q, revision: { revision: "R2" } },
      }),
    );
  });

  test("a pulled entry with no revisions is still delivered", () => {
    const { ledger, observer } = rig();
    observer.responseArrived(A, {
      kind: "pull-page",
      epoch: EPOCH,
      entries: [
        { seq: 3n, kind: "delete", file: F, revisions: [] },
        {
          seq: 4n,
          kind: "edit",
          file: null,
          revisions: [{ file: F, revision: { revision: "R4" }, path: P }],
        },
      ],
    } as never);
    assert.deepEqual(
      ledger.log.delivered.map((d) => [d.seq, d.file, d.revision]),
      [
        [3n, F, null],
        [4n, F, "R4"],
      ],
    );
  });
});

describe("where a rejected job ends (INV-8)", () => {
  const records = (disk: ReturnType<typeof newServerDisk>, counter: bigint) => {
    disk.tables.devices.set("A", {
      deviceId: "A",
      lastCounter: counter,
      currentLineage: null,
      lastRequestDigest: null,
    } as never);
  };
  const rejection = { kind: "rejection", code: "nonce-regressed" } as never;
  const answer = { kind: "pull-page" } as never;

  test("a job waiting behind an answered one starts from the records it then finds", () => {
    const { ledger, serverDisk, observer } = rig();
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    observer.requestArrived("c2" as never, null, { kind: "pull" });
    observer.responseSent("c1" as never, answer);
    records(serverDisk, 5n);
    observer.writeLaneIdle();
    observer.responseSent("c2" as never, rejection);
    observer.writeLaneIdle();
    const [recorded] = ledger.log.rejections;
    assert.deepEqual(recorded?.before, recorded?.after);
  });

  test("without the next job's own answer, the records at the end are what count", () => {
    const { ledger, serverDisk, observer } = rig();
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    observer.requestArrived("c2" as never, null, { kind: "pull" });
    observer.responseSent("c1" as never, rejection);
    observer.writeLaneEffect("authenticate");
    records(serverDisk, 9n);
    observer.writeLaneIdle();
    const [recorded] = ledger.log.rejections;
    assert.notDeepEqual(recorded?.before, recorded?.after);
  });

  // Seeds 600 and 700: a retention maintenance pass, run by the harness, removed journal entries
  // while a job that then answered a rejection was waiting or running.
  test("a harness change while the job waits is not the rejected job's change", () => {
    const { ledger, serverDisk, observer } = rig();
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    observer.harnessChanges(() => records(serverDisk, 7n));
    observer.responseSent("c1" as never, rejection);
    observer.writeLaneIdle();
    const [recorded] = ledger.log.rejections;
    assert.deepEqual(recorded?.before, recorded?.after);
  });

  test("a harness change after the rejection was sent is not the rejected job's change", () => {
    const { ledger, serverDisk, observer } = rig();
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    observer.responseSent("c1" as never, rejection);
    observer.harnessChanges(() => records(serverDisk, 7n));
    observer.writeLaneIdle();
    const [recorded] = ledger.log.rejections;
    assert.deepEqual(recorded?.before, recorded?.after);
  });

  test("a harness change to one table is carried though the job already recorded its contact", () => {
    const { ledger, serverDisk, observer } = rig();
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    observer.responseSent("c1" as never, rejection);
    records(serverDisk, 5n);
    observer.harnessChanges(() => {
      serverDisk.tables.operations.set("O9" as never, { operationId: "O9" } as never);
    });
    observer.writeLaneIdle();
    const [recorded] = ledger.log.rejections;
    assert.deepEqual(recorded?.before.operations, recorded?.after.operations);
    assert.notDeepEqual(recorded?.before.deviceRecords, recorded?.after.deviceRecords);
  });

  test("control: the same change made outside harnessChanges is reported", () => {
    const { ledger, serverDisk, observer } = rig();
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    observer.responseSent("c1" as never, rejection);
    records(serverDisk, 7n);
    observer.writeLaneIdle();
    const [recorded] = ledger.log.rejections;
    assert.notDeepEqual(recorded?.before, recorded?.after);
  });

  test("near miss: a change the rejected job made before the harness change is still reported", () => {
    const { ledger, serverDisk, observer } = rig();
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    observer.responseSent("c1" as never, rejection);
    records(serverDisk, 5n);
    observer.harnessChanges(() => records(serverDisk, 7n));
    observer.writeLaneIdle();
    const [recorded] = ledger.log.rejections;
    assert.notDeepEqual(recorded?.before, recorded?.after);
  });

  test("near miss: a change the rejected job made after the harness change is still reported", () => {
    const { ledger, serverDisk, observer } = rig();
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    observer.responseSent("c1" as never, rejection);
    observer.harnessChanges(() => records(serverDisk, 7n));
    records(serverDisk, 9n);
    observer.writeLaneIdle();
    const [recorded] = ledger.log.rejections;
    assert.notDeepEqual(recorded?.before, recorded?.after);
  });

  test("with the next job's own answer, the rejected job ended at its authenticate", () => {
    const { ledger, serverDisk, observer } = rig();
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    observer.requestArrived("c2" as never, null, { kind: "pull" });
    observer.responseSent("c1" as never, rejection);
    observer.writeLaneEffect("authenticate");
    records(serverDisk, 9n);
    observer.responseSent("c2" as never, answer);
    const [recorded] = ledger.log.rejections;
    assert.deepEqual(recorded?.before, recorded?.after);
  });

  test("a request waiting behind the server's startup starts from the records the startup check left", () => {
    const { ledger, serverDisk, observer } = rig();
    observer.serverInput({ kind: "start" });
    observer.writeLaneEffect("disk-check");
    observer.requestArrived("c1" as never, null, { kind: "push" });
    records(serverDisk, 4n);
    observer.writeLaneEffect("commit");
    observer.writeLaneEffect("authenticate");
    observer.responseSent("c1" as never, rejection);
    observer.writeLaneIdle();
    const [recorded] = ledger.log.rejections;
    assert.deepEqual(recorded?.before, recorded?.after);
  });

  test("still reported: a rejected request that changes the records after the startup check", () => {
    const { ledger, serverDisk, observer } = rig();
    observer.serverInput({ kind: "start" });
    observer.requestArrived("c1" as never, null, { kind: "push" });
    records(serverDisk, 4n);
    observer.writeLaneEffect("authenticate");
    records(serverDisk, 5n);
    observer.responseSent("c1" as never, rejection);
    observer.writeLaneIdle();
    const [recorded] = ledger.log.rejections;
    assert.notDeepEqual(recorded?.before, recorded?.after);
  });
});
