import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type DeviceId,
  type FileId,
  sha256ContentHash,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { SERVER_NODE } from "#src/network.js";
import { IMPLEMENTED_PROFILES, profileSpec } from "#src/profiles.js";
import { labelDecision } from "#src/replay.js";
import { ScriptedRun, type ScriptedStep } from "#src/run.js";
import { runSeedOnce } from "#src/run-seed.js";
import {
  DISK_BATCH_MAX,
  DISK_BATCH_MIN,
  DISK_BATCH_PATHS,
  generateWorkload,
  isRecoveryAction,
  isUserAction,
  RECOVERY_ACTION_KINDS,
  RECOVERY_ACTIONS_DEFAULT,
  type RecoveryActionKind,
  resolveAction,
  WORKLOAD_OUTSIDE_FOLDERS,
  WORKLOAD_PATHS,
  type WorkloadAction,
  type WorkloadView,
} from "#src/workload.js";

/**
 * T208: the workload's recovery actions. Whole-vault restores, undos, undo point deletes, web and API
 * changes and app suspension were already drawn by every profile (T185, `workload.test.ts`); this
 * file covers the actions T208 adds, which stay off unless a caller asks for them: creates at paths
 * outside the synced set, held-item and missing-item choices, and disk-change batches the delete
 * guard may hold.
 */

const path = (text: string): VaultPath => text as VaultPath;

function fakeView(state: {
  local?: Record<string, Record<string, string>>;
  down?: readonly string[];
  held?: Record<string, readonly string[]>;
  missing?: Record<string, readonly string[]>;
}): WorkloadView {
  const local = state.local ?? {};
  return {
    isUp: (node) => !(state.down ?? []).includes(node),
    localFiles: (device) => Object.keys(local[device] ?? {}) as VaultPath[],
    localBytes: (device, at) => {
      const value = local[device]?.[at];
      return value === undefined ? null : utf8Encode(value);
    },
    serverFiles: () => [],
    head: () => toSeq(0n),
    openHolds: () => [],
    undoPoints: () => [],
    diskFindings: () => [],
    ownerPrompts: () => [],
    heldItems: (device) => (state.held?.[device] ?? []) as VaultPath[],
    missingItems: (device) => (state.missing?.[device] ?? []) as FileId[],
  };
}

function action(kind: RecoveryActionKind, fields: Partial<WorkloadAction> = {}): WorkloadAction {
  return {
    index: 0,
    atMs: 0,
    kind,
    device: kind === "disk-change-batch" ? null : ("A" as DeviceId),
    path: path("notes/a.md"),
    toPath: path("notes/a.md"),
    folder: path("notes"),
    toFolder: path("notes"),
    pick: 0,
    variant: 500,
    durationMs: 0,
    line: "A recovery 0 alpha",
    ...fields,
  };
}

const withoutIndex = (actions: readonly WorkloadAction[]) =>
  actions.map(({ index: _index, ...rest }) => rest);

test("recovery actions are off by default, so no profile's workload draws them", () => {
  for (const profile of IMPLEMENTED_PROFILES) {
    const seed = IMPLEMENTED_PROFILES.indexOf(profile);
    const workload = generateWorkload(seed, { profile });
    assert.ok(
      workload.actions.every((entry) => !isRecoveryAction(entry.kind)),
      `${profile} draws no recovery action`,
    );
  }
});

test("asking for recovery actions adds them and changes none of the other actions", () => {
  for (const seed of [0, 4, 7, 16]) {
    const plain = generateWorkload(seed);
    const more = generateWorkload(seed, { recovery: {} });
    const recovery = more.actions.filter((entry) => isRecoveryAction(entry.kind));
    assert.equal(recovery.length, RECOVERY_ACTIONS_DEFAULT);
    assert.deepEqual(
      withoutIndex(more.actions.filter((entry) => !isRecoveryAction(entry.kind))),
      withoutIndex(plain.actions),
    );
    assert.deepEqual(more.userActions, plain.userActions, "recovery actions are not user actions");
    assert.ok(recovery.every((entry) => !isUserAction(entry.kind)));
    const end = Math.max(...plain.actions.map((entry) => entry.atMs));
    assert.ok(recovery.every((entry) => entry.atMs >= 0 && entry.atMs <= end));
    // Ordered by time, and every line is still unique.
    const times = more.actions.map((entry) => entry.atMs);
    assert.deepEqual(
      times,
      [...times].sort((a, b) => a - b),
    );
    const lines = new Set(more.actions.map((entry) => entry.line));
    assert.ok(recovery.every((entry) => !plain.actions.some((other) => other.line === entry.line)));
    assert.equal(new Set(recovery.map((entry) => entry.line)).size, recovery.length);
    assert.ok(lines.size > recovery.length);
  }
});

