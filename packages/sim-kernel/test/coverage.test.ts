import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CHECK_ORDER, OUTCOMES, type Outcome, type VaultPath } from "@obsidockd/protocol";
import {
  COVERAGE_FLOOR,
  checkCoverageFloor,
  coverageCatalogue,
  isReachableOrigin,
  ledgerCoverage,
  sumCoverage,
  TABLE_R_SKIP_RULES,
  unobservedCoverageReason,
} from "#src/coverage.js";
import { FAULT_IDS } from "#src/faults/registry.js";
import { GhostLedger, type LedgerLog } from "#src/ghost/ledger.js";
import { profileForSeed } from "#src/profiles.js";
import { runSeedReport } from "#src/run-seed.js";

// The spec's tables, restated here by hand so the catalogue is checked against the spec and not
// against itself.
const SPEC_ROWS: Record<string, readonly string[]> = {
  E: ["1", "2", "3", "4", "5"],
  M: ["1", "2", "3", "4", "5"],
  C: ["1", "1a", "2", "3", "4", "5"],
  V: ["1", "2", "2a", "3", "4", "5", "6", "7"],
  B: ["1", "2", "3", "4", "5", "6"],
  D: ["1", "2", "3", "4", "5"],
  K: ["1", "1a", "2", "3", "4", "5", "6", "7"],
};

// Section 9's table of reachable table, row and origin combinations.
const SECTION_9 = [
  "E:1-5@device",
  "E:2-5@owner",
  "E:1-5@web",
  "E:1-5@api",
  "E:2-5@disk",
  "V:1,2,2a,3-7@device",
  "V:1,2,2a,3-7@web",
  "V:1,2,2a,3-7@api",
  "D:1-5@device",
  "D:2,3,5@owner",
  "D:1-5@web",
  "D:1-5@api",
];

function expandSection9(): string[] {
  const keys: string[] = [];
  for (const entry of SECTION_9) {
    const [table, rest] = entry.split(":") as [string, string];
    const [rows, origin] = rest.split("@") as [string, string];
    for (const part of rows.split(",")) {
      const range = part.split("-");
      if (range.length === 1) keys.push(`table:${table}:${part}@${origin}`);
      else {
        for (
          let row = Number.parseInt(range[0] ?? "", 10);
          row <= Number.parseInt(range[1] ?? "", 10);
          row++
        ) {
          keys.push(`table:${table}:${row}@${origin}`);
        }
      }
    }
  }
  return keys;
}

describe("coverage catalogue", () => {
  const catalogue = coverageCatalogue();

  test("lists every item once", () => {
    assert.equal(new Set(catalogue).size, catalogue.length);
  });

  test("holds every row of Tables E, M, C, V, B, D and K", () => {
    const rows = catalogue.filter((item) => /^table:[A-Z]:[0-9a-z]+$/.test(item));
    const expected = Object.entries(SPEC_ROWS).flatMap(([table, list]) =>
      list.map((row) => `table:${table}:${row}`),
    );
    assert.deepEqual(rows, expected);
  });

  test("holds exactly section 9's reachable table, row and origin combinations", () => {
    const origins = catalogue.filter((item) => item.includes("@"));
    assert.deepEqual([...origins].sort(), expandSection9().sort());
    // The combinations the contract excludes.
    for (const excluded of [
      "table:E:1@disk",
      "table:E:1@owner",
      "table:V:4@disk",
      "table:V:7@owner",
      "table:D:1@owner",
      "table:D:4@owner",
      "table:D:5@disk",
      "table:M:1@device",
      "table:C:5@web",
    ]) {
      assert.ok(!catalogue.includes(excluded), `${excluded} is not reachable`);
    }
    assert.equal(isReachableOrigin("D", "4", "owner"), false);
    assert.equal(isReachableOrigin("D", "5", "owner"), true);
    assert.equal(isReachableOrigin("C", "5", "device"), false);
  });

  test("holds every outcome, check, the 4b branch, skip rules and fault and operation pair", () => {
    for (const outcome of OUTCOMES) assert.ok(catalogue.includes(`outcome:${outcome}`));
    for (const check of CHECK_ORDER) assert.ok(catalogue.includes(`check:R:${check}`));
    assert.ok(!catalogue.includes("check:R:9"), "check 9 is unused");
    assert.ok(catalogue.includes("check:R:4b-check-differs"));
    for (const rule of TABLE_R_SKIP_RULES) assert.ok(catalogue.includes(`skip:R:${rule}`));
    const kinds = [
      "create",
      "edit",
      "merge",
      "conflict-copy",
      "move",
      "folder-move",
      "delete",
      "reconcile-offer",
    ];
    for (const fault of FAULT_IDS) {
      for (const kind of kinds) assert.ok(catalogue.includes(`fault-op:${fault}:${kind}`));
    }
    const rows = Object.values(SPEC_ROWS).reduce((n, list) => n + list.length, 0);
    assert.equal(
      catalogue.length,
      rows +
        expandSection9().length +
        OUTCOMES.length +
        CHECK_ORDER.length +
        1 +
        TABLE_R_SKIP_RULES.length +
        FAULT_IDS.length * kinds.length,
    );
  });
});

