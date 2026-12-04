import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type GroupMoveStep,
  type IntentResult,
  type LocalVault,
  sha256ContentHash,
  toSafeCount,
  utf8Encode,
  type VaultEvent,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  createHarness,
  failedKitCases,
  type LocalVaultSubject,
  runLocalVaultConformance,
} from "@obsidockd/protocol/testing";
import { LocalVaultDouble, SimulatedVaultCrash } from "#src/testing/index.js";

const path = (text: string): VaultPath => text as VaultPath;
const bytes = (text: string): Uint8Array => utf8Encode(text);
const hashOf = (text: string): ContentHash => sha256ContentHash(bytes(text));

interface DoubleSubject extends LocalVaultSubject {
  readonly double: LocalVaultDouble;
  readonly staged: Map<ContentHash, Uint8Array>;
}

function subjectOver(
  double: LocalVaultDouble,
  staged: Map<ContentHash, Uint8Array>,
): DoubleSubject {
  return {
    double,
    staged,
    vault: double,
    stage: (content) => {
      const hash = sha256ContentHash(content);
      staged.set(hash, Uint8Array.from(content));
      return hash;
    },
    userSave: (at, content) => double.userSave(at, content),
    userDelete: (at) => double.userDelete(at),
    userRename: (from, to) => double.userRename(from, to),
    evict: (at) => double.evict(at),
    holdEchoes: () => double.holdEchoes(),
    releaseEchoes: () => double.releaseEchoes(),
    loseEchoes: (at) => double.loseEchoes(at),
    settle: () => double.settle(),
    takeEvents: () => double.takeEvents(),
    crashInsideNextIntent: (writes) => double.crashInsideNextIntent(writes),
    temporaryContents: () => double.temporaryContents(),
  };
}

function freshSubject(): DoubleSubject {
  const staged = new Map<ContentHash, Uint8Array>();
  const double = new LocalVaultDouble({ staged: (hash) => staged.get(hash) ?? null });
  return subjectOver(double, staged);
}

/** Runs the kit against the double, with an optional fault wrapped around each subject. */
function run(wrap: (subject: DoubleSubject) => DoubleSubject = (subject) => subject) {
  return runLocalVaultConformance(
    createHarness<LocalVaultSubject>({
      make: () => wrap(freshSubject()),
      reopen: (subject) => {
        const { double, staged } = subject as DoubleSubject;
        return wrap(subjectOver(double.crash(), staged));
      },
    }),
  );
}

test("LocalVaultDouble passes the kit", async () => {
  const report = await run();
  assert.equal(report.cases.length, 39);
});

test("the kit also passes when echoes arrive after a delay", async () => {
  const report = await runLocalVaultConformance(
    createHarness<LocalVaultSubject>({
      make: () => {
        const staged = new Map<ContentHash, Uint8Array>();
        let delay = 0;
        const double = new LocalVaultDouble({
          staged: (hash) => staged.get(hash) ?? null,
          echoDelayMs: () => (delay = (delay + 37) % 101),
        });
        return subjectOver(double, staged);
      },
      reopen: (subject) => {
        const { double, staged } = subject as DoubleSubject;
        return subjectOver(double.crash(), staged);
      },
    }),
  );
  assert.equal(report.cases.length, 39);
});

const P = path("notes/p.md");
const Q = path("notes/q.md");
const TEMP = path(".sync-tmp/1-0");

function intent(fields: Partial<VaultIntent> & Pick<VaultIntent, "action" | "path">): VaultIntent {
  return {
    intentId: toSafeCount(1),
    started: true,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    toPath: null,
    contentHash: null,
    expectedSource: "absent",
    expectedTarget: "absent",
    ...fields,
  };
}

const write = (at: VaultPath, content: string, expectedSource: VaultIntent["expectedSource"]) =>
  intent({
    action: "write",
    path: at,
    contentHash: hashOf(content),
    expectedSource,
    expectedTarget: hashOf(content),
  });

function vaultWith(content: Record<string, string> = {}): {
  vault: LocalVaultDouble;
  staged: Map<ContentHash, Uint8Array>;
} {
  const staged = new Map<ContentHash, Uint8Array>();
  const vault = new LocalVaultDouble({ staged: (hash) => staged.get(hash) ?? null });
  for (const [at, text] of Object.entries(content)) vault.seedFile(path(at), bytes(text));
  return { vault, staged };
}

