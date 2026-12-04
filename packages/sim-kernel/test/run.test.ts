import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceInput } from "@obsidockd/device-core";
import {
  type ContentHash,
  type FileId,
  fileIdFromBytes,
  historyCheckFromBytes,
  type OperationId,
  operationIdFromBytes,
  type RevisionId,
  revisionIdFromBytes,
  sha256ContentHash,
  toSafeCount,
  toSeq,
  utf8Encode,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import type { CommitTransaction, ServerInput } from "@obsidockd/server-core";
import { liveConnectionId, SERVER_NODE } from "#src/network.js";
import {
  runScripted,
  SCRIPTED_CHUNK_SIZE,
  SCRIPTED_VAULT,
  ScriptedRun,
  type ScriptedRunOptions,
  type ScriptedSchedule,
  type ScriptedStep,
} from "#src/run.js";
import { type EffectBody, OFFERS_REFUSED, runUnsynced, scriptedMachine } from "./driver-kit.js";
import {
  EPOCH,
  FILE as fileNumbered,
  OP as opNumbered,
  REV,
  seedBaseline,
  silent,
} from "./review-fixtures.js";

const PATH = "notes/a.md" as VaultPath;
const OTHER = "notes/b.md" as VaultPath;
const C2 = utf8Encode("content two");
const C3 = utf8Encode("content three");
const HASH_C2 = sha256ContentHash(C2);
const EMPTY_HASH = sha256ContentHash(new Uint8Array(0));

const save = (content = C2, device = "A"): ScriptedStep => ({
  kind: "save",
  device,
  path: PATH,
  content,
  derived: "local",
});

const SETTLE: ScriptedStep = { kind: "settle" };

function invariantsOf(result: ReturnType<typeof runScripted>): readonly string[] {
  return result.violations.map((violation) => violation.invariant);
}

test("a schedule with no steps runs the real cores and passes every invariant", () => {
  const result = runScripted({ steps: [] });
  assert.equal(result.status, "passed");
  assert.deepEqual(result.violations, []);
  assert.equal(result.profile, "scripted");
  assert.equal(result.seed, 1);
  assert.equal(result.decisionLog, undefined);
  assert.ok(result.steps > 0, "the machines really started");
});

test("the real machines are the ones a scripted run starts", () => {
  const run = new ScriptedRun();
  run.apply(SETTLE);
  const server = run.driver.stateOf(SERVER_NODE) as { phase: { kind: string } };
  const device = run.driver.stateOf("A") as {
    phase: { kind: string };
    store: { state: { epoch: unknown; coldStart: unknown } } | null;
  };
  // The server holds the run's crypto port, so it finishes startup and serves.
  assert.equal(server.phase.kind, "serving");
  // A device with no stored state reconciles first (FR-065), then syncs with the epoch it began under.
  assert.equal(device.phase.kind, "running");
  assert.notEqual(device.store?.state.epoch, null);
  assert.equal(device.store?.state.coldStart, null);
});

test("both sides get the scripted wiring: a secret, the live connections, the vault, one chunk size", () => {
  const run = new ScriptedRun();
  run.apply(SETTLE);
  const server = run.driver.stateOf(SERVER_NODE) as {
    config: {
      cryptoPort: unknown;
      liveUpdateConnection: (device: string) => string;
      chunkSize: number;
    };
  };
  assert.equal(server.config.cryptoPort, run.cryptoPort);
  assert.equal(server.config.liveUpdateConnection("A"), liveConnectionId("A"));
  assert.equal(server.config.chunkSize, SCRIPTED_CHUNK_SIZE);
  const device = run.driver.stateOf("A") as { settings: { vault: string; chunkSize: number } };
  assert.equal(device.settings.vault, SCRIPTED_VAULT);
  assert.equal(device.settings.chunkSize, SCRIPTED_CHUNK_SIZE);
});

test("a run that defers its devices starts only the server, and a step starts each device", () => {
  const run = new ScriptedRun({ deferDeviceStart: true });
  run.apply(SETTLE);
  assert.equal(run.driver.isUp(SERVER_NODE), true);
  assert.equal(run.driver.isUp("A"), false);
  run.apply({ kind: "start-device", device: "A" });
  assert.equal(run.driver.isUp("A"), true);
  assert.throws(() => run.apply({ kind: "start-device", device: "A" }), /already started/);
  assert.equal(run.schedule().deferDeviceStart, true);
});

test("K1: a run is a pure function of its schedule", () => {
  const schedule: ScriptedSchedule = { seed: 7, steps: [save(), SETTLE] };
  const first = runUnsynced(schedule);
  const second = runUnsynced(schedule);
  assert.equal(first.traceDigest, second.traceDigest);
  assert.equal(first.finalStateDigest, second.finalStateDigest);
  assert.deepEqual(first.violations, second.violations);
});

test("a failed run keeps a decision log that replays to the same result", () => {
  const failed = runUnsynced({ seed: 3, steps: [save(), SETTLE] });
  assert.equal(failed.status, "failed");
  assert.ok(failed.decisionLog, "the failed run wrote its decision log");
  const replay = runUnsynced(failed.decisionLog);
  assert.equal(replay.traceDigest, failed.traceDigest);
  assert.equal(replay.finalStateDigest, failed.finalStateDigest);
  assert.deepEqual(replay.violations, failed.violations);
});

test("every run ends at quiescence, so content no machine synced is caught there", () => {
  const result = runUnsynced({ steps: [save()] });
  assert.deepEqual(invariantsOf(result), ["INV-1", "INV-7"]);
  assert.match(result.violations[0]?.message ?? "", /unbound-local/);
  assert.match(result.violations[1]?.message ?? "", /latest-at-quiescence/);
});

test("mid-run invariants are judged as the run goes, not only at the end", () => {
  const run = new ScriptedRun();
  run.apply(save());
  assert.equal(run.violations.length, 0);
  run.apply({ kind: "evict", device: "A", path: PATH });
  assert.deepEqual(
    run.violations.map((violation) => violation.invariant),
    ["INV-7"],
  );
  assert.match(run.violations[0]?.message ?? "", /unacknowledged-lost/);
});

test("a run stops at a declared violation and skips heal and settle", () => {
  const run = new ScriptedRun();
  run.haltOn("INV-7");
  run.apply(save());
  run.apply({ kind: "evict", device: "A", path: PATH });
  assert.equal(run.halted, true);
  const stepsAtHalt = run.driver.trace.length;
  run.apply(SETTLE);
  const result = run.finish();
  assert.equal(run.driver.trace.length, stepsAtHalt, "nothing ran after the violation");
  assert.deepEqual(invariantsOf(result), ["INV-7"]);
});

test("a declared violation that needs quiescence is still found by heal and settle", () => {
  const run = new ScriptedRun({ deviceMachine: OFFERS_REFUSED });
  run.haltOn("INV-1");
  run.apply(save());
  assert.equal(run.halted, false);
  const result = run.finish();
  assert.deepEqual(invariantsOf(result), ["INV-1", "INV-7"]);
});

test("a schedule's declared violations stop a replay at the same point", () => {
  const run = new ScriptedRun();
  run.haltOn("INV-7");
  run.apply(save());
  run.apply({ kind: "evict", device: "A", path: PATH });
  const replay = runScripted(run.schedule());
  assert.deepEqual(invariantsOf(replay), ["INV-7"]);
  assert.equal(replay.traceDigest, run.finish().traceDigest);
});

test("a crash at a stated boundary takes the node down, and restart brings it back", () => {
  const run = new ScriptedRun();
  run.apply({
    kind: "arm-crash",
    node: SERVER_NODE,
    point: "B1-start-epoch",
    at: { phase: "effect-performed", kind: "load-boot" },
  });
  run.apply({ kind: "settle-until", condition: { kind: "node-down", node: SERVER_NODE } });
  assert.equal(run.driver.isUp(SERVER_NODE), false);
  assert.deepEqual(run.driver.reachedCrashPoints, ["B1-start-epoch"]);
  run.apply({ kind: "restart", node: SERVER_NODE });
  run.apply(SETTLE);
  assert.equal(run.driver.isUp(SERVER_NODE), true);
  assert.deepEqual(run.finish().violations, []);
});

test("the heal phase restarts a node the script left crashed", () => {
  const result = runScripted({ steps: [{ kind: "crash", node: "A" }, SETTLE] });
  assert.deepEqual(result.violations, []);
  const run = new ScriptedRun();
  run.apply({ kind: "crash", node: "B" });
  run.finish();
  assert.equal(run.driver.isUp("B"), true);
});

test("a crash point with no built-in boundary is refused without a stated one", () => {
  const run = new ScriptedRun();
  assert.throws(
    () => run.apply({ kind: "arm-crash", node: "A", point: "D2-recorded" }),
    /needs a stated boundary/,
  );
});

test("an armed crash that never fires fails the run", () => {
  const result = runScripted({
    steps: [{ kind: "arm-crash", node: SERVER_NODE, point: "S2-content-stored" }, SETTLE],
  });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.unfiredScript, ["crash S2-content-stored on server was never reached"]);
});

