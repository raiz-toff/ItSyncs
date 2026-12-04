import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ByteWriter,
  type ColdStartBeginRequest,
  type ConfirmHeldRequest,
  canonicalJournalEntry,
  canonicalRequest,
  canonicalSafeInteger,
  canonicalString,
  canonicalU64,
  domainLabel,
  genesisCheck,
  type JournalEntry,
  type ManifestRequest,
  type OfferRequest,
  type Operation,
  type PullRequest,
  type PushRequest,
  type ReportRequest,
  type SequencedRequest,
  toCounter,
  toSeq,
} from "#src/index.js";
import { VECTORS } from "./canonical-vectors.js";
import {
  COUNTER_BIG,
  CS1,
  EPOCH1,
  EPOCH2,
  envelope,
  FILE1,
  FILE2,
  HASH1,
  HASH2,
  HOLD1,
  OP1,
  OP2,
  path,
  position,
  REV1,
  REV2,
  ref,
  report,
  SEQ_BIG,
  signedEpoch,
  signedLineage,
} from "./fixtures.js";

const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

test("a string is a 4-byte big-endian length and its UTF-8 bytes", () => {
  assert.equal(hex(canonicalString("abc")), VECTORS.stringAbc);
  assert.equal(hex(canonicalString("é")), VECTORS.stringEAcute);
  assert.equal(hex(canonicalString("\u{1F600}")), VECTORS.stringEmoji);
  assert.equal(hex(canonicalString("")), VECTORS.stringEmpty);
});

test("the length counts bytes, not characters", () => {
  // Three characters, six bytes.
  assert.equal(hex(canonicalString("ééé")), "00000006c3a9c3a9c3a9");
});

test("ByteWriter.bigint refuses a value outside 0 to 2^63 - 1 instead of wrapping", () => {
  const cast = (value: bigint) => value as ReturnType<typeof toSeq>;
  assert.equal(hex(new ByteWriter().bigint(toSeq(5n)).toBytes()), "0000000000000005");
  assert.equal(
    hex(new ByteWriter().bigint(toCounter((1n << 63n) - 1n)).toBytes()),
    "7fffffffffffffff",
  );
  for (const value of [-1n, 1n << 63n, (1n << 64n) + 5n]) {
    assert.throws(() => new ByteWriter().bigint(cast(value)), RangeError, `${value}`);
    assert.throws(() => canonicalU64(cast(value)), RangeError, `${value}`);
  }
});

test("the genesis check hashes the length-prefixed label and vault (data-model 1.3)", () => {
  // Computed independently of this code, with Python's hashlib.
  assert.equal(genesisCheck("vault-one"), "ChaqHmha0eYsv_2mnBDoUUtX3MxkgnLyK52r6ddzVW0");
});

test("a domain label is obsidockd/v1/<name>, length-prefixed", () => {
  assert.equal(hex(domainLabel("chain")), VECTORS.domainChain);
});

test("a Seq or Counter is eight bytes, big-endian, above 2^53 and at 2^63 - 1", () => {
  assert.equal(hex(canonicalU64(toSeq(0n))), VECTORS.u64Zero);
  assert.equal(hex(canonicalU64(SEQ_BIG)), VECTORS.u64AboveTwoPow53);
  assert.equal(hex(canonicalU64(COUNTER_BIG)), VECTORS.u64Int63Max);
});

test("a safe integer is eight bytes, big-endian", () => {
  assert.equal(hex(canonicalSafeInteger(0)), VECTORS.u64Zero);
  assert.equal(hex(canonicalSafeInteger(2 ** 53 - 1)), VECTORS.u64SafeMax);
  assert.equal(hex(canonicalSafeInteger(4294967296)), "0000000100000000");
  assert.equal(hex(canonicalSafeInteger(4294967295)), "00000000ffffffff");
  assert.throws(() => canonicalSafeInteger(2 ** 53), RangeError);
  assert.throws(() => canonicalSafeInteger(-1), RangeError);
  assert.throws(() => canonicalSafeInteger(1.5), RangeError);
});

test("a boolean, a null, a present optional and an array use the section 8 forms", () => {
  assert.equal(hex(new ByteWriter().boolean(true).boolean(false).toBytes()), "0100");
  assert.equal(hex(new ByteWriter().absent().toBytes()), "00");
  assert.equal(hex(new ByteWriter().present().string("a").toBytes()), "010000000161");
  assert.equal(hex(new ByteWriter().u32(0).toBytes()), "00000000");
  assert.throws(() => new ByteWriter().u32(4294967296), RangeError);
  assert.throws(() => new ByteWriter().u32(-1), RangeError);
});

