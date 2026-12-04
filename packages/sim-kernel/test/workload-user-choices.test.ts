/**
 * The opt-in `user-choices` profile (contract section 3, "User choices"): the seed's own profile, whose
 * users also answer choices at random points of the devices' work. No seed picks it, and it changes none
 * of the other actions, so no existing seed's trace depends on it.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type DeviceId, type FileId, toSeq, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import { EXIT_USAGE, main } from "#src/cli.js";
import {
  CHOICE_PROFILE,
  IMPLEMENTED_PROFILES,
  planProfile,
  profileForSeed,
} from "#src/profiles.js";
import { labelDecision } from "#src/replay.js";
import { ScriptedRun } from "#src/run.js";
import { runSeedOnce } from "#src/run-seed.js";
import {
  CHOICES_AFTER,
  CHOICES_DURING,
  generateWorkload,
  isChoiceAction,
  resolveAction,
  type WorkloadAction,
  type WorkloadView,
} from "#src/workload.js";

const path = (text: string): VaultPath => text as VaultPath;

const withoutIndex = (actions: readonly WorkloadAction[]) =>
  actions.map(({ index: _index, ...rest }) => rest);

test("no seed picks the profile and no other profile draws a choice", () => {
  for (let seed = 0; seed < 20; seed++) assert.notEqual(profileForSeed(seed), CHOICE_PROFILE);
  assert.ok(!(IMPLEMENTED_PROFILES as readonly string[]).includes(CHOICE_PROFILE));
  for (const profile of IMPLEMENTED_PROFILES) {
    const { actions, plan } = generateWorkload(3, { profile });
    assert.equal(plan.userChoices, false);
    assert.ok(actions.every((entry) => !isChoiceAction(entry.kind)));
  }
});

test("it is the seed's own profile with the choices added and nothing else changed", () => {
  for (const seed of [0, 4, 6, 7, 8, 38, 9]) {
    const { profile, userChoices, ...plain } = planProfile(seed);
    const { profile: named, userChoices: on, ...more } = planProfile(seed, CHOICE_PROFILE);
    assert.deepEqual(more, plain);
    assert.equal(named, CHOICE_PROFILE);
    assert.ok(on && !userChoices && profile !== named);
    const chosen = generateWorkload(seed, { profile: CHOICE_PROFILE });
    assert.deepEqual(chosen, generateWorkload(seed, { profile: CHOICE_PROFILE }));
    const base = generateWorkload(seed);
    assert.deepEqual(
      withoutIndex(chosen.actions.filter((entry) => !isChoiceAction(entry.kind))),
      withoutIndex(base.actions),
    );
    const added = chosen.actions.filter((entry) => isChoiceAction(entry.kind));
    assert.equal(added.length, 2 * (CHOICES_DURING + CHOICES_AFTER));
    const end = Math.max(...base.actions.map((entry) => entry.atMs));
    const after = added.filter((entry) => entry.atMs > end);
    assert.ok(after.length <= 2 * CHOICES_AFTER);
    for (const [index, entry] of chosen.actions.entries()) {
      if (entry.kind !== "choice-moment") continue;
      const next = chosen.actions[index + 1];
      assert.equal(next?.kind, "user-choice", "each moment has its choice right behind it");
      assert.equal(next?.device, entry.device);
    }
  }
});

function view(state: { held?: readonly string[]; missing?: readonly string[]; up?: boolean }) {
  const none: WorkloadView = {
    isUp: () => state.up ?? true,
    localFiles: () => [],
    localBytes: () => null,
    serverFiles: () => [],
    head: () => toSeq(0n),
    openHolds: () => [],
    undoPoints: () => [],
    diskFindings: () => [],
    ownerPrompts: () => [],
    heldItems: () => (state.held ?? []) as VaultPath[],
    missingItems: () => (state.missing ?? []) as FileId[],
  };
  return none;
}

function action(fields: Partial<WorkloadAction>): WorkloadAction {
  return {
    index: 0,
    atMs: 0,
    kind: "user-choice",
    device: "A" as DeviceId,
    path: path("notes/a.md"),
    toPath: path("notes/a.md"),
    folder: path("notes"),
    toFolder: path("daily"),
    pick: 1,
    variant: 0,
    durationMs: 500,
    line: "A choice 0",
    ...fields,
  };
}

test("a choice becomes the answer its variant names, about an item the device reports", () => {
  const all = view({ held: ["b.md", "a.md"], missing: ["F2", "F1"] });
  const choices = [0, 400, 421, 425, 621, 700, 800].map(
    (variant) => resolveAction(action({ variant }), all)[0],
  );
  const answered = (item: object) => ({ kind: "user-choice", device: "A", choice: item });
  const syncNow = { kind: "app-state", device: "A", state: "returned-to-app" };
  assert.deepEqual(choices, [
    answered({ item: "missing", file: "F2", choice: "download-again" }),
    answered({ item: "missing", file: "F2", choice: "keep" }),
    answered({ item: "held", path: "b.md", choice: "remove-local-copy" }),
    answered({ item: "held", path: "b.md", choice: "keep" }),
    answered({ item: "all-held", choice: "remove-local-copy" }),
    answered({ item: "all-held", choice: "keep" }),
    syncNow,
  ]);
  assert.deepEqual(
    [0, 1, 2].map((pick) => resolveAction(action({ variant: 900, pick }), all)),
    [[], ["notes"], ["notes", "daily"]].map((excludedFolders) => [
      { kind: "selective-sync", device: "A", excludedFolders },
    ]),
  );
  const empty = view({});
  for (const variant of [0, 500, 650]) {
    assert.deepEqual(resolveAction(action({ variant }), empty), [syncNow], "nothing to decide");
  }
  assert.deepEqual(resolveAction(action({}), view({ missing: ["F1"], up: false })), []);
  assert.deepEqual(resolveAction(action({ kind: "choice-moment", pick: 1, variant: 3 }), all), [
    { kind: "advance-until-busy", device: "A", work: "page", nth: 4, ms: 500 },
  ]);
});

/** Three files on the server, saved by A and still to be pulled by B. */
function aboutToPull(): ScriptedRun {
  const run = new ScriptedRun({ twin: false });
  run.apply({ kind: "settle" });
  run.apply({ kind: "crash", node: "B" });
  for (const name of ["notes/a.md", "notes/b.md", "notes/c.md"]) {
    run.apply({
      kind: "save",
      device: "A",
      path: path(name),
      content: utf8Encode(`${name}\n`),
      derived: "none",
    });
  }
  run.apply({ kind: "settle" });
  run.apply({ kind: "restart", node: "B" });
  return run;
}