test("a scripted network fault that never fires fails the run", () => {
  const result = runScripted({
    steps: [{ kind: "network-fault", selector: { kind: "push" }, fault: { kind: "drop" } }, SETTLE],
  });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.unfiredScript, ["drop of push never fired"]);
});

test("a stopped run does not blame the steps it never reached", () => {
  const run = new ScriptedRun();
  run.haltOn("INV-7");
  run.apply({ kind: "arm-crash", node: SERVER_NODE, point: "S2-content-stored" });
  run.apply(save());
  run.apply({ kind: "evict", device: "A", path: PATH });
  assert.deepEqual(run.finish().unfiredScript, []);
});

// What the kernel observes at the doubles, driven by scripted machines.

function runWith(react: {
  device?: (input: DeviceInput) => readonly EffectBody[];
  server?: (input: ServerInput) => readonly EffectBody[];
  options?: ScriptedRunOptions;
}): ScriptedRun {
  const device = scriptedMachine<DeviceInput>(react.device ?? (() => []));
  const server = scriptedMachine<ServerInput>(react.server ?? (() => []));
  return new ScriptedRun({
    devices: ["A"],
    deviceMachine: device.machine,
    serverMachine: server.machine,
    ...react.options,
  });
}

function intentOf(fields: Partial<VaultIntent>): VaultIntent {
  return {
    intentId: toSafeCount(1),
    action: "write",
    started: true,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    path: PATH,
    toPath: null,
    contentHash: null,
    expectedSource: "absent",
    expectedTarget: "absent",
    ...fields,
  };
}