function stageInto(staged: Map<ContentHash, Uint8Array>, text: string): ContentHash {
  const hash = hashOf(text);
  staged.set(hash, bytes(text));
  return hash;
}

test("an echo is decided when it arrives, after a delay drawn for each echo", () => {
  const staged = new Map<ContentHash, Uint8Array>();
  const delays = [40, 10];
  const vault = new LocalVaultDouble({
    staged: (hash) => staged.get(hash) ?? null,
    echoDelayMs: () => delays.shift() ?? 0,
  });
  vault.seedFile(P, bytes("old"));
  stageInto(staged, "new");
  vault.applyIntent(write(P, "new", hashOf("old")));
  vault.advance(39);
  vault.userSave(P, bytes("user"));
  vault.advance(0);
  assert.equal(vault.takeEvents().length, 1, "the user's save arrives first");
  vault.advance(1);
  assert.deepEqual(
    vault.takeEvents().map((event) => event.kind),
    ["modify"],
    "the late echo finds other content, so it reaches the core",
  );
});

test("an event carries only paths and a modification time", () => {
  const { vault } = vaultWith({ "notes/p.md": "old" });
  vault.userRename(P, Q);
  vault.settle();
  const [event] = vault.takeEvents();
  assert.deepEqual(Object.keys(event as VaultEvent).sort(), [
    "kind",
    "modifiedMs",
    "path",
    "toPath",
  ]);
});

test("modification times come from the skewable clock", () => {
  const { vault } = vaultWith();
  vault.advance(1000);
  vault.setClockSkew(-5000);
  vault.userSave(P, bytes("a"));
  assert.equal(vault.list()[0]?.modifiedMs, -4000, "a skewed clock can run before the epoch");
  vault.settle();
  assert.equal(vault.takeEvents()[0]?.modifiedMs, -4000, "the event carries the same time");
  vault.setClockSkew(0);
  vault.advance(1);
  vault.userSave(Q, bytes("b"));
  assert.equal(vault.list()[1]?.modifiedMs, 1001);
});

test("a rename keeps the file's modification time", () => {
  const { vault } = vaultWith({ "notes/p.md": "a" });
  const before = vault.list()[0]?.modifiedMs;
  vault.advance(500);
  vault.userRename(P, Q);
  assert.equal(vault.list()[0]?.modifiedMs, before);
});

test("a torn write leaves a recorded prefix and the restart refuses to overwrite it", () => {
  const { vault, staged } = vaultWith({ "notes/p.md": "old content" });
  stageInto(staged, "new content");
  const applying = write(P, "new content", hashOf("old content"));
  vault.tearNextWrite(4);
  assert.throws(() => vault.applyIntent(applying), SimulatedVaultCrash);
  const reopened = vault.crash();
  assert.deepEqual(reopened.read(P), bytes("new "), "a prefix of the new bytes is at the path");
  assert.deepEqual(reopened.tornWrites(), [{ path: P, hash: hashOf("new ") }]);
  assert.deepEqual(
    reopened.applyIntent(applying),
    { kind: "expectation-failed", found: hashOf("new ") },
    "the resume writes nothing over bytes that match neither side",
  );
  assert.deepEqual(reopened.read(P), bytes("new "));
});

test("a crash after the write finished loses its events and keeps the file", () => {
  const { vault, staged } = vaultWith({ "notes/p.md": "old" });
  stageInto(staged, "new");
  vault.crashInsideNextIntent(3);
  assert.throws(() => vault.applyIntent(write(P, "new", hashOf("old"))), SimulatedVaultCrash);
  const reopened = vault.crash();
  assert.deepEqual(reopened.read(P), bytes("new"));
  reopened.settle();
  assert.deepEqual(reopened.takeEvents(), [], "no event survives the crash");
});

test("a vault instance that crashed cannot be used again", () => {
  const { vault } = vaultWith();
  vault.crash();
  assert.throws(() => vault.read(P), /crash/);
});

