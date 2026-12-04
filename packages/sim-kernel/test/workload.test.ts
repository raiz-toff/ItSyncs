import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type DeviceId,
  INT63_MAX,
  type RevisionId,
  type Seq,
  sha256ContentHash,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { OwnerActionKind } from "@obsidockd/server-core";
import { withAmbientGuard } from "#src/ambient-guard.js";
import { FAULT_IDS, type FaultRegistration, FaultRegistry } from "#src/faults/registry.js";
import { SERVER_NODE } from "#src/network.js";
import {
  CHAOS_ACTION_KINDS,
  type FaultFactory,
  HIGH_SEQUENCE_HEAD,
  IMPLEMENTED_PROFILES,
  isImplementedProfile,
  kernelFaultCatalogue,
  ProfileNotImplementedError,
  planProfile,
  profileFaultSetup,
  profileForSeed,
  profileSpec,
  RANDOM_RUN_DEVICES,
} from "#src/profiles.js";
import { RandomStreams } from "#src/rng.js";
import { SCRIPTED_VAULT, ScriptedRun } from "#src/run.js";
import {
  FOLLOW_UP_KINDS,
  generateWorkload,
  isUserAction,
  resolveAction,
  type ServerFileView,
  USER_ACTION_KINDS,
  USER_ACTIONS_PER_DEVICE,
  WORKLOAD_FOLDERS,
  WORKLOAD_PATHS,
  type WorkloadAction,
  type WorkloadView,
} from "#src/workload.js";

/** The first `count` seeds whose profile exists. */
function implementedSeeds(count: number): number[] {
  const seeds: number[] = [];
  for (let seed = 0; seeds.length < count; seed++) {
    if (seed % 10 !== 9) seeds.push(seed);
  }
  return seeds;
}

function path(text: string): VaultPath {
  return text as VaultPath;
}

/** A view over plain data, for resolving actions without a run. */
function fakeView(state: {
  local?: Record<string, Record<string, string>>;
  down?: readonly string[];
  server?: readonly ServerFileView[];
  head?: bigint;
  holds?: readonly string[];
  undoPoints?: readonly string[];
  findings?: readonly string[];
  prompts?: readonly OwnerActionKind[];
}): WorkloadView {
  const local = state.local ?? {};
  return {
    isUp: (node) => !(state.down ?? []).includes(node),
    localFiles: (device) => Object.keys(local[device] ?? {}) as VaultPath[],
    localBytes: (device, at) => {
      const text = local[device]?.[at];
      return text === undefined ? null : utf8Encode(text);
    },
    serverFiles: () => state.server ?? [],
    head: () => toSeq(state.head ?? 0n),
    openHolds: () => state.holds ?? [],
    undoPoints: () => state.undoPoints ?? [],
    diskFindings: () => (state.findings ?? []) as VaultPath[],
    ownerPrompts: () => state.prompts ?? [],
  };
}

function action(fields: Partial<WorkloadAction> & Pick<WorkloadAction, "kind">): WorkloadAction {
  return {
    index: 0,
    atMs: 0,
    device: "A",
    path: path("notes/a.md"),
    toPath: path("notes/b.md"),
    folder: path("notes"),
    toFolder: path("daily"),
    pick: 0,
    variant: 500,
    durationMs: 1000,
    line: "A 0 alpha",
    ...fields,
  };
}

// Profiles.

test("seed % 10 picks the profile, and seeds ending in 9 run mixed-version", () => {
  const expected = [
    "mixed",
    "mixed",
    "mixed",
    "mixed",
    "crash-heavy",
    "crash-heavy",
    "recovery",
    "restore",
    "high-sequence",
    "mixed-version",
  ];
  for (let seed = 0; seed < 100; seed++) {
    assert.equal(profileForSeed(seed), expected[seed % 10], `seed ${seed}`);
  }
  assert.equal(profileForSeed(4_294_967_295), "crash-heavy");
  assert.equal(profileForSeed(4_294_967_288), "high-sequence");
  assert.throws(() => profileForSeed(-1), RangeError);
  assert.throws(() => profileForSeed(2 ** 32), RangeError);
  assert.deepEqual(IMPLEMENTED_PROFILES, [
    "mixed",
    "crash-heavy",
    "recovery",
    "restore",
    "high-sequence",
    "mixed-version",
  ]);
  assert.equal(isImplementedProfile("mixed-version"), true);
  assert.equal(isImplementedProfile("scripted"), false);
});