const applying = (intent: VaultIntent) => (input: DeviceInput) =>
  input.kind === "start" ? [{ kind: "vault-apply", intent }] : [];

test("a remove intent that takes a file away is logged as a removal", () => {
  const run = runWith({
    device: applying(intentOf({ action: "remove", expectedSource: HASH_C2 })),
  });
  run.deviceDoubles("A").vault.seedFile(PATH, C2);
  run.apply(SETTLE);
  const [device] = run.truth().devices;
  assert.deepEqual(
    device?.removals.map((removal) => [removal.path, removal.contentHash]),
    [[PATH, HASH_C2]],
  );
  assert.equal(device?.files.length, 0);
});

test("a remove intent that finds nothing to remove logs no removal", () => {
  const run = runWith({
    device: applying(intentOf({ action: "remove", expectedSource: HASH_C2 })),
  });
  run.apply(SETTLE);
  assert.deepEqual(run.truth().devices[0]?.removals, []);
});

test("a move onto a file already holding the same bytes is logged as a removal of the source", () => {
  const run = runWith({
    device: applying(
      intentOf({
        action: "move",
        toPath: OTHER,
        expectedSource: HASH_C2,
        expectedTarget: HASH_C2,
      }),
    ),
  });
  const { vault } = run.deviceDoubles("A");
  vault.seedFile(PATH, C2);
  vault.seedFile(OTHER, C2);
  run.apply(SETTLE);
  const [device] = run.truth().devices;
  assert.deepEqual(
    device?.removals.map((removal) => removal.path),
    [PATH],
    "no journaled change explains folding the source into a file that already held these bytes",
  );
  assert.deepEqual(
    device?.files.map((file) => file.path),
    [OTHER],
    "the source really went",
  );
});