describe("coverage floor", () => {
  const catalogue = coverageCatalogue();
  const all = (count: number) => Object.fromEntries(catalogue.map((item) => [item, count]));

  test("is met when every item occurred at least 5 times", () => {
    assert.equal(COVERAGE_FLOOR, 5);
    const report = checkCoverageFloor(all(5));
    assert.equal(report.met, true);
    assert.deepEqual(report.missing, []);
    assert.deepEqual(report.unobserved, []);
    assert.equal(report.items, catalogue.length);
  });

  test("fails on one item that occurred 4 times, and names it", () => {
    const report = checkCoverageFloor({ ...all(9), "table:K:1a": 4 });
    assert.equal(report.met, false);
    assert.deepEqual(report.missing, [{ item: "table:K:1a", count: 4 }]);
  });

  test("keeps items the kernel cannot count apart, and they still fail the floor", () => {
    const report = checkCoverageFloor({ ...all(5), "skip:R:cold-start-begin-skips-7": 0 });
    assert.equal(report.met, false);
    assert.deepEqual(report.missing, []);
    assert.equal(report.unobserved.length, 1);
    assert.equal(report.unobserved[0]?.item, "skip:R:cold-start-begin-skips-7");
    assert.ok(report.unobserved[0]?.unobserved);
  });

  test("an empty run fails with every item short", () => {
    const report = checkCoverageFloor({});
    assert.equal(report.missing.length + report.unobserved.length, catalogue.length);
  });

  test("states which items cannot be counted yet", () => {
    assert.notEqual(unobservedCoverageReason("outcome:retry-later"), null);
    assert.notEqual(unobservedCoverageReason("check:R:4a"), null);
    assert.notEqual(unobservedCoverageReason("fault-op:message-loss:edit"), null);
    assert.notEqual(unobservedCoverageReason("table:E:3@disk"), null);
    assert.equal(unobservedCoverageReason("fault-op:device-crash:edit"), null);
    assert.equal(unobservedCoverageReason("table:E:4@disk"), null);
    assert.equal(unobservedCoverageReason("check:R:4b"), null);
    assert.equal(unobservedCoverageReason("outcome:committed"), null);
  });

  test("sums runs key by key", () => {
    assert.deepEqual(sumCoverage([{ a: 1, b: 2 }, { b: 3 }, {}]), { a: 1, b: 5 });
  });
});

// Hand-built ledgers.

type Log = { -readonly [K in keyof LedgerLog]: unknown[] };

function emptyLog(): Log {
  return Object.fromEntries(
    Object.keys(new GhostLedger().log).map((key) => [key, []]),
  ) as unknown as Log;
}

let clock = 0;
let ids = 0;

function decision(
  log: Log,
  kind: string,
  outcome: Outcome,
  fields: Record<string, unknown> = {},
): string {
  const operationId = (fields.operationId as string | undefined) ?? `op-${++ids}`;
  log.decisions.push({
    at: ++clock,
    generation: 0,
    device: "A",
    operationId,
    kind,
    outcome,
    file: "F1",
    path: "notes/a.md",
    contentHash: null,
    base: "R1",
    epoch: "E1",
    holdId: null,
    revisions: [],
    ...fields,
  });
  return operationId;
}

