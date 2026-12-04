import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  decodeResponse,
  encodeResponse,
  missingRejectionFields,
  missingResultFields,
  type OperationResult,
  OUTCOMES,
  type Outcome,
  type PushResponse,
  RESULT_FIELD_RULES,
  type ResultField,
  toCounter,
} from "#src/index.js";
import {
  CHECK1,
  EPOCH1,
  FILE1,
  FILE2,
  HASH1,
  HOLD1,
  OP1,
  path,
  position,
  REV1,
  REV2,
  ref,
  TAG1,
} from "./fixtures.js";

const WIRE = fileURLToPath(
  new URL("../../../../specs/001-sync-protocol/contracts/wire-protocol.md", import.meta.url),
);

/** One value for every field a result can carry. */
const SAMPLE: Required<Omit<OperationResult, "operationId" | "outcome">> = {
  revision: ref(REV1),
  contentHash: HASH1,
  deviceVersionRevision: ref(REV2),
  position: position(9007199254740993n),
  file: FILE1,
  currentPath: path("notes/a.md"),
  copy: { file: FILE2, path: path("notes/a (copy).md"), revision: ref(REV2) },
  holdId: HOLD1,
  skippedMembers: [FILE2],
  collidingPaths: [path("Notes/A.md")],
  missingContent: [HASH1],
  reason: "because",
};

/** A result holding exactly the named fields. */
function resultWith(outcome: Outcome, fields: readonly ResultField[]): OperationResult {
  const result: Record<string, unknown> = { operationId: OP1, outcome };
  for (const f of fields) result[f] = SAMPLE[f];
  return result as unknown as OperationResult;
}

function pushOf(result: OperationResult): PushResponse {
  return {
    version: 1,
    kind: "push-result",
    epoch: EPOCH1,
    signedEpoch: null,
    requestCounter: toCounter(2n),
    results: [result],
    seen: position(100n),
  };
}

/** The wire form of each field, written out by hand and never taken from the encoder. */
const WIRE_SAMPLE: Record<ResultField, unknown> = {
  revision: { revision: REV1, epoch: EPOCH1 },
  contentHash: HASH1,
  deviceVersionRevision: { revision: REV2, epoch: EPOCH1 },
  position: { seq: "9007199254740993", check: CHECK1, epoch: EPOCH1, tag: TAG1 },
  file: FILE1,
  currentPath: "notes/a.md",
  copy: { file: FILE2, path: "notes/a (copy).md", revision: { revision: REV2, epoch: EPOCH1 } },
  holdId: HOLD1,
  skippedMembers: [FILE2],
  collidingPaths: ["Notes/A.md"],
  missingContent: [HASH1],
  reason: "because",
};

/** Decodes a push response whose one result holds exactly the named fields. */
function decodesWith(outcome: Outcome, fields: readonly ResultField[]): boolean {
  const result: Record<string, unknown> = { operationId: OP1, outcome };
  for (const f of fields) result[f] = WIRE_SAMPLE[f];
  return decodeResponse({
    version: 1,
    kind: "push-result",
    epoch: EPOCH1,
    signedEpoch: null,
    requestCounter: "2",
    results: [result],
    seen: { seq: "100", check: CHECK1, epoch: EPOCH1, tag: TAG1 },
  }).ok;
}

test("every outcome has a required-field rule", () => {
  assert.deepEqual(Object.keys(RESULT_FIELD_RULES).sort(), [...OUTCOMES].sort());
});

