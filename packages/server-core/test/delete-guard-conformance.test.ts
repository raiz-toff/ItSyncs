import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationId, VaultId } from "@obsidockd/protocol";
import { createHarness, failedKitCases, type KitReport } from "@obsidockd/protocol/testing";
import type { DeleteRequest, DiskChangeBatch } from "#src/ports/index.js";
import {
  type BatchAnswer,
  type DeleteAnswer,
  type DeleteGuardSubject,
  runDeleteGuardConformance,
  ScriptedDeleteGuard,
} from "#src/testing/index.js";

interface DoubleSubject extends DeleteGuardSubject {
  readonly double: ScriptedDeleteGuard;
}

function subjectOver(
  double: ScriptedDeleteGuard,
  overrides: Partial<DeleteGuardSubject> = {},
): DoubleSubject {
  return {
    double,
    guard: double,
    scriptOperation: (operationId, answer) => double.scriptOperation(operationId, answer),
    scriptBatch: (batchId, answer) => double.scriptBatch(batchId, answer),
    ownerDecides: (operationId) => double.ownerDecides(operationId),
    devicePairsAgain: () => {},
    counted: (vault) => double.counted(vault),
    ...overrides,
  };
}

function run(
  make: () => DoubleSubject = () => subjectOver(new ScriptedDeleteGuard()),
  reopen: (subject: DoubleSubject) => DoubleSubject = (subject) =>
    subjectOver(subject.double.crash()),
): Promise<KitReport> {
  return runDeleteGuardConformance(
    createHarness<DeleteGuardSubject>({
      make,
      reopen: (subject) => reopen(subject as DoubleSubject),
    }),
  );
}

test("ScriptedDeleteGuard passes the kit", async () => {
  const report = await run();
  assert.equal(report.cases.length, 8);
});

test("the script is not durable, and the recorded answers are", () => {
  const guard = new ScriptedDeleteGuard();
  const operationId = "operation" as OperationId;
  guard.scriptBatch("unasked", { kind: "hold" });
  guard.scriptOperation(operationId, { kind: "apply" });
  guard.consult({ operationId, vault: "v" } as DeleteRequest);
  const reopened = guard.crash();
  assert.deepEqual(
    reopened.consultDiskChanges({ vault: "v", batchId: "unasked", edited: 0, created: 0 }),
    { kind: "apply" },
  );
  assert.equal(reopened.counted("v").operations, 1);
});

/** Counts every consultation, repeats included. */
class CountsRepeats extends ScriptedDeleteGuard {
  #extra = 0;
  override consult(request: DeleteRequest): DeleteAnswer {
    this.#extra++;
    return super.consult(request);
  }
  override counted(vault: VaultId) {
    const counts = super.counted(vault);
    return { ...counts, operations: Math.max(counts.operations, this.#extra) };
  }
}

/** Adds a batch's changes to the counts each time it is asked. */
class CountsBatchesAgain extends ScriptedDeleteGuard {
  #edited = 0;
  #created = 0;
  override consultDiskChanges(batch: DiskChangeBatch): BatchAnswer {
    this.#edited += batch.edited;
    this.#created += batch.created;
    return super.consultDiskChanges(batch);
  }
  override counted(vault: VaultId) {
    return { ...super.counted(vault), edited: this.#edited, created: this.#created };
  }
}

/** Answers from the current script every time. */
class AnswersFromTheScript extends ScriptedDeleteGuard {
  readonly #latest = new Map<OperationId, DeleteAnswer>();
  override scriptOperation(operationId: OperationId, answer: DeleteAnswer): void {
    this.#latest.set(operationId, answer);
    super.scriptOperation(operationId, answer);
  }
  override consult(request: DeleteRequest): DeleteAnswer {
    super.consult(request);
    return this.#latest.get(request.operationId) ?? { kind: "apply" };
  }
}

/** Holds a batch with no script. */
class HoldsUnknownBatches extends ScriptedDeleteGuard {
  override consultDiskChanges(batch: DiskChangeBatch): BatchAnswer {
    super.consultDiskChanges(batch);
    return { kind: "hold" };
  }
}

/** Keeps its answers and counts in memory, so a crash forgets them. */
class ForgetsOnCrash extends ScriptedDeleteGuard {
  override crash(): ScriptedDeleteGuard {
    return new ScriptedDeleteGuard();
  }
}

/** Keeps a hold even after the owner decided. */
class HoldsForever extends ScriptedDeleteGuard {
  override ownerDecides(): void {}
}

const FAULTS: readonly {
  readonly name: string;
  readonly report: () => Promise<KitReport>;
  readonly caughtBy: string;
}[] = [
  {
    name: "counts every repeat of an operation",
    report: () => run(() => subjectOver(new CountsRepeats())),
    caughtBy: "consult is idempotent per operation and counts once",
  },
  {
    name: "counts every repeat of a batch",
    report: () => run(() => subjectOver(new CountsBatchesAgain())),
    caughtBy: "consultDiskChanges is idempotent per batch and counts once",
  },
  {
    name: "changes its answer when the script changes",
    report: () => run(() => subjectOver(new AnswersFromTheScript())),
    caughtBy: "a hold stays valid until the owner decides",
  },
  {
    name: "holds a batch with no script",
    report: () => run(() => subjectOver(new HoldsUnknownBatches())),
    caughtBy: "consultDiskChanges returns the scripted answer and applies with no script",
  },
  {
    name: "forgets answers and counts in a crash",
    report: () => run(() => subjectOver(new ForgetsOnCrash())),
    caughtBy: "a crash and rescan never counts the same changes twice",
  },
  {
    name: "loses a hold answer in a crash",
    report: () => run(() => subjectOver(new ForgetsOnCrash())),
    caughtBy: "counts and hold answers survive a crash",
  },
  {
    name: "keeps a hold after the owner decided",
    report: () => run(() => subjectOver(new HoldsForever())),
    caughtBy: "a hold stays valid until the owner decides",
  },
  {
    name: "resets its counts when a device pairs again",
    report: () =>
      run(() => {
        const double = new ScriptedDeleteGuard();
        let reset = false;
        return subjectOver(double, {
          devicePairsAgain: () => {
            reset = true;
          },
          counted: (vault) =>
            reset ? { operations: 0, edited: 0, created: 0 } : double.counted(vault),
        });
      }),
    caughtBy: "re-pairing a device never resets a count",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches a guard that ${fault.name}`, async () => {
    const failed = await failedKitCases(fault.report);
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