function sent(log: Log, operationId: string, kind: string, fields: Record<string, unknown> = {}) {
  log.sent.push({
    at: ++clock,
    device: "A",
    operationId,
    kind,
    file: "F1",
    path: null,
    base: "R1",
    contentHash: null,
    deviceVersionHash: null,
    members: [],
    provenance: null,
    fromQueuedOperation: false,
    ...fields,
  });
}

function commit(log: Log, operationId: string, revisions: Record<string, unknown>[]) {
  log.commits.push({
    at: ++clock,
    generation: 0,
    epoch: "E1",
    seq: 0n,
    check: "c",
    kind: "edit",
    operationId,
    revisions: revisions.map((revision) => ({
      revisionId: `R-${++ids}`,
      file: "F1",
      ordinal: 0,
      contentHash: "h1",
      path: "notes/a.md",
      state: "live",
      origin: "device",
      role: "current",
      ...revision,
    })),
    plainChangePaths: [],
  });
}

const context = {
  inSyncedSet: (path: VaultPath) => !path.startsWith("outside/"),
  mergeability: (path: VaultPath): "mergeable" | "opaque" =>
    path.endsWith(".md") ? "mergeable" : "opaque",
};

function counted(log: Log) {
  return ledgerCoverage(log as unknown as LedgerLog, context);
}