test("an unpaired surrogate has no canonical encoding", () => {
  assert.throws(() => canonicalString("a\ud800"), RangeError);
  // U+FFFD must not stand in for it, or two strings would share one encoding.
  assert.notEqual(hex(canonicalString("�")), "00000003efbfbd".slice(0, 0));
  assert.equal(hex(canonicalString("�")), "00000003efbfbd");
});

function req<T extends SequencedRequest>(fields: Record<string, unknown>): T {
  return fields as unknown as T;
}

test("a report request has the fixed vector when every optional field is null", () => {
  const request = req<ReportRequest>({
    ...envelope({
      epoch: null,
      nonce: { lineage: null, counter: toCounter(1n) },
      cursor: null,
      seen: null,
    }),
    kind: "report",
  });
  assert.equal(hex(canonicalRequest(request)), VECTORS.reportMinimal);
});

test("a report request has the fixed vector with epoch, lineage, positions and a counter at 2^63 - 1", () => {
  const request = req<ReportRequest>({
    ...envelope({
      nonce: { lineage: signedLineage, counter: COUNTER_BIG },
      cursor: position(SEQ_BIG),
      seen: position(SEQ_BIG + 5n),
      report: { ...report, lastErrorCode: "E1" },
    }),
    kind: "report",
  });
  assert.equal(hex(canonicalRequest(request)), VECTORS.reportFull);
});

test("pull, confirm-held and the three cold-start requests have fixed vectors", () => {
  const nulls = { epoch: null, nonce: { lineage: null, counter: toCounter(1n) }, seen: null };
  assert.equal(
    hex(
      canonicalRequest(
        req<PullRequest>({
          ...envelope({ ...nulls, cursor: position(7n) }),
          kind: "pull",
          memberOffset: 3,
          pageSize: null,
        }),
      ),
    ),
    VECTORS.pull,
  );
  const bare = { ...nulls, cursor: null };
  assert.equal(
    hex(
      canonicalRequest(
        req<ConfirmHeldRequest>({
          ...envelope(bare),
          kind: "confirm-held",
          hashes: [HASH1, HASH2],
        }),
      ),
    ),
    VECTORS.confirmHeld,
  );
  assert.equal(
    hex(
      canonicalRequest(
        req<ColdStartBeginRequest>({
          ...envelope(bare),
          kind: "cold-start-begin",
          coldStartId: CS1,
          priorLineage: signedLineage,
        }),
      ),
    ),
    VECTORS.coldStartBegin,
  );
  assert.equal(
    hex(
      canonicalRequest(
        req<ManifestRequest>({
          ...envelope(bare),
          kind: "manifest",
          coldStartId: CS1,
          pageToken: "page-2",
        }),
      ),
    ),
    VECTORS.manifest,
  );
  assert.equal(
    hex(
      canonicalRequest(
        req<OfferRequest>({
          ...envelope(bare),
          kind: "offer",
          coldStartId: CS1,
          offers: [
            {
              operationId: OP1,
              envelope: null,
              kind: "reconcile-offer",
              path: path("notes/a.md"),
              content: { hash: HASH1, size: 12 },
              fromQueuedOperation: true,
            },
          ],
        }),
      ),
    ),
    VECTORS.offer,
  );
});

test("a push with every operation kind has a fixed vector", () => {
  const base = { envelope: null } as const;
  const operations: Operation[] = [
    {
      ...base,
      operationId: OP1,
      kind: "create",
      path: path("notes/é.md"),
      content: { hash: HASH1, size: 0 },
    },
    {
      ...base,
      operationId: OP2,
      kind: "edit",
      file: FILE1,
      base: ref(REV1),
      content: { hash: HASH2, size: 2 ** 53 - 1 },
    },
    {
      ...base,
      operationId: OP1,
      kind: "merge",
      file: FILE1,
      base: ref(REV1),
      deviceVersion: { hash: HASH1, size: 1 },
      merged: { hash: HASH2, size: 2 },
    },
    {
      ...base,
      operationId: OP1,
      kind: "conflict-copy",
      file: FILE1,
      base: ref(REV1),
      content: { hash: HASH1, size: 3 },
    },
    {
      ...base,
      operationId: OP1,
      kind: "move",
      file: FILE1,
      base: ref(REV1),
      toPath: path("b/c.md"),
    },
    {
      ...base,
      operationId: OP1,
      kind: "folder-move",
      members: [
        { file: FILE1, base: ref(REV1), toPath: path("x/a.md") },
        { file: FILE2, base: ref(REV2), toPath: path("x/b.md") },
      ],
    },
    {
      ...base,
      operationId: OP2,
      kind: "delete",
      file: FILE2,
      base: ref(REV2),
      movedOutOfSyncedSet: true,
    },
  ];
  const request = req<PushRequest>({
    ...envelope({
      nonce: { lineage: null, counter: toCounter(1n) },
      cursor: null,
      seen: null,
    }),
    kind: "push",
    operations,
  });
  assert.equal(hex(canonicalRequest(request)), VECTORS.push);
});

