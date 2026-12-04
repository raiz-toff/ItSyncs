import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  SelectiveSyncRules,
  StatusDetail,
  UserMessageDetail,
  VaultPath,
} from "@obsidockd/protocol";
import {
  createHarness,
  type DeviceCapabilitiesSubject,
  failedKitCases,
  runDeviceCapabilitiesConformance,
  runStatusSinkConformance,
  type SinkRecord,
  type StatusSinkSubject,
} from "@obsidockd/protocol/testing";
import { RecordingStatusSink, ScriptedDeviceCapabilities } from "#src/testing/index.js";

const path = (text: string): VaultPath => text as VaultPath;
const PATHS = ["a.md", "archive/a.md", "drafts/b.md", "bad:name.md"].map(path);
const SIZES = [0, 10, 11, 1000];

function subjectOver(capabilities: ScriptedDeviceCapabilities): DeviceCapabilitiesSubject {
  return {
    capabilities,
    source: capabilities,
    setRules: (rules) => capabilities.setRules(rules),
    paths: PATHS,
    sizes: SIZES,
  };
}

const scripted = () =>
  new ScriptedDeviceCapabilities({ unrepresentable: [path("bad:name.md")], maxFileSize: 10 });

function runCapabilities(make: () => DeviceCapabilitiesSubject) {
  return runDeviceCapabilitiesConformance(
    createHarness<DeviceCapabilitiesSubject>({ make, reopen: (subject) => subject }),
  );
}

test("ScriptedDeviceCapabilities passes the kit", async () => {
  const report = await runCapabilities(() => subjectOver(scripted()));
  assert.equal(report.cases.length, 4);
});

test("ScriptedDeviceCapabilities answers from its script", () => {
  const capabilities = scripted();
  assert.equal(capabilities.canRepresent(path("bad:name.md")), false);
  assert.equal(capabilities.canRepresent(path("a.md")), true);
  assert.equal(capabilities.fitsOnDevice(10), true);
  assert.equal(capabilities.fitsOnDevice(11), false);
  assert.equal(new ScriptedDeviceCapabilities().fitsOnDevice(2 ** 40), true);
});

class HeldRulesDecide extends ScriptedDeviceCapabilities {
  override inSelectiveSync(_rules: SelectiveSyncRules, p: VaultPath): boolean {
    return super.inSelectiveSync(this.selectiveSyncRules(), p);
  }
}

class PrefixMatch extends ScriptedDeviceCapabilities {
  override inSelectiveSync(rules: SelectiveSyncRules, p: VaultPath): boolean {
    return !rules.excludedFolders.some((folder) => p.startsWith(folder));
  }
}

class FirstRulesForever extends ScriptedDeviceCapabilities {
  #first: SelectiveSyncRules | null = null;
  override selectiveSyncRules(): SelectiveSyncRules {
    this.#first ??= super.selectiveSyncRules();
    return this.#first;
  }
}

class SharedRules extends ScriptedDeviceCapabilities {
  readonly #rules: { excludedFolders: VaultPath[] } = { excludedFolders: [] };
  override selectiveSyncRules(): SelectiveSyncRules {
    return this.#rules;
  }
  override setRules(rules: SelectiveSyncRules): void {
    this.#rules.excludedFolders = [...rules.excludedFolders];
  }
}

class Flaky extends ScriptedDeviceCapabilities {
  #calls = 0;
  override fitsOnDevice(size: number): boolean {
    this.#calls++;
    return this.#calls <= SIZES.length && super.fitsOnDevice(size);
  }
}

const CAPABILITY_FAULTS: readonly {
  name: string;
  make: () => ScriptedDeviceCapabilities;
  caughtBy: string;
}[] = [
  {
    name: "gives a different answer on a later call",
    make: () => new Flaky({ maxFileSize: 10 }),
    caughtBy: "the same arguments always give the same answer",
  },
  {
    name: "reads the held rules instead of its argument",
    make: () => new HeldRulesDecide(),
    caughtBy: "an answer depends on its arguments and not on the rules currently held",
  },
  {
    name: "excludes a folder that only shares a name prefix",
    make: () => new PrefixMatch(),
    caughtBy: "a file inside an excluded folder is outside selective sync",
  },
  {
    name: "keeps returning the first rules it read",
    make: () => new FirstRulesForever(),
    caughtBy: "selectiveSyncRules returns the rules current when it is called",
  },
  {
    name: "changes rules it already returned",
    make: () => new SharedRules(),
    caughtBy: "selectiveSyncRules returns the rules current when it is called",
  },
];