test("recovery actions are a pure function of the seed, drawn by their weights", () => {
  const options = { recovery: { actions: 200, weights: { "missing-choice": 0 } } };
  const first = generateWorkload(3, options);
  assert.deepEqual(first, generateWorkload(3, options));
  const kinds = first.actions.filter((entry) => isRecoveryAction(entry.kind));
  assert.equal(kinds.length, 200);
  const seen = new Set(kinds.map((entry) => entry.kind));
  assert.ok(!seen.has("missing-choice"), "a kind with weight 0 is never drawn");
  for (const kind of RECOVERY_ACTION_KINDS.filter((k) => k !== "missing-choice")) {
    assert.ok(seen.has(kind), `${kind} is drawn`);
  }
  for (const entry of kinds) {
    if (entry.kind === "disk-change-batch") assert.equal(entry.device, null);
    else assert.ok(entry.device !== null, `${entry.kind} is aimed at a device`);
  }
  assert.equal(
    generateWorkload(3, { recovery: { actions: 0 } }).actions.length,
    generateWorkload(3).actions.length,
  );
});

test("a create outside the synced set is saved under a folder only the server excludes", () => {
  const steps = resolveAction(action("create-outside"), fakeView({}));
  assert.equal(steps.length, 1);
  const [step] = steps as [ScriptedStep];
  assert.equal(step.kind, "save");
  if (step.kind !== "save") return;
  assert.equal(step.path, `${WORKLOAD_OUTSIDE_FOLDERS[0]}/a.md`);
  assert.equal(step.derived, "none");
  assert.ok(!(WORKLOAD_PATHS as readonly string[]).includes(step.path));
  // An existing file there is edited, continuing its content; a device that is down saves too.
  const again = resolveAction(
    action("create-outside"),
    fakeView({ local: { A: { ".trash/a.md": "old\n" } }, down: ["A"] }),
  );
  assert.equal(again[0]?.kind === "save" ? again[0].derived : null, "local");
});

test("a held-item choice names an item the device reports, or every held item", () => {
  const view = fakeView({ held: { A: ["z.md", "b.md"] } });
  const one = resolveAction(action("held-choice", { variant: 500, pick: 0 }), view);
  assert.deepEqual(one, [
    {
      kind: "user-choice",
      device: "A",
      choice: { item: "held", path: "b.md", choice: "remove-local-copy" },
    },
  ]);
  const all = resolveAction(action("held-choice", { variant: 100 }), view);
  assert.deepEqual(all, [
    { kind: "user-choice", device: "A", choice: { item: "all-held", choice: "remove-local-copy" } },
  ]);
  const keep = resolveAction(action("held-choice", { variant: 900, pick: 1 }), view);
  assert.deepEqual(keep, [
    { kind: "user-choice", device: "A", choice: { item: "held", path: "z.md", choice: "keep" } },
  ]);
  assert.deepEqual(resolveAction(action("held-choice"), fakeView({})), [], "no held item");
  assert.deepEqual(
    resolveAction(action("held-choice"), fakeView({ held: { A: ["b.md"] }, down: ["A"] })),
    [],
    "a device that is down answers nothing",
  );
});

test("a missing-item choice downloads again or keeps an item the device reports", () => {
  const view = fakeView({ missing: { A: ["F2", "F1"] } });
  assert.deepEqual(resolveAction(action("missing-choice", { variant: 100, pick: 0 }), view), [
    {
      kind: "user-choice",
      device: "A",
      choice: { item: "missing", file: "F1", choice: "download-again" },
    },
  ]);
  assert.deepEqual(resolveAction(action("missing-choice", { variant: 900, pick: 1 }), view), [
    { kind: "user-choice", device: "A", choice: { item: "missing", file: "F2", choice: "keep" } },
  ]);
  assert.deepEqual(resolveAction(action("missing-choice"), fakeView({})), []);
});

test("a disk-change batch writes 3 to 12 plain files while the server is down, then restarts it", () => {
  const sizes = new Set<number>();
  for (let variant = 0; variant < 20; variant++) {
    const steps = resolveAction(action("disk-change-batch", { variant, pick: 13 }), fakeView({}));
    const writes = steps.filter((step) => step.kind === "seed");
    sizes.add(writes.length);
    assert.equal(steps[0]?.kind, "crash");
    assert.deepEqual(steps.at(-1), { kind: "restart", node: SERVER_NODE });
    const paths = writes.map((step) => (step.kind === "seed" ? step.args[1] : null));
    assert.equal(new Set(paths).size, paths.length, "each file once");
    assert.equal(paths[0], DISK_BATCH_PATHS[13 % DISK_BATCH_PATHS.length]);
  }
  assert.equal(Math.min(...sizes), DISK_BATCH_MIN);
  assert.equal(Math.max(...sizes), DISK_BATCH_MAX);
  assert.deepEqual(
    resolveAction(action("disk-change-batch"), fakeView({ down: [SERVER_NODE] })),
    [],
  );
});