describe("counting from the ghost ledger", () => {
  test("an edit's outcome names its Table E row and the device origin", () => {
    const log = emptyLog();
    decision(log, "edit", "base-unknown");
    decision(log, "edit", "revived");
    decision(log, "edit", "already-present");
    decision(log, "edit", "committed");
    decision(log, "edit", "stale");
    const counts = counted(log);
    for (const row of ["1", "2", "3", "4", "5"]) {
      assert.equal(counts[`table:E:${row}`], 1, `row ${row}`);
      assert.equal(counts[`table:E:${row}@device`], 1, `row ${row} for a device`);
    }
    assert.equal(counts["outcome:stale"], 1);
  });

  test("a create refused outside the synced set is row 1a, and inside it row 1", () => {
    const log = emptyLog();
    const inside = decision(log, "create", "path-rejected");
    sent(log, inside, "create", { path: "notes/x.md" });
    const outside = decision(log, "create", "path-rejected");
    sent(log, outside, "create", { path: "outside/x.md" });
    const counts = counted(log);
    assert.equal(counts["table:C:1"], 1);
    assert.equal(counts["table:C:1a"], 1);
  });

  test("a refused merge is row 3 for an opaque file type and row 4 otherwise", () => {
    const log = emptyLog();
    decision(log, "merge", "merge-rejected", { path: "image.png" });
    decision(log, "merge", "merge-rejected", { path: "notes/a.md" });
    const counts = counted(log);
    assert.equal(counts["table:M:3"], 1);
    assert.equal(counts["table:M:4"], 1);
  });

  test("a move out of the synced set is row 2a, and a stale move splits rows 3 and 5", () => {
    const log = emptyLog();
    const out = decision(log, "move", "committed");
    sent(log, out, "move", { path: "outside/a.md" });
    const held = decision(log, "move", "delete-held", { holdId: "H9" });
    sent(log, held, "move", { path: "notes/b.md" });
    const plain = decision(log, "move", "move-stale");
    sent(log, plain, "move", { path: "notes/c.md" });
    commit(log, "op-delete", [{ state: "deleted" }]);
    const afterDelete = decision(log, "move", "move-stale");
    sent(log, afterDelete, "move", { path: "notes/d.md" });
    const counts = counted(log);
    assert.equal(counts["table:V:2a"], 2);
    assert.equal(counts["table:V:2a@device"], 2);
    assert.equal(counts["table:V:5"], 1);
    assert.equal(counts["table:V:3"], 1);
  });

  test("an offer acknowledged at another path names the conflict copy, row 3", () => {
    const log = emptyLog();
    const copy = decision(log, "reconcile-offer", "already-present", { path: "notes/a (copy).md" });
    sent(log, copy, "reconcile-offer", { path: "notes/a.md" });
    const same = decision(log, "reconcile-offer", "already-present", { path: "notes/a.md" });
    sent(log, same, "reconcile-offer", { path: "notes/a.md" });
    const counts = counted(log);
    assert.equal(counts["table:K:3"], 1);
    assert.equal(counts["table:K:2"], 1);
  });

  test("a web change is matched by the base its initiator read", () => {
    const log = emptyLog();
    log.serverOriginChanges.push({
      at: ++clock,
      origin: "web",
      action: "edit",
      path: "notes/a.md",
      base: "R7",
      contentHash: null,
      toPath: null,
      file: "F1",
    });
    decision(log, "edit", "base-unknown", { device: null, base: "R7" });
    const counts = counted(log);
    assert.equal(counts["table:E:1@web"], 1);
  });

  test("an owner's Accept of a held delete counts for the owner, and row 4 never does", () => {
    const log = emptyLog();
    const operationId = decision(log, "delete", "delete-held", { holdId: "H1" });
    log.ownerActions.push({ at: ++clock, action: "accept", target: "H1" });
    decision(log, "delete", "committed", { operationId, holdId: "H1" });
    const counts = counted(log);
    assert.equal(counts["table:D:4@device"], 1);
    assert.equal(counts["table:D:5@owner"], 1);
    assert.equal(counts["table:D:5@device"], undefined);
  });

  test("a combination outside section 9 is kept apart and is never a floor item", () => {
    const log = emptyLog();
    const operationId = decision(log, "delete", "delete-held", { holdId: "H2" });
    log.ownerActions.push({ at: ++clock, action: "accept", target: "H2" });
    decision(log, "delete", "delete-held", { operationId, holdId: "H2" });
    decision(log, "delete", "base-unknown", { operationId, holdId: "H2" });
    const counts = counted(log);
    assert.equal(counts["unreachable:table:D:1@owner"], 1);
    assert.equal(counts["table:D:1@owner"], undefined);
  });

  test("disk and owner revisions with no operation record count Table E rows 2 and 4", () => {
    const log = emptyLog();
    commit(log, "op-1", [{ contentHash: "h1" }]);
    decision(log, "create", "committed", { operationId: "op-1" });
    commit(log, "disk-1", [{ contentHash: "h2", origin: "server-disk" }]);
    commit(log, "op-2", [{ state: "deleted" }]);
    decision(log, "delete", "committed", { operationId: "op-2" });
    commit(log, "restore-1", [{ contentHash: "h3", origin: "restore" }]);
    const counts = counted(log);
    assert.equal(counts["table:E:4@disk"], 1);
    assert.equal(counts["table:E:2@owner"], 1);
    assert.equal(counts["table:E:4"], 1);
    assert.equal(counts["table:E:2"], 1);
  });

  test("a rejection counts its Table R check, and identity-conflict counts neither 4a nor 6", () => {
    const log = emptyLog();
    for (const code of ["cursor-outside-history", "request-duplicate", "nonce-regressed"]) {
      log.rejections.push({ at: ++clock, device: "A", code, before: null, after: null });
    }
    log.rejections.push({ at: ++clock, device: "A", code: "identity-conflict" });
    const counts = counted(log);
    assert.equal(counts["check:R:4b"], 1);
    assert.equal(counts["check:R:7"], 2);
    assert.equal(counts["check:R:4a"], undefined);
    assert.equal(counts["check:R:6"], undefined);
  });

  test("a crash counts against an operation only between its first send and its outcome", () => {
    const log = emptyLog();
    sent(log, "op-in", "edit");
    log.crashes.push({ at: ++clock, device: "A", discardedVersions: [] });
    log.crashes.push({ at: ++clock, device: "B", discardedVersions: [] });
    decision(log, "edit", "committed", { operationId: "op-in" });
    log.crashes.push({ at: ++clock, device: "A", discardedVersions: [] });
    sent(log, "op-out", "delete");
    decision(log, "delete", "committed", { operationId: "op-out" });
    const counts = counted(log);
    assert.equal(counts["fault-op:device-crash:edit"], 1);
    assert.equal(counts["fault-op:device-crash:delete"], undefined);
  });
});

test("a short random run reports only floor items, its own crash points and unreachable ones", () => {
  const seed = 0;
  const report = runSeedReport({ seed, profile: profileForSeed(seed) }, { maxActions: 3 });
  const catalogue = new Set(coverageCatalogue());
  const keys = Object.keys(report.result.coverage);
  assert.ok((report.result.coverage["outcome:committed"] ?? 0) > 0);
  for (const key of keys) {
    assert.ok(
      catalogue.has(key) || key.startsWith("crash-point:") || key.startsWith("unreachable:"),
      key,
    );
  }
});