test("a seed ending in 9 is planned and generated as mixed-version, and an unknown profile throws", () => {
  for (const seed of [9, 19, 1239]) {
    assert.equal(planProfile(seed).profile, "mixed-version");
    assert.equal(generateWorkload(seed).plan.profile, "mixed-version");
  }
  assert.equal(planProfile(0, "mixed-version").profile, "mixed-version");
  assert.throws(() => profileSpec("scripted"), ProfileNotImplementedError);
});

test("a caller may plan a seed under another profile, as replay does", () => {
  assert.equal(planProfile(0, "restore").profile, "restore");
  assert.equal(generateWorkload(0, { profile: "crash-heavy" }).plan.profile, "crash-heavy");
});

test("every run has the 3 devices A, B and C", () => {
  for (const seed of implementedSeeds(20)) {
    assert.deepEqual(planProfile(seed).devices, ["A", "B", "C"]);
  }
  assert.deepEqual(RANDOM_RUN_DEVICES, ["A", "B", "C"]);
});

test("each profile enables only registered fault IDs, with its emphasis", () => {
  const ids = new Set<string>(FAULT_IDS);
  for (const profile of IMPLEMENTED_PROFILES) {
    for (const fault of profileSpec(profile).faults) assert.ok(ids.has(fault.id), fault.id);
  }
  const enabled = (seed: number) => planProfile(seed).faults.map((fault) => fault.id);
  for (const id of [
    "message-loss",
    "message-duplicate",
    "message-reorder",
    "message-delay",
    "partition",
  ]) {
    assert.ok(enabled(0).includes(id), `mixed enables ${id}`);
  }
  assert.ok(enabled(4).includes("server-crash") && enabled(4).includes("device-crash"));
  assert.ok(enabled(6).includes("device-state-loss") && enabled(6).includes("device-clone"));
  for (const id of ["restore-older-journal", "rebuild-journal", "secret-loss"]) {
    assert.ok(enabled(7).includes(id), `restore enables ${id}`);
  }
});

test("half of the restore seeds enable restart-gap-collide", () => {
  const restoreSeeds = Array.from({ length: 40 }, (_, round) => round * 10 + 7);
  const colliding = restoreSeeds.filter((seed) =>
    planProfile(seed).faults.some((fault) => fault.id === "restart-gap-collide"),
  );
  assert.equal(colliding.length, 20);
  assert.ok(colliding.includes(17) && !colliding.includes(7));
  for (const seed of implementedSeeds(60).filter((s) => s % 10 !== 7)) {
    assert.ok(!planProfile(seed).faults.some((fault) => fault.id === "restart-gap-collide"));
  }
});

test("high-sequence seeds start at 2^53 - 3, and some near 2^63, which must exhaust", () => {
  const seeds = Array.from({ length: 40 }, (_, round) => round * 10 + 8);
  let nearLimit = 0;
  for (const seed of seeds) {
    const plan = planProfile(seed);
    assert.equal(plan.startSequence.kind, "head");
    if (plan.startSequence.kind !== "head") continue;
    if (plan.expectsSequenceExhausted) {
      nearLimit++;
      const headroom = INT63_MAX - plan.startSequence.head;
      assert.ok(headroom >= 16n && headroom <= 31n, `seed ${seed} headroom ${headroom}`);
    } else {
      assert.equal(plan.startSequence.head, HIGH_SEQUENCE_HEAD);
      assert.equal(HIGH_SEQUENCE_HEAD, 9_007_199_254_740_989n);
    }
  }
  assert.equal(nearLimit, 10);
  for (const seed of implementedSeeds(40).filter((s) => s % 10 !== 8)) {
    assert.deepEqual(planProfile(seed).startSequence, { kind: "origin" });
    assert.equal(planProfile(seed).expectsSequenceExhausted, false);
  }
});

// Fault setup.