test("the restore, undo, undo point, web, API and suspension actions are still drawn by every profile", () => {
  for (const profile of IMPLEMENTED_PROFILES) {
    const weights = profileSpec(profile).chaosWeights;
    for (const kind of [
      "owner-restore-vault",
      "owner-undo-vault-restore",
      "owner-delete-undo-point",
      "web-change",
    ] as const) {
      assert.ok(weights[kind] > 0, `${profile} draws ${kind}`);
    }
  }
  const kinds = new Set(generateWorkload(0).actions.map((entry) => entry.kind));
  assert.ok(kinds.has("suspend") && kinds.has("resume"));
});

/** A file A created, then deleted while B was down; B pairs again and its reconcile holds it. */
function heldOnB(): ScriptedRun {
  const run = new ScriptedRun({ twin: false });
  run.apply({ kind: "settle" });
  run.apply({
    kind: "save",
    device: "A",
    path: path("notes/f.md"),
    content: utf8Encode("one\n"),
    derived: "none",
  });
  run.apply({ kind: "settle" });
  run.apply({ kind: "crash", node: "B" });
  run.apply({ kind: "delete", device: "A", path: path("notes/f.md") });
  run.apply({ kind: "settle" });
  run.apply({ kind: "pair-again", device: "B" });
  run.apply({ kind: "restart", node: "B" });
  run.apply({ kind: "settle" });
  return run;
}

function itemsOf(run: ScriptedRun, device: string) {
  return run.truth().devices.find((entry) => entry.device === device)?.items ?? [];
}

test("FR-134: the user's remove-local-copy choice is on the record and removes the held copy", () => {
  const run = heldOnB();
  const held = itemsOf(run, "B").find((item) => item.kind === "held");
  assert.ok(held !== undefined, "B holds the file the server deleted");
  const step: ScriptedStep = {
    kind: "user-choice",
    device: "B",
    choice: { item: "held", path: held.path, choice: "remove-local-copy" },
  };
  assert.equal(
    labelDecision(step),
    "the user on B chooses remove-local-copy for the held item at notes/f.md",
  );
  run.apply(step);
  run.apply({ kind: "settle" });
  assert.deepEqual(
    run.ledger.log.removeChoices.map((choice) => [choice.device, choice.path, choice.contentHash]),
    [["B", "notes/f.md", sha256ContentHash(utf8Encode("one\n"))]],
  );
  assert.deepEqual(itemsOf(run, "B"), []);
  assert.equal(run.localBytes("B", path("notes/f.md")), null, "the held copy is gone");
  const result = run.finish();
  assert.deepEqual(result.violations, []);
});

test("FR-119: the user's download-again choice is on the record and fetches the missing file", () => {
  const run = new ScriptedRun({ twin: false });
  run.apply({ kind: "settle" });
  run.apply({
    kind: "save",
    device: "A",
    path: path("notes/f.md"),
    content: utf8Encode("one\n"),
    derived: "none",
  });
  run.apply({ kind: "settle" });
  run.apply({ kind: "crash", node: "B" });
  run.apply({ kind: "evict", device: "B", path: path("notes/f.md") });
  run.apply({ kind: "restart", node: "B" });
  run.apply({ kind: "settle" });
  const missing = itemsOf(run, "B").find((item) => item.kind === "missing");
  assert.ok(missing !== undefined && missing.file !== null, "B misses the evicted file");
  run.apply({
    kind: "user-choice",
    device: "B",
    choice: { item: "missing", file: missing.file, choice: "download-again" },
  });
  run.apply({ kind: "settle" });
  assert.deepEqual(
    run.ledger.log.downloadChoices.map((choice) => [choice.device, choice.file]),
    [["B", missing.file]],
  );
  assert.deepEqual(itemsOf(run, "B"), []);
  assert.ok(run.localBytes("B", path("notes/f.md")) !== null, "the file is back");
  assert.deepEqual(run.finish().violations, []);
});

test("a user choice is refused while the device is down", () => {
  const run = new ScriptedRun({ twin: false });
  run.apply({ kind: "settle" });
  run.apply({ kind: "crash", node: "B" });
  assert.throws(() =>
    run.apply({ kind: "user-choice", device: "B", choice: { item: "all-held", choice: "keep" } }),
  );
});

test("FR-132: a random run with recovery actions holds a large disk-change batch and passes", () => {
  // Seed 0 draws a disk-change batch above the guard's limit within its first 10 actions.
  const { run, report } = runSeedOnce(
    { seed: 0, profile: "mixed" },
    { maxActions: 10, recovery: { actions: 20, weights: { "disk-change-batch": 6 } } },
  );
  const writes = run
    .schedule()
    .steps.filter((step) => step.kind === "seed" && step.method === "userWrite");
  assert.ok(writes.length > DISK_BATCH_MIN, "the batch's writes were applied");
  const held = [...run.serverTables().findings.values()].filter((f) => f.state === "held");
  assert.ok(held.length > 8, "the guard held a batch above its limit");
  assert.equal(report.actionsApplied, 10);
  assert.deepEqual(report.result.violations, []);
});
