import assert from "node:assert/strict";
import { test } from "node:test";
import { type ContentHash, type Seq, toSeq, type VaultId } from "@obsidockd/protocol";
import {
  createHarness,
  failedKitCases,
  type KitReport,
  type Protection,
} from "@obsidockd/protocol/testing";
import type { RetentionPort } from "#src/ports/index.js";
import {
  type RetainedContent,
  type RetentionSubject,
  runRetentionConformance,
  ScriptedRetention,
} from "#src/testing/index.js";

interface DoubleSubject extends RetentionSubject {
  readonly double: ScriptedRetention;
}

function subjectOver(
  double: ScriptedRetention,
  retention: RetentionPort = double,
  overrides: Partial<RetentionSubject> = {},
): DoubleSubject {
  return {
    double,
    retention,
    addContent: (vault, content) => double.addContent(vault, content),
    proposeFloor: (vault, floor) => double.proposeFloor(vault, toSeq(floor)),
    deleteUndoPoint: (vault, id) => double.deleteUndoPoint(vault, id),
    setQuotaReached: (vault, reached) => double.setQuotaReached(vault, reached),
    ...overrides,
  };
}

function protect(subject: RetentionSubject, protection: Protection): void {
  const { double } = subject as DoubleSubject;
  if (protection.kind === "retention-pin") double.pin(protection.vault, protection.hash);
  else double.addUndoPoint(protection.vault, protection.undoPointId, protection.revisions);
}

function run(
  make: () => DoubleSubject = () => subjectOver(new ScriptedRetention()),
  reopen: (subject: DoubleSubject) => DoubleSubject = (subject) =>
    subjectOver(subject.double.crash()),
  protection: (subject: RetentionSubject, protection: Protection) => void = protect,
): Promise<KitReport> {
  return runRetentionConformance(
    createHarness<RetentionSubject>({
      make,
      reopen: (subject) => reopen(subject as DoubleSubject),
      protect: protection,
    }),
  );
}

test("ScriptedRetention passes the kit", async () => {
  const report = await run();
  assert.equal(report.cases.length, 10);
});

test("a pin lasts exactly the window after it and then lets the content go", () => {
  const retention = new ScriptedRetention();
  const hash = "sha256:pinned" as ContentHash;
  retention.addContent("v", { hash, role: "expendable" });
  retention.pin("v", hash);
  retention.runMaintenance("v");
  assert.equal(retention.contentHeld("v", hash), true);
  retention.runMaintenance("v");
  assert.equal(retention.contentHeld("v", hash), false);
});

test("a new epoch may start a lower floor", () => {
  const retention = new ScriptedRetention();
  retention.proposeFloor("v", toSeq(9n));
  retention.runMaintenance("v");
  retention.startEpoch("v", toSeq(2n));
  assert.equal(retention.floor("v"), toSeq(2n));
});

test("the double tells its store what it removed and where the floor went", () => {
  const removed: ContentHash[] = [];
  const floors: Seq[] = [];
  const held = new Set<ContentHash>(["sha256:loose" as ContentHash]);
  const retention = new ScriptedRetention({
    source: { contentHeld: (_vault, hash) => held.has(hash) },
    onRemove: (_vault, hash) => {
      removed.push(hash);
      held.delete(hash);
    },
    onFloor: (_vault, floor) => floors.push(floor),
  });
  const hash = "sha256:loose" as ContentHash;
  retention.addContent("v", { hash, role: "expendable" });
  retention.proposeFloor("v", toSeq(3n));
  retention.runMaintenance("v");
  assert.deepEqual(removed, [hash]);
  assert.deepEqual(floors, [toSeq(3n)]);
  assert.equal(retention.contentHeld("v", hash), false);
});

test("FR-012: each maintenance run ends by asking the store to compact that vault's journal", () => {
  const events: string[] = [];
  const retention = new ScriptedRetention({
    onFloor: (vault) => events.push(`floor ${vault}`),
    compact: (vault) => events.push(`compact ${vault}`),
  });
  retention.proposeFloor("v", toSeq(3n));
  retention.runMaintenance("v");
  retention.runMaintenance("w");
  assert.deepEqual(events, ["floor v", "compact v", "compact w"]);
});

/** Forgets every pin as soon as it is taken. */
const ignoresPins = (subject: RetentionSubject, protection: Protection): void => {
  if (protection.kind === "undo-point") protect(subject, protection);
};

/** Keeps pins in memory, so a crash forgets them. */
class VolatilePins extends ScriptedRetention {
  readonly #pins = new Set<ContentHash>();
  override pin(_vault: VaultId, hash: ContentHash): void {
    this.#pins.add(hash);
    super.addContent(_vault, { hash, role: "current" });
  }
  override crash(): ScriptedRetention {
    const reopened = new VolatilePins();
    return reopened;
  }
}

