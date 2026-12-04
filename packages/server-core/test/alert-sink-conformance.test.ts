import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarness, failedKitCases, type KitReport } from "@obsidockd/protocol/testing";
import type { OwnerAlert } from "#src/ports/index.js";
import {
  type AlertSinkSubject,
  EVERY_OWNER_ALERT,
  RecordingAlertSink,
  runAlertSinkConformance,
} from "#src/testing/index.js";

function subjectOver(sink: RecordingAlertSink): AlertSinkSubject {
  return {
    sink,
    received: () => sink.alerts(),
    breakDisplay: () => sink.breakDisplay(),
  };
}

function run(
  make: () => AlertSinkSubject = () => subjectOver(new RecordingAlertSink()),
): Promise<KitReport> {
  return runAlertSinkConformance(
    createHarness<AlertSinkSubject>({ make, reopen: (subject) => subject }),
  );
}

test("RecordingAlertSink passes the kit", async () => {
  const report = await run();
  assert.equal(report.cases.length, 5);
});

test("the fixture holds every member of OwnerAlert once", () => {
  const kinds = EVERY_OWNER_ALERT.map((alert) => alert.kind);
  assert.equal(new Set(kinds).size, kinds.length);
  assert.equal(kinds.length, 12);
});

test("the sink shows each alert on its display", () => {
  const shown: OwnerAlert[] = [];
  const sink = new RecordingAlertSink((alert) => shown.push(alert));
  sink.alert({ kind: "wrong-volume" });
  assert.deepEqual(shown, [{ kind: "wrong-volume" }]);
});

test("a display that throws stays inside the sink", () => {
  const sink = new RecordingAlertSink(() => {
    throw new Error("the display failed");
  });
  assert.doesNotThrow(() => sink.alert({ kind: "wrong-volume" }));
  assert.equal(sink.alerts().length, 1);
});

/** Drops one member of the union. */
class DropsAKind extends RecordingAlertSink {
  override alert(alert: OwnerAlert): void {
    if (alert.kind !== "conflict-copy-paths-exhausted") super.alert(alert);
  }
}

/** Treats a repeat of the last alert as the same alert. */
class MergesRepeats extends RecordingAlertSink {
  #last: string | null = null;
  override alert(alert: OwnerAlert): void {
    const text = JSON.stringify(alert);
    if (text !== this.#last) super.alert(alert);
    this.#last = text;
  }
}

/** Keeps only the newest thousand alerts. */
class KeepsTheNewest extends RecordingAlertSink {
  override alerts(): readonly OwnerAlert[] {
    return super.alerts().slice(-1000);
  }
}

/** Shows the newest alert first. */
class Reverses extends RecordingAlertSink {
  override alerts(): readonly OwnerAlert[] {
    return [...super.alerts()].reverse();
  }
}

/** Keeps the caller's own object. */
class KeepsTheCallersObject extends RecordingAlertSink {
  readonly #kept: OwnerAlert[] = [];
  override alert(alert: OwnerAlert): void {
    this.#kept.push(alert);
  }
  override alerts(): readonly OwnerAlert[] {
    return this.#kept;
  }
}

/** Lets a failing display reach the core. */
class ThrowsWhenBroken extends RecordingAlertSink {
  #broken = false;
  override breakDisplay(): void {
    this.#broken = true;
  }
  override alert(alert: OwnerAlert): void {
    super.alert(alert);
    if (this.#broken) throw new Error("the display failed");
  }
}

const FAULTS: readonly {
  readonly name: string;
  readonly make: () => RecordingAlertSink;
  readonly caughtBy: string;
}[] = [
  {
    name: "drops one member of OwnerAlert",
    make: () => new DropsAKind(),
    caughtBy: "every member of OwnerAlert arrives once and in order",
  },
  {
    name: "merges a repeated alert",
    make: () => new MergesRepeats(),
    caughtBy: "a repeated alert is not merged away",
  },
  {
    name: "keeps only the newest alerts",
    make: () => new KeepsTheNewest(),
    caughtBy: "a long run of alerts is kept whole",
  },
  {
    name: "returns alerts out of order",
    make: () => new Reverses(),
    caughtBy: "every member of OwnerAlert arrives once and in order",
  },
  {
    name: "keeps the caller's object",
    make: () => new KeepsTheCallersObject(),
    caughtBy: "the record does not change when the caller reuses its alert",
  },
  {
    name: "throws into the core",
    make: () => new ThrowsWhenBroken(),
    caughtBy: "the sink never throws into the core",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches a sink that ${fault.name}`, async () => {
    const failed = await failedKitCases(() => run(() => subjectOver(fault.make())));
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
