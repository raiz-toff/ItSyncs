import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { toSafeCount, toSeq } from "@obsidockd/protocol";
import type {
  AlertSink,
  AuthPort,
  DeleteGuardPort,
  DeviceStateView,
  DiskFinding,
  DiskFindingCategory,
  OwnerAlert,
  PlainFileResult,
  RestoreEvidencePort,
  RetentionPort,
  ServerStore,
  StartupReport,
} from "#src/index.js";

const CONTRACT = fileURLToPath(
  new URL("../../../../specs/001-sync-protocol/contracts/table-h-interfaces.md", import.meta.url),
);
const DATA_MODEL = fileURLToPath(
  new URL("../../../../specs/001-sync-protocol/data-model.md", import.meta.url),
);
const contract = readFileSync(CONTRACT, "utf8");

/** The method names the contract's code block gives an interface. */
function contractMethods(name: string): string[] {
  const start = contract.indexOf(`export interface ${name} {`);
  assert.ok(start >= 0, name);
  const end = contract.indexOf("\n}", start);
  return [...contract.slice(start, end).matchAll(/^ {2}(\w+)\(/gm)].map((m) => m[1] as string);
}

const NEVER = (): never => {
  throw new Error("not called");
};

// Each object below must satisfy its interface to compile, with no missing or extra method.
const store: ServerStore = {
  loadBoot: NEVER,
  readRequestFacts: NEVER,
  readOpFacts: NEVER,
  readPage: NEVER,
  readManifest: NEVER,
  readStateAt: NEVER,
  readDeviceStates: NEVER,
  storeContent: NEVER,
  commit: NEVER,
  applyPlainFile: NEVER,
  readPending: NEVER,
  scanDisk: NEVER,
  openUpload: NEVER,
  putChunk: NEVER,
  readContent: NEVER,
};
const retention: RetentionPort = { floor: NEVER, contentHeld: NEVER, runMaintenance: NEVER };
const evidence: RestoreEvidencePort = {
  startupCheck: NEVER,
  recordServed: NEVER,
  acceptJournal: NEVER,
  adoptVolume: NEVER,
};
const auth: AuthPort = { authenticate: NEVER, bindLineage: NEVER };
const guard: DeleteGuardPort = { consult: NEVER, consultDiskChanges: NEVER };
const alerts: AlertSink = { alert: NEVER };
const view: DeviceStateView = { devices: NEVER };

test("each server interface has exactly the methods the contract gives it", () => {
  const cases: [string, object][] = [
    ["ServerStore", store],
    ["RetentionPort", retention],
    ["RestoreEvidencePort", evidence],
    ["AuthPort", auth],
    ["DeleteGuardPort", guard],
    ["AlertSink", alerts],
    ["DeviceStateView", view],
  ];
  for (const [name, impl] of cases) {
    assert.deepEqual(Object.keys(impl), contractMethods(name), name);
  }
});

test("a store, a retention port and the guard may answer with a value or a promise", async () => {
  const sync: RetentionPort = {
    floor: () => toSeq(9007199254740993n),
    contentHeld: () => true,
    runMaintenance: () => undefined,
  };
  const later: RetentionPort = {
    floor: async () => toSeq(5n),
    contentHeld: async () => false,
    runMaintenance: async () => undefined,
  };
  assert.equal(sync.floor("v"), 9007199254740993n);
  assert.equal(await later.floor("v"), 5n);
  const guarded: DeleteGuardPort = {
    consult: () => ({ kind: "apply" }),
    consultDiskChanges: async () => ({ kind: "hold" }),
  };
  assert.deepEqual(guarded.consult({} as never), { kind: "apply" });
  assert.deepEqual(await guarded.consultDiskChanges({} as never), { kind: "hold" });
});

test("PlainFileResult and StartupReport are the contract's values", () => {
  const results: PlainFileResult[] = [
    { kind: "applied" },
    { kind: "waiting" },
    { kind: "failed", cause: "io" },
    { kind: "failed", cause: "disk-changed" },
  ];
  assert.equal(results.length, 4);
  const reports: StartupReport[] = [
    { kind: "ok" },
    { kind: "journal-behind" },
    { kind: "hold", reason: "wrong-volume" },
    { kind: "hold", reason: "journal-unusable" },
    { kind: "hold", reason: "rebuild-running" },
  ];
  assert.equal(reports.length, 5);
  assert.equal(toSafeCount(reports.length), 5);
});

// A record keyed by every DiskFinding category. A missing or extra category fails to compile.
const FINDINGS: Record<DiskFinding["category"], DiskFinding> = {
  "genuine-edit": {
    category: "genuine-edit",
    path: "a" as never,
    file: "f" as never,
    hash: "h" as never,
    size: 1,
  },
  "new-file": { category: "new-file", path: "a" as never, hash: "h" as never, size: 1 },
  "restored-old-copy": {
    category: "restored-old-copy",
    path: "a" as never,
    file: "f" as never,
    hash: "h" as never,
    matches: "r" as never,
  },
  emptied: { category: "emptied", path: "a" as never, file: "f" as never },
  missing: { category: "missing", path: "a" as never, file: "f" as never },
  unreadable: { category: "unreadable", path: "a" as never, file: null },
  symlink: { category: "symlink", path: "a" as never },
  "canonical-collision": {
    category: "canonical-collision",
    path: "a" as never,
    otherPath: "b" as never,
  },
};

test("the disk finding categories equal the data model's list, and each finding names its own", () => {
  const model = readFileSync(DATA_MODEL, "utf8");
  const row = model.split("\n").find((l) => l.startsWith("| `category` |"));
  assert.ok(row);
  const listed = [...(row.split("|")[2] as string).matchAll(/`([a-z-]+)`/g)].map((m) => m[1]);
  assert.deepEqual(Object.keys(FINDINGS).sort(), [...listed].sort());
  for (const [category, finding] of Object.entries(FINDINGS))
    assert.equal(finding.category, category);
  // The stored record can hold every category a finding reports.
  const stored: DiskFindingCategory[] = Object.keys(FINDINGS) as DiskFinding["category"][];
  assert.equal(stored.length, 8);
});

// A record keyed by every owner alert. A missing or extra alert fails to compile.
const ALERT_PHRASES = {
  quota: "quota",
  "plain-file-failure": "plain-file failure",
  "restore-suspected": "suspected restore",
  "unverified-value": "unverified value",
  "superseded-lineage": "superseded lineage",
  "lineage-replaced": "replaced lineage",
  "sequence-exhausted": "sequence exhaustion",
  "wrong-volume": "wrong volume",
  "journal-unusable": "unusable journal",
  "commit-recheck-exhausted": "commit recheck exhausted",
  "disk-changes-held": "disk changes held",
  "conflict-copy-paths-exhausted": "conflict-copy paths exhausted",
} satisfies Record<OwnerAlert["kind"], string>;

test("OwnerAlert covers each alert the contract lists, in its order", () => {
  const sentence = contract
    .split("\n")
    .find((l) => l.startsWith("`OwnerAlert` is a discriminated union"));
  assert.ok(sentence);
  const listed = sentence
    .replace(/^.*covering /, "")
    .replace(/\.$/, "")
    .split(/, (?:and )?| and /)
    .map((s) => s.trim());
  assert.deepEqual(Object.values(ALERT_PHRASES), listed);
});