/** Treats every vault's pin as covering the hash everywhere. */
class PinsAcrossVaults extends ScriptedRetention {
  readonly #pinned = new Set<ContentHash>();
  override pin(vault: VaultId, hash: ContentHash): void {
    this.#pinned.add(hash);
    super.pin(vault, hash);
  }
  override addContent(vault: VaultId, content: RetainedContent): void {
    super.addContent(vault, content);
  }
  override contentHeld(vault: VaultId, hash: ContentHash): boolean {
    return this.#pinned.has(hash) || super.contentHeld(vault, hash);
  }
}

/** Ends undo-point protection after a fixed number of windows. */
class ExpiringUndoPoints extends ScriptedRetention {
  #runs = 0;
  readonly #points: { vault: VaultId; id: string }[] = [];
  override addUndoPoint(vault: VaultId, id: string, revisions: readonly never[]): void {
    this.#points.push({ vault, id });
    super.addUndoPoint(vault, id, revisions);
  }
  override runMaintenance(vault: VaultId): void {
    this.#runs++;
    if (this.#runs > 3)
      for (const point of this.#points) super.deleteUndoPoint(point.vault, point.id);
    super.runMaintenance(vault);
  }
}

/** Drops undo points once the quota is reached. */
class QuotaEvictsUndoPoints extends ScriptedRetention {
  readonly #points: { vault: VaultId; id: string }[] = [];
  override addUndoPoint(vault: VaultId, id: string, revisions: readonly never[]): void {
    this.#points.push({ vault, id });
    super.addUndoPoint(vault, id, revisions);
  }
  override setQuotaReached(vault: VaultId, reached: boolean): void {
    if (reached) for (const point of this.#points) super.deleteUndoPoint(point.vault, point.id);
    super.setQuotaReached(vault, reached);
  }
}

/** Keeps content whose undo point was deleted. */
class NeverReleases extends ScriptedRetention {
  override deleteUndoPoint(): void {}
}

/** Lets a lower proposal through. */
class FloorFalls extends ScriptedRetention {
  override proposeFloor(vault: VaultId, floor: Seq): void {
    this.startEpoch(vault, floor < this.floor(vault) ? floor : this.floor(vault));
    super.proposeFloor(vault, floor);
  }
}

/** Removes a conflict copy along with expendable content. */
class RemovesConflictCopies extends ScriptedRetention {
  override addContent(vault: VaultId, content: RetainedContent): void {
    const role = content.role === "conflict-copy" ? "expendable" : content.role;
    super.addContent(vault, { ...content, role });
  }
}

/** Removes a base revision the floor has not passed. */
class RemovesBases extends ScriptedRetention {
  override addContent(vault: VaultId, content: RetainedContent): void {
    const role = content.role === "base" ? "expendable" : content.role;
    super.addContent(vault, { ...content, role });
  }
}

/** Keeps everything, so nothing it says about protection can be believed. */
class NeverRemoves extends ScriptedRetention {
  override runMaintenance(): void {}
}

const over = (make: () => ScriptedRetention) => () => run(() => subjectOver(make()));

const FAULTS: readonly {
  readonly name: string;
  readonly report: () => Promise<KitReport>;
  readonly caughtBy: string;
}[] = [
  {
    name: "removes nothing at all",
    report: over(() => new NeverRemoves()),
    caughtBy: "unprotected content is removed, so the protections below mean something",
  },
  {
    name: "ignores a pin",
    report: () => run(undefined, undefined, ignoresPins),
    caughtBy: "pinned content stays held for one further retention window",
  },
  {
    name: "keeps pins only in memory",
    report: () =>
      run(
        () => subjectOver(new VolatilePins()),
        (subject) => subjectOver(subject.double.crash()),
      ),
    caughtBy: "a pin survives a crash",
  },
  {
    name: "lets a pin in one vault cover another vault",
    report: over(() => new PinsAcrossVaults()),
    caughtBy: "a pin in one vault does not protect another vault's content",
  },
  {
    name: "expires undo points",
    report: over(() => new ExpiringUndoPoints()),
    caughtBy: "an undo point's revisions stay readable with no automatic expiry",
  },
  {
    name: "evicts undo points at the quota",
    report: over(() => new QuotaEvictsUndoPoints()),
    caughtBy: "reaching a quota never removes an undo point's content",
  },
  {
    name: "never releases a deleted undo point",
    report: over(() => new NeverReleases()),
    caughtBy: "deleting an undo point releases its protection",
  },
  {
    name: "lowers the floor",
    report: over(() => new FloorFalls()),
    caughtBy: "the floor never decreases within an epoch",
  },
  {
    name: "removes conflict copies",
    report: over(() => new RemovesConflictCopies()),
    caughtBy: "retention never removes current, conflict-copy or held-delete content",
  },
  {
    name: "removes a base revision a device may name",
    report: over(() => new RemovesBases()),
    caughtBy: "a base revision a device at or above the floor may name stays",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches a retention that ${fault.name}`, async () => {
    const failed = await failedKitCases(fault.report);
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