test("a write to a new path that removes its source is not logged as a removal", () => {
  const run = runWith({
    device: applying(
      intentOf({
        toPath: OTHER,
        contentHash: sha256ContentHash(C3),
        expectedSource: HASH_C2,
        expectedTarget: "absent",
      }),
    ),
  });
  const { vault, store } = run.deviceDoubles("A");
  vault.seedFile(PATH, C2);
  store.stage(sha256ContentHash(C3), C3);
  run.apply(SETTLE);
  assert.deepEqual(run.truth().devices[0]?.removals, []);
});

function tornRun(tornPrefix: number): ScriptedRun {
  const run = runWith({
    device: applying(intentOf({ contentHash: HASH_C2, expectedSource: "absent" })),
  });
  run.deviceDoubles("A").store.stage(HASH_C2, C2);
  run.apply({ kind: "arm-crash", node: "A", point: "P2-inside-intent", tornPrefix });
  run.apply(SETTLE);
  return run;
}

test("a torn write leaves its prefix, and the ledger records the prefix as torn", () => {
  const run = tornRun(3);
  const prefix = sha256ContentHash(C2.slice(0, 3));
  assert.equal(run.driver.isUp("A"), false);
  assert.deepEqual(run.driver.reachedCrashPoints, ["P2-inside-intent"]);
  assert.deepEqual(
    run.ledger.log.tornWrites.map((torn) => torn.contentHash),
    [prefix],
  );
  assert.equal(run.truth().devices[0]?.files[0]?.contentHash, prefix);
});

test("a torn write with an empty prefix does not mark the empty file as torn", () => {
  const run = tornRun(0);
  assert.equal(run.driver.isUp("A"), false);
  assert.equal(run.truth().devices[0]?.files[0]?.contentHash, EMPTY_HASH);
  assert.deepEqual(run.ledger.log.tornWrites, []);
});

test("a crash inside a remove still logs the removal when the file really went", () => {
  const run = runWith({
    device: applying(intentOf({ action: "remove", expectedSource: HASH_C2 })),
  });
  run.deviceDoubles("A").vault.seedFile(PATH, C2);
  // The first internal checkpoint passes, so the crash lands after the file has gone.
  run.apply({ kind: "arm-crash", node: "A", point: "P2-inside-intent", insideWrites: 1 });
  run.apply(SETTLE);
  assert.equal(run.driver.isUp("A"), false);
  assert.deepEqual(
    run.truth().devices[0]?.removals.map((removal) => removal.contentHash),
    [HASH_C2],
  );
});

test("a crash inside a remove that happened first logs no removal", () => {
  const run = runWith({
    device: applying(intentOf({ action: "remove", expectedSource: HASH_C2 })),
  });
  run.deviceDoubles("A").vault.seedFile(PATH, C2);
  run.apply({ kind: "arm-crash", node: "A", point: "P2-inside-intent", insideWrites: 0 });
  run.apply(SETTLE);
  assert.equal(run.driver.isUp("A"), false);
  assert.deepEqual(run.truth().devices[0]?.removals, []);
  assert.equal(run.truth().devices[0]?.files.length, 1, "the file is still there");
});

test("a crash inside a chosen occurrence of an effect lets the earlier ones finish", () => {
  let applied = 0;
  const removeBoth = (input: DeviceInput): readonly EffectBody[] => {
    if (input.kind !== "start" && input.kind !== "effect-result") return [];
    applied += 1;
    const path = applied === 1 ? PATH : OTHER;
    return applied > 2
      ? []
      : [
          {
            kind: "vault-apply",
            intent: intentOf({ action: "remove", path, expectedSource: HASH_C2 }),
          },
        ];
  };
  const run = runWith({ device: removeBoth });
  const { vault } = run.deviceDoubles("A");
  vault.seedFile(PATH, C2);
  vault.seedFile(OTHER, C2);
  run.apply({
    kind: "arm-crash",
    node: "A",
    point: "P2-inside-intent",
    at: { phase: "effect-inside", kind: "vault-apply", occurrence: 2 },
  });
  run.apply(SETTLE);
  assert.equal(run.driver.isUp("A"), false);
  assert.deepEqual(run.driver.reachedCrashPoints, ["P2-inside-intent"]);
  assert.deepEqual(
    run.truth().devices[0]?.files.map((file) => file.path),
    [OTHER],
    "the first remove finished and the second crashed before touching its file",
  );
});