test("a fault the catalogue lacks is reported unavailable, and the profile still runs", () => {
  const plan = planProfile(7);
  const { setup, unavailable } = profileFaultSetup(plan);
  assert.deepEqual(unavailable, ["restore-older-journal", "rebuild-journal", "secret-loss"]);
  // Enabled in registration order, which is the catalogue's.
  assert.deepEqual(setup.enabled, ["message-loss", "server-crash"]);
  // Every catalogue type is registered, in FAULT_IDS order, and the registry accepts the setup.
  assert.deepEqual(
    setup.registrations.map((registration) => registration.id),
    [...kernelFaultCatalogue().keys()],
  );
  const registry = new FaultRegistry(new RandomStreams(7), setup);
  assert.deepEqual(registry.enabledIds(), ["message-loss", "server-crash"]);
});

test("a fault becomes enabled as soon as its factory joins the catalogue", () => {
  const installed: string[] = [];
  const stub =
    (id: string): FaultFactory =>
    (): FaultRegistration => ({ id, install: () => installed.push(id) });
  const catalogue = kernelFaultCatalogue([
    ["restore-older-journal", stub("restore-older-journal")],
    ["restart-gap-collide", stub("restart-gap-collide")],
  ]);
  const { setup, unavailable } = profileFaultSetup(planProfile(17), catalogue);
  assert.deepEqual(unavailable, ["rebuild-journal", "secret-loss"]);
  assert.ok(setup.enabled?.includes("restore-older-journal"));
  assert.ok(setup.enabled?.includes("restart-gap-collide"));
  // A catalogue entry must build the type it is filed under.
  const wrong = kernelFaultCatalogue([["secret-loss", stub("rebuild-journal")]]);
  assert.throws(() => profileFaultSetup(planProfile(7), wrong), RangeError);
});

test("crash-heavy builds its crash faults with higher odds than mixed", () => {
  const seen = new Map<string, unknown>();
  const recording = kernelFaultCatalogue(
    ["server-crash", "device-crash"].map((id) => [
      id,
      (options?: object): FaultRegistration => {
        seen.set(id, options);
        return { id, install: () => {} };
      },
    ]),
  );
  profileFaultSetup(planProfile(4), recording);
  assert.deepEqual(seen.get("server-crash"), { odds: { numerator: 1, denominator: 100 } });
  assert.deepEqual(seen.get("device-crash"), { odds: { numerator: 1, denominator: 100 } });
  profileFaultSetup(planProfile(0), recording);
  assert.equal(seen.get("server-crash"), undefined);
});

// Generation.

test("a workload is a pure function of its seed, with no ambient randomness or time", () => {
  for (const seed of [0, 4, 6, 7, 8, 123_456, 4_294_967_288]) {
    const first = withAmbientGuard(() => generateWorkload(seed));
    const second = withAmbientGuard(() => generateWorkload(seed));
    assert.deepEqual(first, second);
    // The run's own `workload` stream draws the same as a fresh one.
    const streams = new RandomStreams(seed);
    streams.register("scheduler");
    const random = streams.register("workload");
    assert.deepEqual(generateWorkload(seed, { random }), first);
  }
  assert.notDeepEqual(generateWorkload(0).actions, generateWorkload(10).actions);
});

test("each device has about 60 user actions, over the shared paths", () => {
  for (const seed of implementedSeeds(40)) {
    const workload = generateWorkload(seed);
    for (const device of ["A", "B", "C"]) {
      const count = workload.actions.filter(
        (a) => a.device === device && isUserAction(a.kind),
      ).length;
      assert.equal(count, workload.userActions[device]);
      assert.ok(count >= USER_ACTIONS_PER_DEVICE.min && count <= USER_ACTIONS_PER_DEVICE.max);
    }
    for (const a of workload.actions) {
      assert.ok(WORKLOAD_PATHS.includes(a.path) && WORKLOAD_PATHS.includes(a.toPath));
      assert.ok(WORKLOAD_FOLDERS.includes(a.folder) && WORKLOAD_FOLDERS.includes(a.toFolder));
      assert.ok(Number.isInteger(a.variant) && a.variant >= 0 && a.variant < 1000);
    }
  }
});

test("devices contend: several paths are written by every device in one run", () => {
  for (const seed of implementedSeeds(30)) {
    const writers = new Map<string, Set<DeviceId>>();
    for (const a of generateWorkload(seed).actions) {
      if (a.device === null || !["create", "edit", "delete", "rename"].includes(a.kind)) continue;
      const set = writers.get(a.path) ?? new Set();
      set.add(a.device);
      writers.set(a.path, set);
    }
    const contended = [...writers.values()].filter((set) => set.size === 3).length;
    assert.ok(contended >= 3, `seed ${seed}: only ${contended} paths contended by all devices`);
  }
});

