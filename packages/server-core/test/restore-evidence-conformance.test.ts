import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarness, failedKitCases, type KitReport } from "@obsidockd/protocol/testing";
import type { RestoreEvidencePort, ServedState, StartupReport } from "#src/ports/index.js";
import {
  type RestoreEvidenceSubject,
  runRestoreEvidenceConformance,
  ScriptedRestoreEvidence,
} from "#src/testing/index.js";

interface DoubleSubject extends RestoreEvidenceSubject {
  readonly double: ScriptedRestoreEvidence;
}

function subjectOver(
  double: ScriptedRestoreEvidence,
  evidence: RestoreEvidencePort = double,
): DoubleSubject {
  return {
    double,
    evidence,
    commitJournal: (state) => double.commitJournal(state),
    restoreOlderJournal: (state) => double.restoreOlderJournal(state),
    reportProblem: (problem) => double.reportProblem(problem),
  };
}

function run(
  make: () => DoubleSubject = () => subjectOver(new ScriptedRestoreEvidence()),
  reopen: (subject: DoubleSubject) => DoubleSubject = (subject) =>
    subjectOver(subject.double.crash()),
): Promise<KitReport> {
  return runRestoreEvidenceConformance(
    createHarness<RestoreEvidenceSubject>({
      make,
      reopen: (subject) => reopen(subject as DoubleSubject),
    }),
  );
}

test("ScriptedRestoreEvidence passes the kit", async () => {
  const report = await run();
  assert.equal(report.cases.length, 12);
});

test("rebuild-journal replaces the journal and the evidence then reports it behind", () => {
  const double = new ScriptedRestoreEvidence();
  const state = (head: bigint): ServedState => ({
    epoch: "epoch" as never,
    vaults: [{ vault: "v", head: head as never, headCheck: "check" as never }],
  });
  double.commitJournal(state(5n));
  double.recordServed(state(5n));
  double.rebuildJournal(state(2n));
  assert.deepEqual(double.startupCheck(), { kind: "journal-behind" });
  double.acceptJournal(state(2n));
  assert.deepEqual(double.startupCheck(), { kind: "ok" });
});

test("an adopted volume stays adopted while the same problem is reported again", () => {
  const double = new ScriptedRestoreEvidence();
  double.reportProblem("wrong-volume");
  double.adoptVolume();
  double.reportProblem("wrong-volume");
  assert.deepEqual(double.startupCheck(), { kind: "ok" });
  double.reportProblem(null);
  double.reportProblem("wrong-volume");
  assert.deepEqual(double.startupCheck(), { kind: "hold", reason: "wrong-volume" });
});

/** Keeps the evidence in memory, so a crash forgets what was served. */
class VolatileEvidence extends ScriptedRestoreEvidence {
  override crash(): ScriptedRestoreEvidence {
    return new ScriptedRestoreEvidence();
  }
}

/** Never compares the journal with the evidence. */
class NeverBehind extends ScriptedRestoreEvidence {
  override startupCheck(): StartupReport {
    const report = super.startupCheck();
    return report.kind === "journal-behind" ? { kind: "ok" } : report;
  }
}