test("a scripted group-move failure changes nothing and clears on retry", () => {
  const { vault } = vaultWith({ "notes/p.md": "a" });
  const step: GroupMoveStep = {
    fileId: "file" as never,
    fromPath: P,
    toPath: Q,
    temporaryPath: null,
    expectedSource: hashOf("a"),
    expectedTarget: "absent",
    memberIndex: toSafeCount(0),
    state: "pending",
  };
  const group = intent({ action: "group-move", path: P, toPath: Q, steps: [step] });
  vault.failNextApply(group.intentId, toSafeCount(0));
  assert.deepEqual(vault.applyIntent(group), { kind: "failed", cause: "io" });
  assert.deepEqual(vault.read(P), bytes("a"), "the member did not move");
  assert.deepEqual(vault.applyIntent(group), { kind: "applied" });
  assert.deepEqual(vault.read(Q), bytes("a"));
});

test("a group step that is done or deferred moves nothing", () => {
  const { vault } = vaultWith({ "notes/p.md": "a" });
  for (const state of ["done", "deferred"] as const) {
    const step: GroupMoveStep = {
      fileId: "file" as never,
      fromPath: P,
      toPath: Q,
      temporaryPath: null,
      expectedSource: hashOf("a"),
      expectedTarget: "absent",
      memberIndex: toSafeCount(0),
      state,
    };
    const result = vault.applyIntent(
      intent({ action: "group-move", path: P, toPath: Q, steps: [step] }),
    );
    assert.equal(result.kind, "already-applied");
  }
  assert.deepEqual(vault.read(P), bytes("a"));
});

test("a move back refuses a source that is occupied again and keeps the temporary copy", () => {
  const { vault } = vaultWith({ "notes/p.md": "a" });
  const out: GroupMoveStep = {
    fileId: "file" as never,
    fromPath: P,
    toPath: Q,
    temporaryPath: TEMP,
    expectedSource: hashOf("a"),
    expectedTarget: "absent",
    memberIndex: toSafeCount(0),
    state: "pending",
  };
  vault.applyIntent(intent({ action: "group-move", path: P, toPath: Q, steps: [out] }));
  vault.userSave(P, bytes("user"));
  const back = intent({
    action: "group-move",
    path: P,
    toPath: P,
    steps: [{ ...out, toPath: P, state: "at-temporary" }],
  });
  assert.deepEqual(vault.applyIntent(back), {
    kind: "expectation-failed",
    found: hashOf("user"),
  });
  assert.deepEqual(vault.read(P), bytes("user"));
  assert.deepEqual(vault.temporaryContents(), [bytes("a")]);
});

test("an intent applied before started was committed is a programming error", () => {
  const { vault, staged } = vaultWith();
  stageInto(staged, "new");
  assert.throws(
    () => vault.applyIntent({ ...write(P, "new", "absent"), started: false }),
    /started/,
  );
  assert.equal(vault.read(P), null);
});

test("a write fails with nothing changed when the staged bytes are missing or wrong", () => {
  const { vault, staged } = vaultWith({ "notes/p.md": "old" });
  const applying = write(P, "new", hashOf("old"));
  assert.deepEqual(vault.applyIntent(applying), { kind: "failed", cause: "io" });
  staged.set(hashOf("new"), bytes("not the staged content"));
  assert.deepEqual(vault.applyIntent(applying), { kind: "failed", cause: "io" });
  assert.deepEqual(vault.read(P), bytes("old"));
});

test("a file cannot be written under a file, or over a folder", () => {
  const { vault, staged } = vaultWith({ "a/b": "file", "c/d.md": "inside" });
  stageInto(staged, "new");
  assert.deepEqual(vault.applyIntent(write(path("a/b/c.md"), "new", "absent")), {
    kind: "failed",
    cause: "io",
  });
  assert.deepEqual(vault.applyIntent(write(path("c"), "new", "absent")), {
    kind: "failed",
    cause: "io",
  });
  assert.throws(() => vault.userSave(path("a/b/c.md"), bytes("x")), RangeError);
});

test("a user cannot rename over an existing file", () => {
  const { vault } = vaultWith({ "notes/p.md": "a", "notes/q.md": "b" });
  assert.throws(() => vault.userRename(P, Q), RangeError);
});

test("a held echo is not delivered until released, and a lost one never is", () => {
  const { vault, staged } = vaultWith({ "notes/p.md": "old", "notes/q.md": "old" });
  stageInto(staged, "new");
  vault.holdEchoes();
  vault.applyIntent(intent({ ...write(P, "new", hashOf("old")), intentId: toSafeCount(1) }));
  vault.applyIntent(intent({ ...write(Q, "new", hashOf("old")), intentId: toSafeCount(2) }));
  vault.loseEchoes(Q);
  vault.settle();
  assert.deepEqual(vault.takeEvents(), []);
  vault.userSave(P, bytes("user"));
  vault.releaseEchoes();
  vault.settle();
  const paths = vault.takeEvents().map((event) => event.path);
  assert.ok(paths.includes(P));
  assert.ok(!paths.includes(Q));
});