test("the required fields equal the table in the wire protocol, row by row", () => {
  const text = readFileSync(WIRE, "utf8");
  const start = text.indexOf("**Fields each outcome must carry.**");
  const section = text.slice(start, text.indexOf("```", start));
  const rows = section.split("\n").filter((l) => l.startsWith("| `"));
  const names = new Set<string>(OUTCOMES);
  let covered = 0;
  for (const line of rows) {
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    const tokens = [...(cells[0] as string).matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
    const specFields = new Set(
      [...(cells[1] as string).matchAll(/`([^`]+)`/g)].map((m) => m[1] as string),
    );
    for (const outcome of tokens) {
      assert.ok(names.has(outcome), outcome);
      const rule = RESULT_FIELD_RULES[outcome as Outcome];
      const fields = new Set<string>([
        ...rule.always,
        ...(rule.anyOf ?? []).flat(),
        ...(rule.forContentOperations ?? []),
        ...(rule.forFolderMove ?? []),
        ...(rule.unlessFileDeleted ?? []),
      ]);
      assert.deepEqual([...fields].sort(), [...specFields].sort(), `fields of ${outcome}`);
      covered++;
    }
  }
  assert.equal(covered, OUTCOMES.length, "every outcome is a row of the spec table");
});

test("a result with every required field decodes, for every outcome", () => {
  for (const outcome of OUTCOMES) {
    const rule = RESULT_FIELD_RULES[outcome];
    const fields = [...rule.always, ...(rule.anyOf?.[0] ?? [])];
    assert.deepEqual(missingResultFields(resultWith(outcome, fields)), [], outcome);
    assert.ok(decodesWith(outcome, fields), outcome);
  }
});

test("a result missing any single required field is refused, for every outcome", () => {
  for (const outcome of OUTCOMES) {
    const rule = RESULT_FIELD_RULES[outcome];
    const all = [...rule.always, ...(rule.anyOf?.[0] ?? [])];
    for (const dropped of all) {
      const result = resultWith(
        outcome,
        all.filter((f) => f !== dropped),
      );
      assert.deepEqual(missingResultFields(result), [dropped], `${outcome} without ${dropped}`);
      assert.equal(
        decodesWith(
          outcome,
          all.filter((f) => f !== dropped),
        ),
        false,
        `${outcome} without ${dropped}`,
      );
    }
  }
});

test("encoding an incomplete result throws, so it is never sent", () => {
  for (const outcome of OUTCOMES) {
    const rule = RESULT_FIELD_RULES[outcome];
    if (rule.always.length === 0) continue;
    assert.throws(() => encodeResponse(pushOf(resultWith(outcome, []))), RangeError, outcome);
  }
});

test("already-present needs a revision with a file, or a copy, and always a hash and a path", () => {
  const base: ResultField[] = ["contentHash", "currentPath"];
  assert.deepEqual(
    missingResultFields(resultWith("already-present", [...base, "revision", "file"])),
    [],
  );
  assert.deepEqual(missingResultFields(resultWith("already-present", [...base, "copy"])), []);
  assert.deepEqual(missingResultFields(resultWith("already-present", [...base, "revision"])), [
    "file",
  ]);
  assert.deepEqual(missingResultFields(resultWith("already-present", [...base, "file"])), [
    "revision",
  ]);
  assert.deepEqual(missingResultFields(resultWith("already-present", base)), ["revision", "file"]);
  assert.equal(decodesWith("already-present", [...base, "revision"]), false);
  assert.equal(decodesWith("already-present", ["revision", "file"]), false);
  assert.equal(decodesWith("already-present", [...base, "copy"]), true);
});

test("committed carries a content hash for content operations and skipped members for a folder move", () => {
  const core: ResultField[] = ["revision", "position", "file", "currentPath"];
  const bare = resultWith("committed", core);
  assert.deepEqual(missingResultFields(bare), []);
  for (const kind of ["create", "edit", "merge", "conflict-copy", "reconcile-offer"] as const) {
    assert.deepEqual(missingResultFields(bare, { operationKind: kind }), ["contentHash"], kind);
  }
  for (const kind of ["move", "delete"] as const) {
    assert.deepEqual(missingResultFields(bare, { operationKind: kind }), [], kind);
  }
  assert.deepEqual(missingResultFields(bare, { operationKind: "folder-move" }), ["skippedMembers"]);
  const withEmpty = { ...resultWith("committed", core), skippedMembers: [] };
  assert.deepEqual(missingResultFields(withEmpty, { operationKind: "folder-move" }), []);
});

test("move-stale carries a path unless the file is deleted", () => {
  const bare = resultWith("move-stale", ["file"]);
  assert.deepEqual(missingResultFields(bare), []);
  assert.deepEqual(missingResultFields(bare, { fileDeleted: true }), []);
  assert.deepEqual(missingResultFields(bare, { fileDeleted: false }), ["currentPath"]);
});

test("a rejection carries what its code needs", () => {
  assert.deepEqual(missingRejectionFields({ code: "version-unsupported" }), ["supportedVersions"]);
  assert.deepEqual(missingRejectionFields({ code: "version-unsupported", supportedVersions: [] }), [
    "supportedVersions",
  ]);
  assert.deepEqual(
    missingRejectionFields({ code: "version-unsupported", supportedVersions: [1] }),
    [],
  );
  assert.deepEqual(missingRejectionFields({ code: "identity-conflict" }), ["reason"]);
  assert.deepEqual(missingRejectionFields({ code: "identity-conflict", reason: "other" }), [
    "reason",
  ]);
  assert.deepEqual(
    missingRejectionFields({ code: "identity-conflict", reason: "unverified-value" }),
    [],
  );
  assert.deepEqual(
    missingRejectionFields({ code: "identity-conflict", reason: "superseded-lineage" }),
    [],
  );
  assert.deepEqual(missingRejectionFields({ code: "sync-unavailable" }), ["reason"]);
  assert.deepEqual(
    missingRejectionFields({ code: "sync-unavailable", reason: "plain-file-pending" }),
    [],
  );
  assert.deepEqual(missingRejectionFields({ code: "not-authorized" }), []);
});