const OP = operationIdFromBytes(new Uint8Array(16).fill(1)) as OperationId;
const FILE = fileIdFromBytes(new Uint8Array(16).fill(2));
const REVISION = revisionIdFromBytes(new Uint8Array(16).fill(3)) as RevisionId;
const CHECK = historyCheckFromBytes(new Uint8Array(32).fill(4));

function committingServer(hash: ContentHash) {
  const seq = toSeq(5n);
  const transaction: CommitTransaction = {
    vault: "vault-1",
    expect: { head: toSeq(0n), files: [{ file: FILE, latestRevision: "absent" }] },
    vaultUpdate: {
      nextSeq: toSeq(6n),
      head: seq,
      headCheck: CHECK,
      entryCount: toSafeCount(1),
    },
    entry: {
      vaultId: "vault-1",
      seq,
      kind: "create",
      fileId: null,
      revisions: [REVISION],
      members: [],
      operationId: OP,
      autoMerged: false,
      holdId: null,
      device: null,
      envelope: null,
    },
    revisions: [
      {
        revisionId: REVISION,
        fileId: FILE,
        parents: [],
        contentHash: hash,
        size: 11 as never,
        path: PATH,
        canonicalKey: "notes/a.md" as never,
        state: "live",
        changes: ["content", "path"],
        origin: "device",
        operationId: OP,
        seq,
        fileOrdinal: toSafeCount(1),
        role: "current",
        envelope: null,
      },
    ],
    files: [
      {
        fileId: FILE,
        vaultId: "vault-1",
        path: PATH,
        canonicalKey: "notes/a.md" as never,
        state: "live",
        latestRevision: REVISION,
        latestContentRevision: REVISION,
        latestPathRevision: REVISION,
        conflictCopyOf: null,
        lastAppliedRevision: null,
      },
    ],
    position: { vaultId: "vault-1", seq, check: CHECK },
    operation: {
      vaultId: "vault-1",
      operationId: OP,
      kind: "create",
      target: { kind: "path", path: PATH },
      base: null,
      contentHash: hash,
      outcome: "committed",
      result: { revision: REVISION, file: FILE, currentPath: PATH },
      decidedAtHead: seq,
    },
  };
  let committed = false;
  return (input: ServerInput): readonly EffectBody[] => {
    if (input.kind === "start") {
      return [
        {
          kind: "store-content",
          lane: "write",
          command: {
            vault: "vault-1",
            hash,
            size: C2.length,
            source: { kind: "bytes", bytes: C2 },
          },
        },
      ];
    }
    if (input.kind === "effect-result" && !committed) {
      committed = true;
      return [{ kind: "commit", lane: "write", transaction }];
    }
    return [];
  };
}

test("a durable commit reaches the ledger and the true state, read from the store", () => {
  const run = runWith({ server: committingServer(HASH_C2) });
  run.apply(SETTLE);
  const [commit] = run.ledger.log.commits;
  assert.equal(commit?.seq, 5n);
  assert.equal(commit?.operationId, OP);
  assert.equal(commit?.revisions[0]?.revisionId, REVISION);
  const [decision] = run.ledger.log.decisions;
  assert.equal(decision?.outcome, "committed");
  assert.equal(decision?.operationId, OP);
  const truth = run.truth();
  assert.equal(truth.server.journal[0]?.seq, 5n);
  assert.equal(truth.server.revisions[0]?.contentHash, HASH_C2);
  assert.equal(truth.server.operationRecords[0]?.outcome, "committed");
  assert.equal(truth.server.blobs[0]?.bytesHash, HASH_C2);
  assert.equal(run.head(), 5n);
});