test("actions are ordered by virtual time, and each lasting action ends after it starts", () => {
  for (const seed of implementedSeeds(20)) {
    const { actions } = generateWorkload(seed);
    actions.forEach((a, index) => {
      assert.equal(a.index, index);
      if (index > 0) assert.ok((actions[index - 1] as WorkloadAction).atMs <= a.atMs);
    });
    const starts = new Map([
      ["offline-end", "offline"],
      ["resume", "suspend"],
      ["selective-sync-end", "selective-sync"],
      ["connection-return", "live-connection-drop"],
    ]);
    for (const a of actions) {
      const start = starts.get(a.kind);
      if (start === undefined) continue;
      const opener = actions.find(
        (b) => b.kind === start && b.line === a.line && b.atMs + b.durationMs === a.atMs,
      );
      assert.ok(opener !== undefined, `seed ${seed}: ${a.kind} at ${a.atMs} has no start`);
      assert.ok(opener.index < a.index);
    }
    const known = new Set<string>([
      ...USER_ACTION_KINDS,
      ...CHAOS_ACTION_KINDS,
      ...FOLLOW_UP_KINDS,
    ]);
    assert.ok(actions.every((a) => known.has(a.kind)));
  }
});

test("each profile draws its own chaos, and never a kind it gives no weight", () => {
  const counts = (profile: (typeof IMPLEMENTED_PROFILES)[number], kind: string): number => {
    let total = 0;
    for (let round = 0; round < 10; round++) {
      const seed =
        round * 10 +
        {
          mixed: 0,
          "crash-heavy": 4,
          recovery: 6,
          restore: 7,
          "high-sequence": 8,
          "mixed-version": 9,
        }[profile];
      total += generateWorkload(seed).actions.filter((a) => a.kind === kind).length;
    }
    return total;
  };
  for (const profile of IMPLEMENTED_PROFILES) {
    const weights = profileSpec(profile).chaosWeights;
    for (const kind of CHAOS_ACTION_KINDS) {
      if (weights[kind] === 0 && kind !== "retention-advance") {
        assert.equal(counts(profile, kind), 0, `${profile} draws ${kind}`);
      }
    }
  }
  assert.ok(counts("crash-heavy", "crash-node") > 3 * counts("mixed", "crash-node"));
  assert.ok(counts("recovery", "wipe-device") > 0);
  assert.ok(counts("recovery", "forged-request") > 0);
  assert.ok(counts("recovery", "past-retention-device") > 0);
  assert.ok(counts("restore", "rollback-server") > 0);
  assert.equal(counts("mixed", "rollback-server"), 0);
  for (const profile of IMPLEMENTED_PROFILES) assert.ok(counts(profile, "web-change") > 0);
});

// Resolution.

test("user actions resolve against what the device's vault really holds", () => {
  const empty = fakeView({});
  const edit = action({ kind: "edit", variant: 500 });
  assert.deepEqual(resolveAction(edit, empty), [
    {
      kind: "save",
      device: "A",
      path: "notes/a.md",
      content: utf8Encode("# notes/a.md\nA 0 alpha\n"),
      derived: "none",
    },
  ]);
  assert.deepEqual(resolveAction(action({ kind: "delete" }), empty), []);
  assert.deepEqual(resolveAction(action({ kind: "rename" }), empty), []);
  assert.deepEqual(resolveAction(action({ kind: "folder-move" }), empty), []);
  assert.deepEqual(resolveAction(action({ kind: "evict" }), empty), []);

  const held = fakeView({ local: { A: { "daily/b.md": "x\ny\n" } } });
  // The preferred path is absent, so the action falls back to a file the device holds.
  assert.deepEqual(resolveAction(edit, held), [
    {
      kind: "save",
      device: "A",
      path: "daily/b.md",
      content: utf8Encode("x\ny\nA 0 alpha\n"),
      derived: "local",
    },
  ]);
  const replace = action({ kind: "edit", variant: 150, pick: 1 });
  assert.deepEqual(
    (resolveAction(replace, held)[0] as { content: Uint8Array }).content,
    utf8Encode("x\nA 0 alpha\n"),
  );
  const rewrite = action({ kind: "edit", variant: 50 });
  assert.equal((resolveAction(rewrite, held)[0] as { derived: string }).derived, "none");
  // A create at an occupied path edits it.
  const create = action({ kind: "create", path: path("daily/b.md") });
  assert.equal((resolveAction(create, held)[0] as { derived: string }).derived, "local");
  assert.deepEqual(resolveAction(action({ kind: "delete" }), held), [
    { kind: "delete", device: "A", path: "daily/b.md" },
  ]);
  assert.deepEqual(resolveAction(action({ kind: "rename", toPath: path("daily/b.md") }), held), [
    { kind: "move", device: "A", fromPath: "daily/b.md", toPath: "daily/c.md" },
  ]);
  // A folder move takes a folder the device holds files in to one where it holds none.
  assert.deepEqual(resolveAction(action({ kind: "folder-move", toFolder: path("daily") }), held), [
    { kind: "move", device: "A", fromPath: "daily", toPath: "notes", folder: true },
  ]);
});