test("the digest covers the nonce and every other field, so no field change goes unseen", () => {
  const build = (overrides: Record<string, unknown>): string =>
    hex(canonicalRequest(req<ReportRequest>({ ...envelope(overrides), kind: "report" })));
  const baseline = build({});
  const variants: Record<string, unknown>[] = [
    { version: 2 },
    { vault: "vault-2" },
    { epoch: null },
    { epoch: { ...signedEpoch, epoch: EPOCH2 } },
    { nonce: { lineage: signedLineage, counter: toCounter(6n) } },
    { nonce: { lineage: null, counter: toCounter(5n) } },
    { cursor: position(101n) },
    { cursor: null },
    { seen: position(101n) },
    { report: { ...report, queueLength: 1 } },
    { report: { ...report, lastErrorCode: "x" } },
    { report: { ...report, softwareVersion: "0.1.1" } },
  ];
  const seen = new Set<string>([baseline]);
  for (const v of variants) {
    const bytes = build(v);
    assert.notEqual(bytes, baseline, JSON.stringify(Object.keys(v)));
    seen.add(bytes);
  }
  assert.equal(seen.size, variants.length + 1);
});

test("fields keep the declared order and are never sorted", () => {
  // `cursor` is declared before `seen`. Swapping their values must change the bytes.
  const a = canonicalRequest(
    req<ReportRequest>({
      ...envelope({ cursor: position(1n), seen: position(2n) }),
      kind: "report",
    }),
  );
  const b = canonicalRequest(
    req<ReportRequest>({
      ...envelope({ cursor: position(2n), seen: position(1n) }),
      kind: "report",
    }),
  );
  assert.notEqual(hex(a), hex(b));
});

test("a request with an unpaired surrogate in a string cannot be encoded", () => {
  const request = req<ReportRequest>({ ...envelope({ vault: "v\ud800" }), kind: "report" });
  assert.throws(() => canonicalRequest(request), RangeError);
});

const entryBase: JournalEntry = {
  epoch: EPOCH1,
  seq: toSeq(42n),
  kind: "folder-move",
  file: null,
  revisions: [
    {
      revisionId: REV1,
      file: FILE1,
      parents: [REV2],
      contentHash: HASH1,
      size: 5 as never,
      path: path("b/x.md"),
      state: "live",
      changes: ["path"],
      origin: "device",
      role: "current",
    },
  ],
  members: [
    { file: FILE1, revision: REV1, fromPath: path("a/x.md"), toPath: path("b/x.md") },
    { file: FILE2, revision: REV2, fromPath: path("a/y.md"), toPath: path("b/y.md") },
  ],
  operationId: OP1,
  autoMerged: false,
  holdId: null,
  envelope: null,
};

test("the entry digest input has fixed vectors for a folder move and a hold resolution", () => {
  assert.equal(hex(canonicalJournalEntry(entryBase)), VECTORS.entryFolderMove);
  const resolved: JournalEntry = {
    ...entryBase,
    kind: "hold-resolved",
    file: FILE1,
    revisions: [],
    members: [],
    operationId: OP2,
    holdId: HOLD1,
  };
  assert.equal(hex(canonicalJournalEntry(resolved)), VECTORS.entryHoldResolved);
});

test("the entry digest input leaves out the sequence and the epoch, and covers the rest", () => {
  const baseline = hex(canonicalJournalEntry(entryBase));
  // Not covered: a restore may re-issue a sequence, and the chain adds the sequence itself.
  assert.equal(hex(canonicalJournalEntry({ ...entryBase, seq: toSeq(43n) })), baseline);
  assert.equal(hex(canonicalJournalEntry({ ...entryBase, epoch: EPOCH2 })), baseline);
  // Covered.
  const rev = entryBase.revisions[0];
  assert.ok(rev);
  const changed: Partial<JournalEntry>[] = [
    { kind: "move" },
    { file: FILE1 },
    { members: [] },
    { operationId: OP2 },
    { autoMerged: true },
    { holdId: HOLD1 },
    { revisions: [] },
    { revisions: [{ ...rev, revisionId: REV2 }] },
    { revisions: [{ ...rev, parents: [] }] },
    { revisions: [{ ...rev, parents: [REV2, REV1] }] },
    { revisions: [{ ...rev, contentHash: HASH2 }] },
    { revisions: [{ ...rev, size: 6 as never }] },
    { revisions: [{ ...rev, path: path("b/z.md") }] },
    { revisions: [{ ...rev, state: "deleted" }] },
    { revisions: [{ ...rev, origin: "web" }] },
  ];
  for (const c of changed) {
    assert.notEqual(
      hex(canonicalJournalEntry({ ...entryBase, ...c })),
      baseline,
      JSON.stringify(Object.keys(c)),
    );
  }
});