for (const fault of CAPABILITY_FAULTS) {
  test(`the capabilities kit catches an implementation that ${fault.name}`, async () => {
    const failed = await failedKitCases(() => runCapabilities(() => subjectOver(fault.make())));
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}

function sinkSubject(sink: RecordingStatusSink): StatusSinkSubject {
  return {
    sink,
    received: () => sink.received(),
    breakDisplay: () =>
      sink.setDisplay(() => {
        throw new Error("the display failed");
      }),
  };
}

function runSink(make: () => StatusSinkSubject) {
  return runStatusSinkConformance(
    createHarness<StatusSinkSubject>({ make, reopen: (subject) => subject }),
  );
}

test("RecordingStatusSink passes the kit", async () => {
  const report = await runSink(() => sinkSubject(new RecordingStatusSink()));
  assert.equal(report.cases.length, 5);
});

test("RecordingStatusSink shows each message to the display", () => {
  const sink = new RecordingStatusSink();
  const shown: SinkRecord[] = [];
  sink.setDisplay((record) => shown.push(record));
  sink.notify("code", { path: null, file: null, reason: null });
  assert.deepEqual(shown, sink.received());
});

type Status = Parameters<RecordingStatusSink["status"]>[0];

/** Builds a sink from replacement `received` and call behaviour. */
function sinkFault(options: {
  received?: (records: readonly SinkRecord[]) => readonly SinkRecord[];
  sink?: () => RecordingStatusSink;
  breakDisplay?: (sink: RecordingStatusSink) => void;
}): () => StatusSinkSubject {
  return () => {
    const sink = options.sink?.() ?? new RecordingStatusSink();
    return {
      sink,
      received: () => (options.received ?? ((records) => records))(sink.received()),
      breakDisplay: () => options.breakDisplay?.(sink),
    };
  };
}

class ThrowingSink extends RecordingStatusSink {
  #broken = false;
  break(): void {
    this.#broken = true;
  }
  override status(state: Status, detail: StatusDetail): void {
    super.status(state, detail);
    if (this.#broken) throw new Error("the display failed");
  }
}

class AliasingSink extends RecordingStatusSink {
  readonly #kept: SinkRecord[] = [];
  override status(state: Status, detail: StatusDetail): void {
    this.#kept.push({ kind: "status", state, detail });
  }
  override notify(code: string, detail: UserMessageDetail): void {
    this.#kept.push({ kind: "notify", code, detail });
  }
  override received(): readonly SinkRecord[] {
    return this.#kept;
  }
}

class BoundedSink extends RecordingStatusSink {
  override received(): readonly SinkRecord[] {
    return super.received().slice(-1000);
  }
}

const SINK_FAULTS: readonly { name: string; make: () => StatusSinkSubject; caughtBy: string }[] = [
  {
    name: "merges repeated statuses",
    make: sinkFault({
      received: (records) =>
        records.filter((r, i) => JSON.stringify(r) !== JSON.stringify(records[i - 1])),
    }),
    caughtBy: "a repeated status or notification is not merged away",
  },
  {
    name: "keeps statuses and notifications in separate orders",
    make: sinkFault({
      received: (records) => [
        ...records.filter((r) => r.kind === "status"),
        ...records.filter((r) => r.kind === "notify"),
      ],
    }),
    caughtBy: "every status and notification arrives once and in order",
  },
  {
    name: "delivers a message twice",
    make: sinkFault({ received: (records) => records.flatMap((r) => [r, r]) }),
    caughtBy: "every status and notification arrives once and in order",
  },
  {
    name: "drops old messages from a long run",
    make: sinkFault({ sink: () => new BoundedSink() }),
    caughtBy: "a long run of messages is kept whole",
  },
  {
    name: "keeps a live reference to the caller's detail",
    make: sinkFault({ sink: () => new AliasingSink() }),
    caughtBy: "the record does not change when the caller reuses its detail",
  },
  {
    name: "throws when the display fails",
    make: sinkFault({
      sink: () => new ThrowingSink(),
      breakDisplay: (sink) => (sink as ThrowingSink).break(),
    }),
    caughtBy: "the sink never throws into the core",
  },
];

for (const fault of SINK_FAULTS) {
  test(`the status kit catches a sink that ${fault.name}`, async () => {
    const failed = await failedKitCases(() => runSink(fault.make));
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
