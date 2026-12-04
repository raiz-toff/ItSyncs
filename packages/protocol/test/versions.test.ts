import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createVersionRegistry,
  decodeRequestV1,
  defaultVersionRegistry,
  encodeResponse,
  type JournalEntry,
  type JournalEntryDraft,
  PROTOCOL_VERSION_CURRENT,
  PROTOCOL_VERSION_PREVIOUS,
  presentEntryV1,
  type ReportResponse,
  toSeq,
  VERSION_1_CODEC,
  type VersionCodec,
} from "#src/index.js";
import {
  EPOCH1,
  EPOCH2,
  FILE1,
  FILE2,
  HASH1,
  HOLD1,
  OP1,
  path,
  position,
  REV1,
  REV2,
} from "./fixtures.js";

const syntheticZero: VersionCodec = {
  version: 0,
  decodeRequest: () => ({ kind: "malformed", reason: "synthetic" }),
  encodeResponse: () => ({ zero: true }),
  presentEntry: () => ({ zero: true }),
  canRepresent: () => false,
};

const entry: JournalEntry = {
  epoch: EPOCH2,
  seq: toSeq(9007199254740993n),
  kind: "merge",
  file: null,
  revisions: [
    {
      revisionId: REV1,
      file: FILE1,
      parents: [],
      contentHash: HASH1,
      size: 5 as never,
      path: path("a.md"),
      state: "live",
      changes: ["content"],
      origin: "device",
      role: "device-version",
    },
    {
      revisionId: REV2,
      file: FILE1,
      parents: [REV1],
      contentHash: HASH1,
      size: 6 as never,
      path: path("b.md"),
      state: "live",
      changes: ["content", "path"],
      origin: "device",
      role: "merged",
    },
  ],
  members: [{ file: FILE2, revision: REV2, fromPath: path("a"), toPath: path("b") }],
  operationId: OP1,
  autoMerged: true,
  holdId: HOLD1,
  envelope: null,
};

test("version 1 is current and no previous version exists at first release", () => {
  assert.equal(PROTOCOL_VERSION_CURRENT, 1);
  assert.equal(PROTOCOL_VERSION_PREVIOUS, null);
  assert.equal(VERSION_1_CODEC.version, PROTOCOL_VERSION_CURRENT);
});

test("FR-087: the default registry supports the current version alone while no previous exists", () => {
  const registry = defaultVersionRegistry();
  assert.deepEqual(registry.supportedVersions(), [1]);
  assert.equal(registry.codec(1), VERSION_1_CODEC);
  for (const v of [0, 2, -1, 1.5, Number.NaN]) assert.equal(registry.codec(v), null, String(v));
});

test("FR-088: the registry names its supported versions, lowest first", () => {
  const registry = createVersionRegistry([VERSION_1_CODEC, syntheticZero]);
  assert.deepEqual(registry.supportedVersions(), [0, 1]);
  assert.equal(registry.codec(0), syntheticZero);
  assert.equal(registry.codec(1), VERSION_1_CODEC);
  assert.equal(registry.codec(2), null);
  // The list is a copy the caller cannot use to change the registry.
  assert.deepEqual(
    createVersionRegistry([syntheticZero, VERSION_1_CODEC]).supportedVersions(),
    [0, 1],
  );
});

test("a registry refuses an empty list, a repeated version and a version that is not a count", () => {
  assert.throws(() => createVersionRegistry([]), RangeError);
  assert.throws(() => createVersionRegistry([VERSION_1_CODEC, VERSION_1_CODEC]), RangeError);
  assert.throws(() => createVersionRegistry([{ ...syntheticZero, version: -1 }]), RangeError);
  assert.throws(() => createVersionRegistry([{ ...syntheticZero, version: 1.5 }]), RangeError);
  assert.throws(() => createVersionRegistry([{ ...syntheticZero, version: 2 ** 53 }]), RangeError);
});

test("the version 1 codec decodes and encodes as the free functions do", () => {
  const request = { kind: "capabilities", version: 1 };
  assert.deepEqual(VERSION_1_CODEC.decodeRequest(request), decodeRequestV1(request));
  assert.equal(VERSION_1_CODEC.decodeRequest({ kind: "report", version: 2 }).kind, "malformed");
  const response: ReportResponse = {
    version: 1,
    kind: "report-accepted",
    epoch: EPOCH1,
    signedEpoch: null,
    requestCounter: null,
    seen: position(1n),
  };
  assert.deepEqual(VERSION_1_CODEC.encodeResponse(response), encodeResponse(response));
});

test("A3: every revision reference in a presented entry carries the response's epoch", () => {
  const presented = presentEntryV1(entry);
  assert.equal(presented.revisions.length, 2);
  for (const r of presented.revisions) assert.equal(r.revision.epoch, EPOCH2);
  for (const m of presented.members) assert.equal(m.revision.epoch, EPOCH2);
  assert.equal(presented.revisions[0]?.revision.revision, REV1);
  assert.equal(presented.revisions[1]?.revision.revision, REV2);
  assert.deepEqual(VERSION_1_CODEC.presentEntry(entry), presented);
});

test("a presented entry keeps the order, the roles and the flags, and leaves the envelope empty", () => {
  const presented = presentEntryV1(entry);
  assert.equal(presented.seq, 9007199254740993n);
  assert.equal(presented.kind, "merge");
  assert.equal(presented.file, null);
  assert.equal(presented.autoMerged, true);
  assert.equal(presented.holdId, HOLD1);
  assert.equal(presented.envelope, null);
  assert.deepEqual(
    presented.revisions.map((r) => r.role),
    ["device-version", "merged"],
  );
  assert.deepEqual(presented.revisions[1]?.changes, ["content", "path"]);
  assert.equal(presented.revisions[1]?.hash, HASH1);
  assert.equal(presented.revisions[1]?.path, "b.md");
  // A presented entry does not alias the stored one.
  const changes = presented.revisions[1]?.changes as string[];
  changes.push("x");
  assert.deepEqual(entry.revisions[1]?.changes, ["content", "path"]);
});

test("FR-090: a draft is representable only when its envelope is empty and its kind is known", () => {
  const { seq: _seq, ...draft } = entry;
  const asDraft: JournalEntryDraft = draft;
  assert.equal(VERSION_1_CODEC.canRepresent(asDraft), true);
  assert.equal(
    VERSION_1_CODEC.canRepresent({ ...asDraft, envelope: "x" as unknown as null }),
    false,
  );
  assert.equal(VERSION_1_CODEC.canRepresent({ ...asDraft, kind: "teleport" as never }), false);
  for (const kind of [
    "create",
    "edit",
    "merge",
    "conflict-copy",
    "revival",
    "move",
    "folder-move",
    "delete",
    "conflict-note",
    "hold-resolved",
    "restore",
    "server-disk",
  ] as const) {
    assert.equal(VERSION_1_CODEC.canRepresent({ ...asDraft, kind }), true, kind);
  }
});

test("the kernel can register a synthetic version 0 beside version 1", () => {
  const registry = createVersionRegistry([syntheticZero, VERSION_1_CODEC]);
  assert.equal(registry.codec(0)?.canRepresent({} as JournalEntryDraft), false);
  assert.equal(registry.codec(1)?.canRepresent({} as JournalEntryDraft), false);
});