test("FR-119: eviction takes, on a device that is down, only a file whose bytes the server holds as that path's current content", () => {
  const evict = action({ kind: "evict", path: path("notes/a.md") });
  const server = (text: string): ServerFileView[] => [
    {
      path: path("notes/a.md"),
      revision: "r1" as RevisionId,
      previous: null,
      contentHash: sha256ContentHash(utf8Encode(text)),
    },
  ];
  const view = (local: Record<string, string>, files?: ServerFileView[], down = ["A"]) =>
    fakeView({ local: { A: local }, down, ...(files === undefined ? {} : { server: files }) });
  // A user's save the server does not hold is never evicted: the double would destroy the only
  // copy, possibly before the device could read it (seed 5).
  assert.deepEqual(resolveAction(evict, view({ "notes/a.md": "mine\n" }, server("old\n"))), []);
  assert.deepEqual(resolveAction(evict, view({ "notes/a.md": "mine\n" })), []);
  const unreadable: ServerFileView[] = [
    { path: path("notes/a.md"), revision: "r1" as RevisionId, previous: null, contentHash: null },
  ];
  assert.deepEqual(resolveAction(evict, view({ "notes/a.md": "mine\n" }, unreadable)), []);
  // A running device would never notice: eviction sends no vault event, only a scan sees it (seed 1).
  assert.deepEqual(
    resolveAction(evict, view({ "notes/a.md": "same\n" }, server("same\n"), [])),
    [],
  );
  // A synced file is evicted, and so is the synced one when the preferred path is not.
  assert.deepEqual(resolveAction(evict, view({ "notes/a.md": "same\n" }, server("same\n"))), [
    { kind: "evict", device: "A", path: "notes/a.md" },
  ]);
  const other = view({ "notes/a.md": "same\n", "daily/b.md": "unsynced\n" }, server("same\n"));
  assert.deepEqual(resolveAction(action({ kind: "evict", path: path("daily/b.md") }), other), [
    { kind: "evict", device: "A", path: "notes/a.md" },
  ]);
});

test("lasting user actions start and end, and do nothing to a device that is down", () => {
  const up = fakeView({});
  const down = fakeView({ down: ["A"] });
  assert.deepEqual(resolveAction(action({ kind: "offline" }), up), [
    { kind: "app-state", device: "A", state: "background" },
    { kind: "hint-channel", device: "A", state: "down" },
  ]);
  assert.deepEqual(resolveAction(action({ kind: "offline" }), down), []);
  assert.equal(resolveAction(action({ kind: "offline-end" }), up).length, 3);
  assert.deepEqual(resolveAction(action({ kind: "suspend" }), up), [
    { kind: "app-state", device: "A", state: "suspended" },
  ]);
  assert.deepEqual(resolveAction(action({ kind: "resume" }), down), []);
  assert.deepEqual(resolveAction(action({ kind: "selective-sync" }), up), [
    { kind: "selective-sync", device: "A", excludedFolders: ["notes"] },
  ]);
  assert.deepEqual(resolveAction(action({ kind: "selective-sync-end" }), up), [
    { kind: "selective-sync", device: "A", excludedFolders: [] },
  ]);
});