test("a seeded server commit reaches the ledger like any other commit", () => {
  const transaction: CommitTransaction = {
    vault: "vault-1",
    expect: { head: toSeq(0n), files: [] },
    vaultUpdate: {
      nextSeq: toSeq(2n),
      head: toSeq(1n),
      headCheck: CHECK,
      entryCount: toSafeCount(1),
    },
    entry: {
      vaultId: "vault-1",
      seq: toSeq(1n),
      kind: "conflict-note",
      fileId: null,
      revisions: [],
      members: [],
      operationId: OP,
      autoMerged: false,
      holdId: null,
      device: null,
      envelope: null,
    },
    position: { vaultId: "vault-1", seq: toSeq(1n), check: CHECK },
  };
  const run = new ScriptedRun();
  run.seedServerCommit(transaction);
  assert.equal(run.ledger.log.commits.length, 1);
  assert.equal(run.head(), 1n);
  assert.throws(() => run.seedServerCommit(transaction), /seed commit was precondition-failed/);
});

test("a run that never settles fails with no-quiescence instead of hanging", () => {
  const run = runWith({
    device: (input) => {
      if (input.kind === "start" || input.kind === "effect-result") {
        return [{ kind: "report-status", state: "syncing", detail: {} }];
      }
      return [];
    },
    options: { maxStepsPerDrive: 200 },
  });
  const result = run.finish();
  assert.deepEqual(invariantsOf(result), ["no-quiescence"]);
});

test("a user's move into a folder the device's selective sync excludes leaves the synced set", () => {
  const run = new ScriptedRun({});
  run.apply({ kind: "selective-sync", device: "A", excludedFolders: ["archive" as VaultPath] });
  run.apply(save());
  run.apply({ kind: "save", device: "B", path: OTHER, content: C3, derived: "none" });
  run.apply(SETTLE);
  run.apply({ kind: "move", device: "A", fromPath: PATH, toPath: "archive/a.md" as VaultPath });
  run.apply({ kind: "move", device: "B", fromPath: OTHER, toPath: "archive/b.md" as VaultPath });
  assert.deepEqual(
    run.ledger.log.moves.map((move) => [move.device, move.leavesSyncedSet]),
    [
      ["A", true],
      ["B", false],
    ],
    "only A's rules exclude archive/, so only A's move leaves its synced set (FR-045)",
  );
  assert.deepEqual(
    run.ledger.log.moves.map((move) => move.localHash),
    [HASH_C2, null],
    "a move out of the synced set records the content that left, which its delete derives from",
  );
});

const X_FILE = fileNumbered(11);
const Y_FILE = fileNumbered(12);

/** Device A holds X at notes/a.md and Y at notes/b.md, synced with the server, and is down. */
function swapReady(seeded = true): ScriptedRun {
  const run = new ScriptedRun({ devices: ["A"], serverMachine: silent(), deviceMachine: silent() });
  if (seeded) {
    seedBaseline(run, [
      { file: X_FILE, rev: REV(21), op: opNumbered(31), path: PATH, text: "x" },
      { file: Y_FILE, rev: REV(22), op: opNumbered(32), path: OTHER, text: "y" },
    ]);
  }
  run.apply(SETTLE);
  run.apply({ kind: "crash", node: "A" });
  return run;
}

const SWAP: ScriptedStep = {
  kind: "scripted-folder-move",
  device: "A",
  members: [
    { fromPath: PATH, toPath: OTHER },
    { fromPath: OTHER, toPath: PATH },
  ],
};