/** Replaces chosen `LocalVault` methods and passes the others through. */
function vaultOver(base: LocalVault, overrides: Partial<LocalVault>): LocalVault {
  return {
    read: (at) => base.read(at),
    hash: (at) => base.hash(at),
    list: () => base.list(),
    applyIntent: (applied) => base.applyIntent(applied),
    ...overrides,
  };
}

/** Records the intents applied, and filters the events a core receives. */
function eventFilter(
  subject: DoubleSubject,
  keep: (event: VaultEvent, intents: readonly VaultIntent[]) => boolean,
): DoubleSubject {
  const intents: VaultIntent[] = [];
  return {
    ...subject,
    vault: vaultOver(subject.vault, {
      applyIntent: (applied) => {
        intents.push(applied);
        return subject.vault.applyIntent(applied);
      },
    }),
    takeEvents: () =>
      (subject.takeEvents() as readonly VaultEvent[]).filter((event) => keep(event, intents)),
  };
}

const writtenAt = (intents: readonly VaultIntent[], at: VaultPath): boolean =>
  intents.some((applied) => applied.path === at && applied.action === "write");

/** Each entry breaks one rule, and names a case that must catch it. */
const FAULTS: readonly {
  name: string;
  wrap: (subject: DoubleSubject) => DoubleSubject;
  caughtBy: string;
}[] = [
  {
    name: "reports no hash for a present file",
    wrap: (s) => ({ ...s, vault: vaultOver(s.vault, { hash: () => null }) }),
    caughtBy: "hash: a present file reports the hash of the bytes it holds now",
  },
  {
    name: "keeps reporting the hash a file first had",
    wrap: (s) => {
      const first = new Map<VaultPath, ContentHash | null>();
      return {
        ...s,
        vault: vaultOver(s.vault, {
          hash: (at) => {
            if (!first.has(at)) first.set(at, s.double.hash(at));
            return first.get(at) ?? null;
          },
        }),
      };
    },
    caughtBy: "hash: a present file reports the hash of the bytes it holds now",
  },
  {
    name: "suppresses every change at a path it wrote, whatever the content",
    wrap: (s) => eventFilter(s, (e, intents) => e.kind === "delete" || !writtenAt(intents, e.path)),
    caughtBy: "rule 7: a save with different content during the echo delay reaches the core",
  },
  {
    name: "does not end the pending echo when an event reaches the core",
    wrap: (s) =>
      eventFilter(s, (e, intents) => {
        if (e.kind !== "modify" && e.kind !== "create") return true;
        const written = intents.find((applied) => applied.path === e.path)?.contentHash;
        return written === undefined || s.double.hash(e.path) !== written;
      }),
    caughtBy: "rule 7: a revert to the written content during the delay reaches the core",
  },
  {
    name: "lets a pending write echo swallow a real delete",
    wrap: (s) =>
      eventFilter(s, (e, intents) => !(e.kind === "delete" && writtenAt(intents, e.path))),
    caughtBy: "rule 7: a lost write echo never swallows a real delete",
  },
  {
    name: "lets an expected delete echo swallow the next real delete",
    wrap: (s) =>
      eventFilter(
        s,
        (e, intents) =>
          !(
            e.kind === "delete" &&
            intents.some((applied) => applied.action === "remove" && applied.path === e.path)
          ),
      ),
    caughtBy: "rule 7: a lost delete echo never swallows a later real delete",
  },
  {
    name: "applies a late delete echo to a re-created file",
    wrap: (s) => ({
      ...s,
      releaseEchoes: () => {
        s.releaseEchoes();
        s.evict(path("notes/p.md"));
      },
    }),
    caughtBy: "rule 7: a late delete echo leaves a re-created file alone",
  },
  {
    name: "attaches the intent ID to each event",
    wrap: (s) => ({
      ...s,
      takeEvents: () =>
        (s.takeEvents() as readonly VaultEvent[]).map((e) => ({ ...e, intentId: 7 })),
    }),
    caughtBy: "rule 7: no event carries anything a real platform would not provide",
  },
  {
    name: "marks echoes in the event",
    wrap: (s) => ({
      ...s,
      takeEvents: () =>
        (s.takeEvents() as readonly VaultEvent[]).map((e) => ({ ...e, origin: "vault-apply" })),
    }),
    caughtBy: "rule 7: no event carries anything a real platform would not provide",
  },
  {
    name: "reports a missing file as a delete",
    wrap: (s) => {
      const invented: VaultEvent[] = [];
      return {
        ...s,
        evict: (at) => {
          s.evict(at);
          invented.push({ kind: "delete", path: at, modifiedMs: 0 });
        },
        takeEvents: () => [...(s.takeEvents() as readonly VaultEvent[]), ...invented.splice(0)],
      };
    },
    caughtBy: "rule 4: a missing file is never reported as a delete",
  },
  {
    name: "drops real user events",
    wrap: (s) => eventFilter(s, (e) => e.kind !== "create"),
    caughtBy: "rule 4: real user changes are delivered as events",
  },
  {
    name: "overwrites content without checking expectedSource",
    wrap: (s) => ({
      ...s,
      vault: vaultOver(s.vault, {
        applyIntent: (applied) =>
          s.vault.applyIntent({
            ...applied,
            expectedSource: s.double.hash(applied.path) ?? "absent",
          }),
      }),
    }),
    caughtBy: "rule 3: a write refuses content that no longer matches expectedSource",
  },
  {
    name: "overwrites an occupied target",
    wrap: (s) => ({
      ...s,
      vault: vaultOver(s.vault, {
        applyIntent: (applied) => {
          if (applied.action === "move" && applied.toPath !== null) s.double.evict(applied.toPath);
          return s.vault.applyIntent(applied);
        },
      }),
    }),
    caughtBy: "rule 3: a move refuses a changed source or an occupied target",
  },
  {
    name: "is not idempotent",
    wrap: (s) => {
      const seen = new Set<number>();
      return {
        ...s,
        vault: vaultOver(s.vault, {
          applyIntent: (applied): IntentResult => {
            const repeat = seen.has(applied.intentId);
            seen.add(applied.intentId);
            const result = s.double.applyIntent(applied);
            return repeat ? { kind: "applied" } : result;
          },
        }),
      };
    },
    caughtBy: "rule 3: a repeated write changes nothing",
  },
  {
    name: "completes a move onto another file's identical bytes when the target was expected absent",
    wrap: (s) => ({
      ...s,
      vault: vaultOver(s.vault, {
        applyIntent: (applied): IntentResult => {
          const step = applied.steps?.[applied.nextStep];
          const from = step?.fromPath ?? applied.path;
          const to = step?.toPath ?? applied.toPath;
          const source = s.double.hash(from);
          const identical = to !== null && source !== null && s.double.hash(to) === source;
          return identical ? { kind: "applied" } : s.double.applyIntent(applied);
        },
      }),
    }),
    caughtBy: "rule 3: a move that expects an absent target refuses one holding identical bytes",
  },
  {
    name: "keeps the temporary copy that a discard step names",
    wrap: (s) => ({
      ...s,
      vault: vaultOver(s.vault, {
        applyIntent: (applied): IntentResult =>
          applied.steps?.[applied.nextStep]?.state === "discard"
            ? { kind: "applied" }
            : s.double.applyIntent(applied),
      }),
    }),
    caughtBy: "rule 3: a discard step removes only the member's temporary copy, idempotently",
  },
  {
    name: "tears a write so that a mix of bytes is visible at the path",
    wrap: (s) => ({ ...s, crashInsideNextIntent: () => s.double.tearNextWrite(3) }),
    caughtBy: "rule 6: a crash inside a write leaves old bytes, new bytes or a recoverable copy",
  },
  {
    name: "loses the new bytes when a crash leaves the path empty",
    wrap: (s) => ({ ...s, temporaryContents: () => [] }),
    caughtBy: "rule 6: a crash inside a write leaves old bytes, new bytes or a recoverable copy",
  },
  {
    name: "hides the delete event of a move to a temporary path",
    wrap: (s) =>
      eventFilter(
        s,
        (e, intents) =>
          !(
            e.kind === "delete" &&
            intents.some((applied) =>
              applied.steps?.some(
                (step) => step.temporaryPath !== null && step.fromPath === e.path,
              ),
            )
          ),
      ),
    caughtBy: "rule 7: a move to a temporary path is a delete event at the source",
  },
  {
    name: "reports a move back as a new file at the source",
    wrap: (s) => {
      const invented: VaultEvent[] = [];
      return {
        ...s,
        vault: vaultOver(s.vault, {
          applyIntent: (applied) => {
            const back = applied.steps?.[applied.nextStep];
            if (back?.state === "at-temporary") {
              invented.push({ kind: "create", path: back.toPath, modifiedMs: 0 });
            }
            return s.vault.applyIntent(applied);
          },
        }),
        takeEvents: () => [...(s.takeEvents() as readonly VaultEvent[]), ...invented.splice(0)],
      };
    },
    caughtBy: "rule 7: a move back with the expected hash raises no event at the source",
  },
  {
    name: "suppresses the create after a move back whatever the file holds",
    wrap: (s) =>
      eventFilter(
        s,
        (e, intents) =>
          !intents.some((applied) =>
            applied.steps?.some((step) => step.state === "at-temporary" && step.toPath === e.path),
          ),
      ),
    caughtBy: "rule 7: a move back that the user then changes reaches the core",
  },
  {
    name: "suppresses a rename echo even when the source is occupied again",
    wrap: (s) => eventFilter(s, (e) => e.kind !== "rename" || s.double.hash(e.path) === null),
    caughtBy: "rule 7: a rename echo reaches the core when the source is occupied again",
  },
  {
    name: "suppresses a rename echo even when the target changed",
    wrap: (s) => eventFilter(s, (e) => e.kind !== "rename"),
    caughtBy: "rule 7: a rename echo reaches the core when the target changed",
  },
  {
    name: "hides the delete event of a landed group member",
    wrap: (s) =>
      eventFilter(
        s,
        (e, intents) =>
          !(
            e.kind === "delete" &&
            intents.some((applied) => applied.steps?.some((step) => step.toPath === e.path))
          ),
      ),
    caughtBy: "rule 7: a real delete of a landed member reaches the core",
  },
  {
    name: "hides a real delete of a member whose step is still pending",
    wrap: (s) => eventFilter(s, (e) => e.kind !== "delete" || e.path !== path("notes/p.md")),
    caughtBy: "rule 7: a real delete of a member during an open group move reaches the core",
  },
  {
    name: "invents the file when a group member's source is absent",
    wrap: (s) => ({
      ...s,
      vault: vaultOver(s.vault, {
        applyIntent: (applied) => {
          const step = applied.steps?.[applied.nextStep];
          if (step !== undefined && s.double.hash(step.fromPath) === null) {
            s.double.seedFile(step.toPath, bytes("invented"));
            return { kind: "applied" };
          }
          return s.vault.applyIntent(applied);
        },
      }),
    }),
    caughtBy: "rule 7: a real delete of a member during an open group move reaches the core",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches a vault that ${fault.name}`, async () => {
    const failed = await failedKitCases(() => run(fault.wrap));
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}

test("the torn-write mode of the double is itself caught by rule 6", async () => {
  const failed = await failedKitCases(() =>
    run((s) => ({ ...s, crashInsideNextIntent: () => s.double.tearNextWrite(1) })),
  );
  assert.ok(failed.some((name) => name.startsWith("rule 6")));
});

test("every user action on the double is reported as the script performs it", () => {
  const actions: unknown[] = [];
  const double = new LocalVaultDouble({
    staged: () => null,
    onUserAction: (action) => actions.push(action),
  });
  const first = path("notes/a.md");
  const second = path("notes/b.md");

  double.seedFile(first, bytes("seeded"));
  double.userSave(first, bytes("edited"));
  double.userRename(first, second);
  double.userDelete(second);

  assert.deepEqual(actions, [
    { kind: "seed", path: first, contentHash: hashOf("seeded") },
    { kind: "save", path: first, contentHash: hashOf("edited"), priorHash: hashOf("seeded") },
    { kind: "rename", fromPath: first, toPath: second },
    { kind: "delete", path: second, localHash: hashOf("edited") },
  ]);
});

test("a user action the double refuses reports nothing", () => {
  const actions: unknown[] = [];
  const double = new LocalVaultDouble({
    staged: () => null,
    onUserAction: (action) => actions.push(action),
  });
  assert.throws(() => double.userDelete(path("notes/missing.md")), RangeError);
  assert.deepEqual(actions, []);
});