test("owner actions name only what the server really offers", () => {
  const none = fakeView({});
  for (const kind of [
    "owner-hold-decision",
    "owner-restore-file",
    "owner-restore-vault",
    "owner-undo-vault-restore",
    "owner-delete-undo-point",
    "owner-confirm",
    "owner-use-disk-version",
    "rollback-server",
  ] as const) {
    assert.deepEqual(resolveAction(action({ kind, device: null }), none), [], kind);
  }
  const view = fakeView({
    head: 40n,
    holds: ["h2", "h1"],
    undoPoints: ["u1"],
    findings: ["inbox.md"],
    prompts: ["confirm-restore"],
    server: [
      {
        path: path("inbox.md"),
        revision: "r2" as RevisionId,
        previous: "r1" as RevisionId,
        contentHash: null,
      },
    ],
  });
  const owner = (kind: WorkloadAction["kind"], fields: Partial<WorkloadAction> = {}) =>
    resolveAction(action({ kind, device: null, ...fields }), view);
  assert.deepEqual(owner("owner-hold-decision", { variant: 100 }), [
    { kind: "owner-action", action: "accept-hold", target: "h1" },
  ]);
  assert.deepEqual(owner("owner-hold-decision", { variant: 900, pick: 1 }), [
    { kind: "owner-action", action: "decide-later", target: "h2" },
  ]);
  assert.deepEqual(owner("owner-restore-file"), [
    // The revision the owner sees as the file's current one is the restore's base (FR-038).
    { kind: "owner-action", action: "restore-file", target: "r1", base: "r2" },
  ]);
  assert.deepEqual(owner("owner-restore-vault", { pick: 2 }), [
    // The head the owner sees is the one the restore names (FR-126, decision V).
    { kind: "owner-action", action: "restore-vault", target: "37", head: 40n },
  ]);
  assert.deepEqual(owner("owner-undo-vault-restore"), [
    { kind: "owner-action", action: "undo-vault-restore", target: "u1" },
  ]);
  assert.deepEqual(owner("owner-confirm"), [
    { kind: "owner-action", action: "confirm-restore", target: null },
  ]);
  assert.deepEqual(owner("owner-use-disk-version", { variant: 100 }), [
    { kind: "owner-action", action: "use-disk-version-all", target: null },
  ]);
  assert.deepEqual(owner("rollback-server", { pick: 4 }), [
    { kind: "rollback-server", toSeq: 35n as Seq },
  ]);
  // A restart gap skipped 30 to 37, so the server never had head 35: the rollback goes to the
  // nearest head it really had, and to none when it had none below.
  const gapped = (sequences: readonly bigint[]) =>
    resolveAction(action({ kind: "rollback-server", device: null, pick: 4 }), {
      ...view,
      journalSequences: () => sequences as readonly Seq[],
    });
  assert.deepEqual(gapped([28n, 29n, 38n, 39n, 40n]), [{ kind: "rollback-server", toSeq: 29n }]);
  assert.deepEqual(gapped([35n, 40n]), [{ kind: "rollback-server", toSeq: 35n }]);
  assert.deepEqual(gapped([38n, 40n]), []);
  // A past-retention device's advance takes the floor to the head; others stay a little below.
  assert.deepEqual(owner("retention-advance", { variant: 0 }), [
    {
      kind: "seed",
      target: { double: "retention" },
      method: "proposeFloor",
      args: [SCRIPTED_VAULT, 40n],
    },
    {
      kind: "seed",
      target: { double: "retention" },
      method: "runMaintenance",
      args: [SCRIPTED_VAULT],
    },
  ]);
  const lagging = owner("retention-advance", { variant: 7, pick: 5 })[0];
  assert.ok(lagging?.kind === "seed");
  assert.equal(lagging.args[1], 35n);
});