const phaseOf = (run: ScriptedRun) =>
  run.driver.stateOf("B") as { readonly page: unknown; readonly job: unknown };

test("a moment ends in the middle of the named work, at the event asked for", () => {
  const run = aboutToPull();
  run.apply({ kind: "advance-until-busy", device: "B", work: "page", nth: 1, ms: 60_000 });
  assert.notEqual(phaseOf(run).page, null, "B is applying the page");
  const first = run.driver.now;
  run.apply({ kind: "advance-until-busy", device: "B", work: "page", nth: 5, ms: 60_000 });
  assert.notEqual(phaseOf(run).page, null, "and still is, some events later");
  assert.ok(run.driver.now >= first);
  run.apply({ kind: "settle" });
  assert.deepEqual(run.finish().violations, []);
});

test("a moment that never comes ends when its time is up, also for a device that is down", () => {
  const run = new ScriptedRun({ twin: false });
  run.apply({ kind: "settle" });
  run.apply({ kind: "crash", node: "B" });
  const start = run.driver.now;
  run.apply({ kind: "advance-until-busy", device: "B", work: "any", nth: 1, ms: 700 });
  assert.equal(run.driver.now - start, 700);
  run.apply({ kind: "advance-until-busy", device: "A", work: "fetch", nth: 1, ms: 300 });
  assert.equal(run.driver.now - start, 1000);
});

test("a moment is a step of the decision log, so a run with one replays alike", () => {
  const step = {
    kind: "advance-until-busy",
    device: "B",
    work: "page",
    nth: 3,
    ms: 4000,
  } as const;
  assert.equal(
    labelDecision(step),
    "let 4000 ms pass, or less once B is at work (page) for event 3",
  );
  const runs = [aboutToPull(), aboutToPull()].map((run) => {
    run.apply(step);
    return run.finish().traceDigest;
  });
  assert.equal(runs[0], runs[1]);
});

test("a run under the profile answers choices with the device at work, each on the record", () => {
  let downloads = 0;
  let recorded = 0;
  let atWork = 0;
  const { run, report } = runSeedOnce({ seed: 6, profile: CHOICE_PROFILE });
  assert.equal(report.result.profile, CHOICE_PROFILE);
  for (const step of run.schedule().steps) {
    if (step.kind === "advance-until-busy") atWork++;
    if (step.kind === "user-choice" && step.choice.choice === "download-again") downloads++;
  }
  recorded = run.ledger.log.downloadChoices.length;
  assert.ok(atWork > 0 && downloads > 0);
  assert.equal(recorded, downloads);
});

test("sim run takes --user-choices only with --partial", async () => {
  const errors: string[] = [];
  const env = {
    cwd: mkdtempSync(join(tmpdir(), "choices-")),
    out: () => {},
    err: (line: string) => errors.push(line),
  };
  assert.equal(await main(["run", "--user-choices"], env), EXIT_USAGE);
  assert.match(errors.join("\n"), /only with --partial/);
});