test("SP-104: a scripted folder move swaps the files, records each member's move as the user's, and queues one folder move", () => {
  const run = swapReady();
  const before = run.ledger.log.moves.length;
  run.apply(SWAP);
  assert.deepEqual(run.localBytes("A", PATH), utf8Encode("y"), "the vault holds the swap");
  assert.deepEqual(run.localBytes("A", OTHER), utf8Encode("x"));
  const moves = run.ledger.log.moves.slice(before);
  assert.deepEqual(
    moves.map((m) => [m.device, m.fromPath, m.toPath, m.leavesSyncedSet]),
    [
      ["A", PATH, `${PATH}.scripted-move-0`, false],
      ["A", OTHER, `${OTHER}.scripted-move-1`, false],
      ["A", `${PATH}.scripted-move-0`, OTHER, false],
      ["A", `${OTHER}.scripted-move-1`, PATH, false],
    ],
    "each member passes through a name of its own, so neither is taken for the other",
  );
  const logical = (file: FileId) => run.ledger.identity.linkOf(file);
  assert.notEqual(logical(X_FILE), null);
  assert.equal(moves[2]?.logical, logical(X_FILE), "X's own move ends at notes/b.md");
  assert.equal(moves[3]?.logical, logical(Y_FILE), "Y's own move ends at notes/a.md");
  const store = run.deviceDoubles("A").store.load();
  assert.ok(!("kind" in store));
  const [item, ...rest] = store.queue;
  assert.deepEqual(rest, [], "one operation");
  assert.deepEqual(
    item === undefined
      ? null
      : [item.kind, item.status, item.position, item.base, item.contentHash, item.target],
    [
      "folder-move",
      "recorded",
      0,
      null,
      null,
      {
        kind: "members",
        members: [
          {
            target: { kind: "file", file: X_FILE },
            base: { revision: REV(21), epoch: EPOCH },
            toPath: OTHER,
            derivedFromPath: PATH,
          },
          {
            target: { kind: "file", file: Y_FILE },
            base: { revision: REV(22), epoch: EPOCH },
            toPath: PATH,
            derivedFromPath: OTHER,
          },
        ],
      },
    ],
  );
  const bound = new Map(store.bindings.map((b) => [b.fileId, [b.path, b.canonicalKey]]));
  assert.deepEqual(
    [bound.get(X_FILE), bound.get(Y_FILE)],
    [
      [OTHER, run.paths.canonicalKey(OTHER)],
      [PATH, run.paths.canonicalKey(PATH)],
    ],
    "each binding is at its member's target, as recording a folder rename leaves it",
  );
});

test("SP-104: each scripted folder move gets its own operation ID, after the queue it joins", () => {
  const run = swapReady();
  run.apply(SWAP);
  run.apply(SWAP);
  const store = run.deviceDoubles("A").store.load();
  assert.ok(!("kind" in store));
  assert.deepEqual(
    store.queue.map((q) => q.position),
    [0, 1],
  );
  assert.equal(new Set(store.queue.map((q) => q.operationId)).size, 2);
  assert.deepEqual(run.localBytes("A", PATH), utf8Encode("x"), "the second swap undoes the first");
});

test("SP-104: a scripted folder move is refused while the device is up, without a store, from a path with no synced file, or onto another file", () => {
  const up = swapReady();
  up.apply({ kind: "restart", node: "A" });
  assert.throws(() => up.apply(SWAP), /must be down/);
  assert.throws(() => swapReady(false).apply(SWAP), /has lost its store/);
  const run = swapReady();
  assert.throws(
    () =>
      run.apply({
        kind: "scripted-folder-move",
        device: "A",
        members: [{ fromPath: "notes/none.md" as VaultPath, toPath: "notes/c.md" as VaultPath }],
      }),
    /no synced file at notes\/none.md/,
  );
  assert.throws(
    () =>
      run.apply({
        kind: "scripted-folder-move",
        device: "A",
        members: [{ fromPath: PATH, toPath: OTHER }],
      }),
    /notes\/b.md is occupied/,
  );
  assert.deepEqual(run.localBytes("A", PATH), utf8Encode("x"), "a refused step changes nothing");
});

test("the heal phase returns the user to an app left suspended, so the device catches up", () => {
  const schedule: ScriptedSchedule = {
    steps: [
      SETTLE,
      { kind: "app-state", device: "B", state: "suspended" },
      // B misses the hint, and while suspended its periodic pull only waits for the resume.
      { kind: "hint-channel", device: "B", state: "down" },
      save(),
      { kind: "advance", ms: 5_000 },
    ],
  };
  const run = new ScriptedRun({ quiescenceStepCap: 5_000 });
  for (const step of schedule.steps) run.apply(step);
  const result = run.finish();
  assert.deepEqual(result.violations, []);
  const state = run.driver.stateOf("B") as { work: { suspended: boolean } };
  assert.equal(state.work.suspended, false, "heal gave B resumed and returned-to-app");
  assert.ok(run.localPaths("B").includes(PATH), "B pulled the file A saved");
  // Heal runs again on replay, so the schedule repeats the run exactly.
  const replay = runScripted(run.schedule());
  assert.equal(replay.traceDigest, result.traceDigest);
  assert.equal(replay.finalStateDigest, result.finalStateDigest);
});