test("web and API changes state their base, and a stale one names the older revision", () => {
  const view = fakeView({
    server: [
      {
        path: path("notes/a.md"),
        revision: "r2" as RevisionId,
        previous: "r1" as RevisionId,
        contentHash: null,
      },
    ],
  });
  interface Loose {
    readonly change: {
      readonly origin: string;
      readonly action?: string;
      readonly base?: string | null;
    };
    readonly content?: Uint8Array;
    readonly toPath?: string;
  }
  const change = (variant: number, on: WorkloadView = view): Loose => {
    const step = resolveAction(action({ kind: "web-change", device: null, variant }), on)[0];
    assert.equal(step?.kind, "server-origin-change");
    return step as unknown as Loose;
  };
  const edit = change(2 * 4);
  assert.deepEqual(
    [edit.change.origin, edit.change.action, edit.change.base],
    ["web", "edit", "r2"],
  );
  assert.ok(edit.content !== undefined);
  const stale = change(2 * 4 + 900 + 1);
  assert.deepEqual([stale.change.origin, stale.change.base], ["api", "r1"]);
  assert.equal(change(2 * 9).change.action, "delete");
  const move = change(2 * 7);
  assert.equal(move.change.action, "move");
  assert.equal(move.toPath, "notes/b.md");
  // With nothing on the server, every web change is a create with no base.
  const create = change(2 * 4, fakeView({}));
  assert.deepEqual([create.change.action, create.change.base], ["create", null]);
});

test("crashes, wipes and restarts follow the nodes that are really up", () => {
  const up = fakeView({});
  const down = fakeView({ down: [SERVER_NODE, "B"] });
  assert.deepEqual(resolveAction(action({ kind: "crash-node", device: null, variant: 2 }), up), [
    { kind: "crash", node: SERVER_NODE, outbound: "drop" },
  ]);
  assert.deepEqual(resolveAction(action({ kind: "crash-node", device: null }), down), []);
  assert.deepEqual(resolveAction(action({ kind: "restart-node", device: null }), up), []);
  assert.deepEqual(resolveAction(action({ kind: "restart-node", device: "B" }), down), [
    { kind: "restart", node: "B" },
  ]);
  assert.deepEqual(resolveAction(action({ kind: "wipe-device", device: "B" }), down), [
    { kind: "wipe-device", device: "B" },
  ]);
  assert.deepEqual(
    resolveAction(action({ kind: "forged-request", device: "C", variant: 10 }), up),
    [
      {
        kind: "network-fault",
        selector: { from: "C", kind: "pull" },
        fault: { kind: "rewrite", set: [{ path: ["nonce", "counter"], value: "0" }] },
      },
    ],
  );
});

test("a whole workload resolves to the same steps against the same states", () => {
  const view = fakeView({
    local: { A: { "notes/a.md": "a\n" }, B: { "inbox.md": "b\n" }, C: {} },
    head: 12n,
    holds: ["h1"],
    server: [
      { path: path("inbox.md"), revision: "r1" as RevisionId, previous: null, contentHash: null },
    ],
  });
  for (const seed of [0, 4, 6, 7, 8]) {
    const { actions } = generateWorkload(seed);
    const first = withAmbientGuard(() => actions.map((a) => resolveAction(a, view)));
    const second = actions.map((a) => resolveAction(a, view));
    assert.deepEqual(first, second);
    assert.ok(first.some((steps) => steps.length > 0));
  }
});

// The steps are the kernel's own: a real run accepts them.

/**
 * Applies a whole workload to a real three-device run, through a view of the run's true state, and
 * returns how many steps it applied. Pairing the devices is the run's setup (T186), so the run is
 * not asked to converge: this proves only that the kernel accepts every step the workload resolves.
 */
function applyToRealRun(seed: number): number {
  const run = new ScriptedRun({ devices: [...RANDOM_RUN_DEVICES], seed });
  const view: WorkloadView = {
    isUp: (node) => run.driver.isUp(node),
    localFiles: (device) =>
      (run.truth().devices.find((d) => d.device === device)?.files ?? []).map((f) => f.path),
    localBytes: (device, at) => run.localBytes(device, at),
    serverFiles: () => [],
    head: () => run.head(),
    openHolds: () => [],
    undoPoints: () => [],
    diskFindings: () => [],
    ownerPrompts: () => [],
  };
  run.apply({ kind: "settle" });
  const { actions } = generateWorkload(seed);
  let now = 0;
  let applied = 0;
  for (const a of actions) {
    if (a.atMs > now) {
      run.apply({ kind: "advance", ms: a.atMs - now });
      now = a.atMs;
    }
    for (const step of resolveAction(a, view)) {
      run.apply(step);
      applied++;
    }
  }
  return applied;
}

test("a real three-device run accepts every step a workload resolves to", () => {
  for (const seed of [2, 4, 6, 7]) {
    const applied = applyToRealRun(seed);
    assert.ok(applied > 150, `seed ${seed} applied only ${applied} steps`);
  }
});