/** Compares only the head, so a different history at the same head goes unnoticed. */
class ComparesHeadsOnly extends ScriptedRestoreEvidence {
  #served = 0n;
  #journal = 0n;
  override recordServed(state: ServedState): void {
    super.recordServed(state);
    this.#served = state.vaults[0]?.head ?? 0n;
  }
  override restoreOlderJournal(state: ServedState): void {
    super.restoreOlderJournal(state);
    this.#journal = state.vaults[0]?.head ?? 0n;
  }
  override startupCheck(): StartupReport {
    const report = super.startupCheck();
    if (report.kind === "journal-behind" && this.#journal >= this.#served) return { kind: "ok" };
    return report;
  }
}

/** Treats any journal that differs from the evidence as behind, including one that is ahead. */
class BehindWhenAhead extends ScriptedRestoreEvidence {
  #served: ServedState | null = null;
  #journal: ServedState | null = null;
  override recordServed(state: ServedState): void {
    super.recordServed(state);
    this.#served = state;
  }
  override commitJournal(state: ServedState): void {
    super.commitJournal(state);
    this.#journal = state;
  }
  override startupCheck(): StartupReport {
    const report = super.startupCheck();
    if (report.kind !== "ok" || this.#served === null || this.#journal === null) return report;
    const same = this.#served.vaults[0]?.head === this.#journal.vaults[0]?.head;
    return same ? report : { kind: "journal-behind" };
  }
  override crash(): ScriptedRestoreEvidence {
    const reopened = new BehindWhenAhead();
    if (this.#served !== null) reopened.recordServed(this.#served);
    if (this.#journal !== null) reopened.commitJournal(this.#journal);
    return reopened;
  }
}

/** Forgets the journal baseline it was told to accept. */
class IgnoresAccept extends ScriptedRestoreEvidence {
  override acceptJournal(): void {}
}

/** Reports the journal before the volume. */
class HoldComesLast extends ScriptedRestoreEvidence {
  #behind = false;
  override restoreOlderJournal(state: ServedState): void {
    super.restoreOlderJournal(state);
    this.#behind = true;
  }
  override startupCheck(): StartupReport {
    return this.#behind ? { kind: "journal-behind" } : super.startupCheck();
  }
}

/** Keeps the adoption in memory. */
class VolatileAdoption extends ScriptedRestoreEvidence {
  #adopted = false;
  override adoptVolume(): void {
    this.#adopted = true;
  }
  override startupCheck(): StartupReport {
    const report = super.startupCheck();
    if (this.#adopted && report.kind === "hold" && report.reason === "wrong-volume") {
      return { kind: "ok" };
    }
    return report;
  }
  override crash(): ScriptedRestoreEvidence {
    const reopened = new ScriptedRestoreEvidence();
    reopened.reportProblem("wrong-volume");
    return reopened;
  }
}

/** Takes adoption as the end of every check, so a behind journal goes unnoticed. */
class AdoptionSkipsTheComparison extends ScriptedRestoreEvidence {
  #adopted = false;
  override adoptVolume(): void {
    super.adoptVolume();
    this.#adopted = true;
  }
  override startupCheck(): StartupReport {
    return this.#adopted ? { kind: "ok" } : super.startupCheck();
  }
}

const over = (make: () => ScriptedRestoreEvidence) => () => run(() => subjectOver(make()));

const FAULTS: readonly {
  readonly name: string;
  readonly report: () => Promise<KitReport>;
  readonly caughtBy: string;
}[] = [
  {
    name: "keeps its evidence in memory",
    report: over(() => new VolatileEvidence()),
    caughtBy: "evidence is flushed before anything exposes the state",
  },
  {
    name: "never reports journal-behind",
    report: over(() => new NeverBehind()),
    caughtBy: "an older copy of the journal reports journal-behind",
  },
  {
    name: "compares only the head",
    report: over(() => new ComparesHeadsOnly()),
    caughtBy: "a journal with the same head and another history reports journal-behind",
  },
  {
    name: "reports a journal ahead of the evidence as behind",
    report: over(() => new BehindWhenAhead()),
    caughtBy: "a crash between commit and recordServed never reports journal-behind",
  },
  {
    name: "ignores acceptJournal",
    report: over(() => new IgnoresAccept()),
    caughtBy: "after acceptJournal the journal reports ok until it is replaced again",
  },
  {
    name: "reports the journal before a volume problem",
    report: over(() => new HoldComesLast()),
    caughtBy: "a volume or journal problem is reported first as a hold",
  },
  {
    name: "keeps a volume adoption in memory",
    report: over(() => new VolatileAdoption()),
    caughtBy: "adopting a volume ends wrong-volume durably",
  },
  {
    name: "skips the journal comparison after an adoption",
    report: over(() => new AdoptionSkipsTheComparison()),
    caughtBy: "after adoption the journal is compared with the evidence again",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches evidence that ${fault.name}`, async () => {
    const failed = await failedKitCases(fault.report);
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
