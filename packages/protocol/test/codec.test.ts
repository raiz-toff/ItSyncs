import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ColdStartBeginResponse,
  type ConfirmHeldResponse,
  type DecodedRequest,
  type DownloadNotHeldResponse,
  type DownloadResponse,
  decodeAnyRequest,
  decodeCapabilitiesResponse,
  decodeHint,
  decodeRequestV1,
  decodeResponse,
  encodeCapabilitiesResponse,
  encodeHint,
  encodeRequest,
  encodeResponse,
  type ManifestPage,
  type ManifestSnapshotExpired,
  type OfferResponse,
  type Operation,
  type PresentedEntry,
  type PullPage,
  type PushResponse,
  parseMessageText,
  type Rejection,
  type ReportResponse,
  type Request,
  readStage1,
  toCounter,
  toMessageText,
  toSeq,
  type UploadChunkResponse,
  type UploadStatusResponse,
} from "#src/index.js";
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
  LIN1,
  OP1,
  OP2,
  path,
  position,
  REV1,
  REV2,
  ref,
  SEQ_BIG,
  signedEpoch,
  signedLineage,
  TAG1,
  viaJson,
} from "./fixtures.js";

// biome-ignore lint/suspicious/noExplicitAny: tests change nested wire fields directly
type Wire = Record<string, any>;

// ----- requests ---------------------------------------------------------------------------

const BASE = { envelope: null } as const;
const operations: Operation[] = [
  {
    ...BASE,
    operationId: OP1,
    kind: "create",
    path: path("notes/é.md"),
    content: { hash: HASH1, size: 0 },
  },
  {
    ...BASE,
    operationId: OP2,
    kind: "edit",
    file: FILE1,
    base: ref(REV1),
    content: { hash: HASH2, size: 2 ** 53 - 1 },
  },
  {
    ...BASE,
    operationId: OP1,
    kind: "merge",
    file: FILE1,
    base: ref(REV1),
    deviceVersion: { hash: HASH1, size: 1 },
    merged: { hash: HASH2, size: 2 },
  },
  {
    ...BASE,
    operationId: OP1,
    kind: "conflict-copy",
    file: FILE1,
    base: ref(REV1),
    content: { hash: HASH1, size: 3 },
  },
  { ...BASE, operationId: OP1, kind: "move", file: FILE1, base: ref(REV1), toPath: path("b/c.md") },
  {
    ...BASE,
    operationId: OP1,
    kind: "folder-move",
    members: [
      { file: FILE1, base: ref(REV1), toPath: path("x/a.md") },
      { file: FILE2, base: ref(REV2), toPath: path("x/b.md") },
    ],
  },
  {
    ...BASE,
    operationId: OP2,
    kind: "delete",
    file: FILE2,
    base: ref(REV2),
    movedOutOfSyncedSet: true,
  },
];

const offer = {
  ...BASE,
  operationId: OP1,
  kind: "reconcile-offer",
  path: path("notes/a.md"),
  content: { hash: HASH1, size: 12 },
  fromQueuedOperation: true,
} as const;

const TRANSFER = {
  version: 1,
  vault: "vault-1",
  epoch: signedEpoch,
  lineage: signedLineage,
  coldStartId: null,
};

function seqRequest(fields: Record<string, unknown>): Request {
  return { ...envelope(), ...fields } as unknown as Request;
}

const REQUESTS: Request[] = [
  seqRequest({ kind: "push", operations }),
  seqRequest({ kind: "push", operations: [] }),
  seqRequest({ kind: "pull", memberOffset: 3, pageSize: 50 }),
  seqRequest({ kind: "pull", memberOffset: null, pageSize: null }),
  seqRequest({ kind: "report" }),
  seqRequest({ kind: "confirm-held", hashes: [HASH1, HASH2] }),
  seqRequest({ kind: "cold-start-begin", coldStartId: CS1, priorLineage: signedLineage }),
  seqRequest({
    kind: "cold-start-begin",
    coldStartId: CS1,
    priorLineage: null,
    epoch: null,
    nonce: { lineage: null, counter: toCounter(1n) },
    cursor: null,
    seen: null,
  }),
  seqRequest({ kind: "manifest", coldStartId: CS1, pageToken: "page-2" }),
  seqRequest({ kind: "manifest", coldStartId: CS1, pageToken: null }),
  seqRequest({ kind: "offer", coldStartId: CS1, offers: [offer] }),
  seqRequest({ kind: "report", nonce: { lineage: signedLineage, counter: COUNTER_BIG } }),
  {
    ...TRANSFER,
    kind: "upload-status",
    hash: HASH1,
    size: 100,
    chunkSize: 10,
  } as unknown as Request,
  {
    ...TRANSFER,
    kind: "upload-chunk",
    hash: HASH1,
    index: 4,
    chunkHash: HASH2,
    bytes: "QUJD",
  } as unknown as Request,
  {
    ...TRANSFER,
    kind: "download",
    source: { hash: HASH1 },
    offset: 0,
    length: 10,
  } as unknown as Request,
  {
    ...TRANSFER,
    kind: "download",
    source: { file: FILE1, current: true },
    offset: 5,
    length: 0,
    coldStartId: CS1,
    epoch: null,
  } as unknown as Request,
  {
    ...TRANSFER,
    kind: "download",
    source: { revision: ref(REV1) },
    offset: 2 ** 53 - 1,
    length: 1,
    lineage: null,
  } as unknown as Request,
  { kind: "capabilities", version: 1 } as unknown as Request,
];

function decoded(raw: unknown): DecodedRequest {
  return decodeRequestV1(viaJson(raw));
}

test("every request kind round-trips through the wire", () => {
  for (const request of REQUESTS) {
    const result = decoded(encodeRequest(request));
    assert.equal(result.kind, "request", request.kind);
    assert.deepEqual(result.kind === "request" ? result.request : null, request, request.kind);
    const any = decodeAnyRequest(viaJson(encodeRequest(request)));
    assert.ok(any.ok, request.kind);
  }
});

test("W2: a counter and a sequence above 2^53 travel as decimal strings and return exactly", () => {
  const request = seqRequest({
    kind: "report",
    nonce: { lineage: signedLineage, counter: COUNTER_BIG },
    cursor: position(SEQ_BIG),
    seen: position(SEQ_BIG + 1n),
  });
  const wire = encodeRequest(request) as { nonce: { counter: unknown }; cursor: { seq: unknown } };
  assert.equal(wire.nonce.counter, "9223372036854775807");
  assert.equal(wire.cursor.seq, "9007199254740993");
  const text = toMessageText(wire);
  assert.ok(text.includes('"9223372036854775807"'));
  const back = decoded(wire);
  assert.equal(back.kind, "request");
  if (back.kind === "request" && back.request.kind === "report") {
    assert.equal(back.request.nonce.counter, 9223372036854775807n);
    assert.equal(back.request.cursor?.seq, 9007199254740993n);
    assert.equal(back.request.seen?.seq, 9007199254740994n);
  }
});

test("W1: the encoded form is plain JSON with no bigint left in it", () => {
  for (const request of REQUESTS) {
    assert.doesNotThrow(() => JSON.stringify(encodeRequest(request)), request.kind);
  }
});

test("W6: a sequenced request carries exactly the contract's fields and no timestamp", () => {
  const wire = encodeRequest(seqRequest({ kind: "report" })) as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(wire).sort(),
    ["cursor", "epoch", "kind", "nonce", "report", "seen", "version", "vault"].sort(),
  );
  assert.deepEqual(Object.keys(wire.report as object).sort(), [
    "blockedCount",
    "heldCount",
    "lastErrorCode",
    "missingCount",
    "protocolVersion",
    "queueLength",
    "softwareVersion",
  ]);
  assert.deepEqual(Object.keys(wire.nonce as object).sort(), ["counter", "lineage"]);
});

// ----- stage 1 ----------------------------------------------------------------------------

test("stage 1 reads the fields Table R needs", () => {
  const stage = readStage1(viaJson(encodeRequest(seqRequest({ kind: "push", operations }))));
  assert.deepEqual(stage.version, { kind: "value", value: 1 });
  assert.deepEqual(stage.kind, { kind: "value", value: "push" });
  assert.deepEqual(stage.vault, { kind: "value", value: "vault-1" });
  assert.deepEqual(stage.epoch, { kind: "value", value: signedEpoch });
  assert.deepEqual(stage.lineage, { kind: "value", value: signedLineage });
  assert.deepEqual(stage.counter, { kind: "value", value: 5n });
  assert.deepEqual(stage.cursor, { kind: "value", value: position(100n) });
  assert.deepEqual(stage.seen, { kind: "value", value: position(100n) });
  assert.deepEqual(stage.priorLineage, { kind: "absent" });
  assert.deepEqual(stage.coldStartId, { kind: "absent" });
  // Six operations and two folder-move members name a revision under EPOCH1. A create names none.
  assert.equal(stage.revisionEpochs.length, 7);
  assert.ok(stage.revisionEpochs.every((e) => e === EPOCH1));
});

test("stage 1 never throws and reads nothing from a body that is not an object", () => {
  for (const raw of [null, undefined, 5, "x", true, [], [[]], () => 1]) {
    const stage = readStage1(raw);
    for (const field of [
      stage.version,
      stage.kind,
      stage.vault,
      stage.epoch,
      stage.counter,
      stage.cursor,
    ]) {
      assert.notEqual(field.kind, "value");
    }
    assert.deepEqual(stage.revisionEpochs, []);
  }
  assert.doesNotThrow(() => readStage1(Object.create(null)));
});

test("stage 1 reports an unreadable value apart from an absent one", () => {
  const wire = viaJson(
    encodeRequest(seqRequest({ kind: "pull", memberOffset: null, pageSize: null })),
  ) as Record<string, unknown>;
  const stage = readStage1({
    ...wire,
    epoch: { epoch: "not-an-epoch", tag: TAG1 }, // unreadable: must count as unauthentic
    cursor: null, // absent
    seen: "garbage", // unreadable
    version: "1", // a string is not a version
    nonce: { lineage: { lineage: LIN1 }, counter: 5 }, // a counter must be a decimal string
  });
  assert.deepEqual(stage.epoch, { kind: "unreadable" });
  assert.deepEqual(stage.cursor, { kind: "absent" });
  assert.deepEqual(stage.seen, { kind: "unreadable" });
  assert.deepEqual(stage.version, { kind: "unreadable" });
  assert.deepEqual(stage.lineage, { kind: "unreadable" });
  assert.deepEqual(stage.counter, { kind: "unreadable" });
});

test("stage 1 reads the lineage of a transfer request from its own field", () => {
  const wire = viaJson(encodeRequest(REQUESTS[12] as Request));
  const stage = readStage1(wire);
  assert.deepEqual(stage.lineage, { kind: "value", value: signedLineage });
  assert.deepEqual(stage.counter, { kind: "absent" });
  const cold = readStage1(viaJson(encodeRequest(REQUESTS[15] as Request)));
  assert.deepEqual(cold.coldStartId, { kind: "value", value: CS1 });
  assert.deepEqual(cold.epoch, { kind: "absent" });
});

test("stage 1 collects the epoch of every readable revision reference", () => {
  const wire = viaJson(
    encodeRequest(
      seqRequest({
        kind: "push",
        operations: [
          {
            ...BASE,
            operationId: OP1,
            kind: "edit",
            file: FILE1,
            base: ref(REV1, EPOCH2),
            content: { hash: HASH1, size: 1 },
          },
          {
            ...BASE,
            operationId: OP2,
            kind: "folder-move",
            members: [{ file: FILE1, base: ref(REV2, EPOCH1), toPath: path("a") }],
          },
        ],
      }),
    ),
  ) as { operations: { base?: { epoch: unknown } }[] };
  const op = wire.operations[0];
  assert.ok(op?.base);
  const stage = readStage1(wire);
  assert.deepEqual([...stage.revisionEpochs].sort(), [EPOCH1, EPOCH2].sort());
  // An unreadable reference is left out. The request fails stage 2 anyway.
  op.base.epoch = "bad";
  assert.deepEqual(readStage1(wire).revisionEpochs, [EPOCH1]);
  const download = readStage1(viaJson(encodeRequest(REQUESTS[16] as Request)));
  assert.deepEqual(download.revisionEpochs, [EPOCH1]);
});

// ----- stage 2: malformed bodies ----------------------------------------------------------

function pushWire(): Wire {
  return viaJson(encodeRequest(seqRequest({ kind: "push", operations }))) as Wire;
}

function malformed(wire: unknown, expectInReason?: string): void {
  const r = decodeRequestV1(wire);
  assert.equal(r.kind, "malformed", String(JSON.stringify(wire)).slice(0, 200));
  if (r.kind === "malformed" && expectInReason !== undefined) {
    assert.ok(r.reason.includes(expectInReason), `${r.reason} should mention ${expectInReason}`);
  }
}

test("a body that is not an object is malformed", () => {
  for (const raw of [null, undefined, 5, "push", true, [], [pushWire()]]) malformed(raw);
});

test("a missing, unknown or mistyped kind or version is malformed", () => {
  const w = pushWire();
  delete w.kind;
  malformed(w);
  malformed({ ...pushWire(), kind: "pushh" });
  malformed({ ...pushWire(), kind: 7 });
  malformed({ ...pushWire(), kind: "hint" });
  malformed({ ...pushWire(), version: 2 }, "version 1");
  malformed({ ...pushWire(), version: "1" });
  malformed({ ...pushWire(), version: null });
  const v = pushWire();
  delete v.version;
  malformed(v);
});

test("each required envelope field is checked", () => {
  const cases: [string, (w: Wire) => void, string][] = [
    ["vault missing", (w) => delete w.vault, "vault"],
    ["vault a number", (w) => (w.vault = 5), "vault"],
    ["epoch a string", (w) => (w.epoch = "x"), "epoch"],
    ["epoch lacks its tag", (w) => (w.epoch = { epoch: EPOCH1 }), "epoch.tag"],
    ["epoch tag is short", (w) => (w.epoch.tag = "AAAA"), "epoch.tag"],
    ["epoch is not a UUID", (w) => (w.epoch.epoch = "nope"), "epoch.epoch"],
    ["epoch key missing", (w) => delete w.epoch, "epoch"],
    ["nonce missing", (w) => delete w.nonce, "nonce"],
    ["nonce a string", (w) => (w.nonce = "5"), "nonce"],
    ["counter a JSON number", (w) => (w.nonce.counter = 5), "nonce.counter"],
    ["counter has a leading zero", (w) => (w.nonce.counter = "05"), "nonce.counter"],
    ["counter is negative", (w) => (w.nonce.counter = "-1"), "nonce.counter"],
    ["counter is 2^63", (w) => (w.nonce.counter = "9223372036854775808"), "nonce.counter"],
    ["counter is empty", (w) => (w.nonce.counter = ""), "nonce.counter"],
    ["counter has a space", (w) => (w.nonce.counter = " 5"), "nonce.counter"],
    ["counter missing", (w) => delete w.nonce.counter, "nonce.counter"],
    ["counter null", (w) => (w.nonce.counter = null), "nonce.counter"],
    [
      "lineage is an object without a tag",
      (w) => (w.nonce.lineage = { lineage: LIN1, epoch: EPOCH1 }),
      "nonce.lineage",
    ],
    ["lineage key missing", (w) => delete w.nonce.lineage, "nonce.lineage"],
    ["cursor seq a JSON number", (w) => (w.cursor.seq = 100), "cursor.seq"],
    ["cursor seq above 2^63 - 1", (w) => (w.cursor.seq = "9223372036854775808"), "cursor.seq"],
    ["cursor check is short", (w) => (w.cursor.check = "AAAA"), "cursor.check"],
    ["cursor epoch is not a UUID", (w) => (w.cursor.epoch = 1), "cursor.epoch"],
    ["cursor an array", (w) => (w.cursor = []), "cursor"],
    ["seen lacks its tag", (w) => delete w.seen.tag, "seen.tag"],
    ["report missing", (w) => delete w.report, "report"],
    ["report null", (w) => (w.report = null), "report"],
    ["queueLength negative", (w) => (w.report.queueLength = -1), "queueLength"],
    ["queueLength fractional", (w) => (w.report.queueLength = 1.5), "queueLength"],
    ["queueLength a string", (w) => (w.report.queueLength = "2"), "queueLength"],
    ["queueLength above 2^53 - 1", (w) => (w.report.queueLength = 2 ** 53), "queueLength"],
    ["blockedCount null", (w) => (w.report.blockedCount = null), "blockedCount"],
    ["heldCount missing", (w) => delete w.report.heldCount, "heldCount"],
    [
      "missingCount NaN becomes null in JSON",
      (w) => (w.report.missingCount = null),
      "missingCount",
    ],
    ["lastErrorCode a number", (w) => (w.report.lastErrorCode = 5), "lastErrorCode"],
    ["lastErrorCode missing", (w) => delete w.report.lastErrorCode, "lastErrorCode"],
    ["protocolVersion a string", (w) => (w.report.protocolVersion = "1"), "protocolVersion"],
    ["softwareVersion null", (w) => (w.report.softwareVersion = null), "softwareVersion"],
    [
      "softwareVersion has a lone surrogate",
      (w) => (w.report.softwareVersion = "a\ud800"),
      "softwareVersion",
    ],
    ["operations missing", (w) => delete w.operations, "operations"],
    ["operations a string", (w) => (w.operations = "x"), "operations"],
    ["operations holds null", (w) => (w.operations = [null]), "operations[0]"],
    [
      "operation of an unknown kind",
      (w) => (w.operations[0].kind = "rename"),
      "operations[0].kind",
    ],
    ["operation without a kind", (w) => delete w.operations[0].kind, "operations[0].kind"],
    [
      "operation id is short",
      (w) => (w.operations[1].operationId = "abc"),
      "operations[1].operationId",
    ],
    [
      "operation id is not canonical",
      (w) => (w.operations[1].operationId = `${OP1.slice(0, -1)}x`),
      "operations[1].operationId",
    ],
    [
      "content size negative",
      (w) => (w.operations[0].content.size = -1),
      "operations[0].content.size",
    ],
    [
      "content size above 2^53 - 1",
      (w) => (w.operations[0].content.size = 2 ** 53),
      "content.size",
    ],
    [
      "content hash in uppercase",
      (w) => (w.operations[0].content.hash = HASH1.toUpperCase()),
      "content.hash",
    ],
    ["content missing", (w) => delete w.operations[1].content, "operations[1].content"],
    [
      "base epoch is not a UUID",
      (w) => (w.operations[1].base.epoch = "x"),
      "operations[1].base.epoch",
    ],
    ["base is a bare revision id", (w) => (w.operations[1].base = REV1), "operations[1].base"],
    ["base missing on an edit", (w) => delete w.operations[1].base, "operations[1].base"],
    [
      "merge lacks the device version",
      (w) => delete w.operations[2].deviceVersion,
      "deviceVersion",
    ],
    ["merge lacks the merged content", (w) => delete w.operations[2].merged, "merged"],
    ["move lacks its target", (w) => delete w.operations[4].toPath, "toPath"],
    ["folder move members is not an array", (w) => (w.operations[5].members = {}), "members"],
    [
      "folder move member lacks its base",
      (w) => delete w.operations[5].members[1].base,
      "members[1].base",
    ],
    [
      "delete flag is a string",
      (w) => (w.operations[6].movedOutOfSyncedSet = "true"),
      "movedOutOfSyncedSet",
    ],
    [
      "delete flag missing",
      (w) => delete w.operations[6].movedOutOfSyncedSet,
      "movedOutOfSyncedSet",
    ],
    ["create path is a number", (w) => (w.operations[0].path = 7), "operations[0].path"],
    [
      "create path has a lone surrogate",
      (w) => (w.operations[0].path = "a\udc00"),
      "operations[0].path",
    ],
  ];
  for (const [name, mutate, mention] of cases) {
    const w = pushWire();
    mutate(w);
    const r = decodeRequestV1(w);
    assert.equal(r.kind, "malformed", name);
    if (r.kind === "malformed") assert.ok(r.reason.includes(mention), `${name}: ${r.reason}`);
  }
});

test("FR-092: any non-empty envelope field on an operation is rejected, and so is a missing one", () => {
  for (const value of ["x", 0, false, {}, [], { ciphertext: "AA" }]) {
    for (let i = 0; i < operations.length; i++) {
      const w = pushWire();
      w.operations[i].envelope = value;
      malformed(w, `operations[${i}].envelope`);
    }
  }
  const w = pushWire();
  delete w.operations[0].envelope;
  malformed(w, "operations[0].envelope");
  const o = viaJson(
    encodeRequest(seqRequest({ kind: "offer", coldStartId: CS1, offers: [offer] })),
  ) as Wire;
  o.offers[0].envelope = "x";
  malformed(o, "offers[0].envelope");
});

test("each other request kind checks its own fields", () => {
  const wire = (r: Request): Wire => viaJson(encodeRequest(r)) as Wire;
  const pull = wire(REQUESTS[2] as Request);
  malformed({ ...pull, memberOffset: -1 }, "memberOffset");
  malformed({ ...pull, pageSize: 1.5 }, "pageSize");
  malformed({ ...pull, pageSize: "50" }, "pageSize");
  const pullMissing = { ...pull };
  delete pullMissing.memberOffset;
  malformed(pullMissing, "memberOffset");
  const confirm = wire(REQUESTS[5] as Request);
  malformed({ ...confirm, hashes: "x" }, "hashes");
  malformed({ ...confirm, hashes: [HASH1, "sha256:abc"] }, "hashes[1]");
  malformed({ ...confirm, hashes: [null] }, "hashes[0]");
  const begin = wire(REQUESTS[6] as Request);
  malformed({ ...begin, coldStartId: "short" }, "coldStartId");
  malformed({ ...begin, priorLineage: { lineage: LIN1 } }, "priorLineage");
  const manifest = wire(REQUESTS[8] as Request);
  malformed({ ...manifest, pageToken: 4 }, "pageToken");
  const offers = wire(REQUESTS[10] as Request);
  malformed({ ...offers, offers: [{ ...offers.offers[0], kind: "create" }] }, "offers[0].kind");
  malformed(
    { ...offers, offers: [{ ...offers.offers[0], fromQueuedOperation: 1 }] },
    "fromQueuedOperation",
  );
  malformed(
    { ...offers, offers: [{ ...offers.offers[0], content: { hash: HASH1 } }] },
    "content.size",
  );
  malformed({ ...offers, offers: {} }, "offers");
});

test("W4: unknown fields are ignored, at every level, and do not reach the decoded value", () => {
  const w = pushWire();
  w.extra = { anything: 1 };
  w.nonce.extra = 1;
  w.report.extra = "x";
  w.cursor.extra = "x";
  w.epoch.extra = "x";
  w.operations[0].extra = "x";
  w.operations[0].content.extra = "x";
  w.operations[1].base.extra = "x";
  w.operations[5].members[0].extra = "x";
  const r = decodeRequestV1(w);
  assert.equal(r.kind, "request");
  assert.deepEqual(r.kind === "request" ? r.request : null, REQUESTS[0]);
});

test("a prototype key in the body never becomes a field", () => {
  const w = JSON.parse(JSON.stringify(pushWire()));
  const hostile = JSON.parse('{"__proto__": {"kind": "push"}, "constructor": 1}');
  const r = decodeRequestV1({ ...hostile, ...JSON.parse(JSON.stringify(w)) });
  assert.equal(r.kind, "request");
  assert.equal(({} as Record<string, unknown>).kind, undefined);
  const inherited = Object.create({ kind: "push", version: 1 });
  assert.equal(decodeRequestV1(inherited).kind, "malformed");
});

// ----- W4 exception: a cold-start request never ignores a base, delete or move ------------

function coldWire(index: number): Wire {
  return viaJson(encodeRequest(REQUESTS[index] as Request)) as Wire;
}
const COLD = [
  ["cold-start-begin", 6],
  ["manifest", 8],
  ["offer", 10],
] as const;

const FORBIDDEN: [string, (w: Wire) => void][] = [
  ["a top-level base", (w) => (w.base = { revision: REV1, epoch: EPOCH1 })],
  ["a top-level base that is not even a valid reference", (w) => (w.base = "junk")],
  ["a top-level move target", (w) => (w.toPath = "x/y.md")],
  [
    "a delete operation",
    (w) => (w.operations = [{ ...BASE, operationId: OP1, kind: "delete", file: FILE1 }]),
  ],
  ["a move operation", (w) => (w.operations = [{ kind: "move" }])],
  ["a folder-move operation", (w) => (w.operations = [{ kind: "folder-move", members: [] }])],
  [
    "an edit that names a base",
    (w) => (w.operations = [{ kind: "edit", base: { revision: REV1, epoch: EPOCH1 } }]),
  ],
  ["an operation with a base and no kind", (w) => (w.operations = [{ base: "x" }])],
  [
    "a late operation hiding behind a harmless one",
    (w) => (w.operations = [{ kind: "create" }, { kind: "delete" }]),
  ],
  [
    "an offer that names a base",
    (w) => (w.offers = [{ ...offer, base: { revision: REV1, epoch: EPOCH1 } }]),
  ],
  ["an offer of kind delete", (w) => (w.offers = [{ ...offer, kind: "delete" }])],
  ["an offer of kind move", (w) => (w.offers = [{ ...offer, kind: "move" }])],
  [
    "a member that names a base",
    (w) => (w.members = [{ base: { revision: REV1, epoch: EPOCH1 } }]),
  ],
  ["a member with a target path", (w) => (w.members = [{ toPath: "x" }])],
  [
    "a nested member with a base",
    (w) => (w.operations = [{ kind: "create", members: [{ base: "x" }] }]),
  ],
  [
    "a delete in an operations object",
    (w) =>
      (w.operations = { kind: "delete", file: FILE1, base: { revision: REV1, epoch: EPOCH1 } }),
  ],
  ["a move in an operations object", (w) => (w.operations = { kind: "move" })],
  ["a base in an operations object", (w) => (w.operations = { edit: { base: "x" } })],
  ["a top-level delete field", (w) => (w.delete = { file: FILE1 })],
  ["a top-level move field", (w) => (w.move = { file: FILE1, toPath: "b.md" })],
  ["a delete field that is only a flag", (w) => (w.delete = true)],
  ["a base nested inside an offer", (w) => (w.offers = [{ ...offer, extra: { base: "x" } }])],
  ["a base revision named on an offer", (w) => (w.offers = [{ ...offer, baseRevision: REV1 }])],
  ["a base nested inside the report", (w) => (w.report.extra = { base: "x" })],
  ["a base deep inside an unknown field", (w) => (w.note = [[{ a: [{ b: { base: "x" } }] }]])],
  ["a delete operation inside an unknown field", (w) => (w.note = { list: [{ kind: "delete" }] })],
  ["a move target inside an unknown field", (w) => (w.note = { later: { toPath: "x" } })],
];

test("W4 exception: a cold-start request that names a base, delete or move is never ignored", () => {
  for (const [kind, index] of COLD) {
    for (const [name, mutate] of FORBIDDEN) {
      const w = coldWire(index);
      mutate(w);
      const r = decodeRequestV1(w);
      assert.equal(r.kind, "cold-start-violation", `${kind}: ${name}`);
      if (r.kind === "cold-start-violation") {
        // Check 11 treats it as well formed, so check 12 can name the violation.
        assert.equal(r.envelope.kind, kind);
        assert.equal(r.envelope.nonce.counter, 5n);
        assert.deepEqual(r.envelope.epoch, signedEpoch);
        assert.ok(r.reason.length > 0);
      }
    }
  }
});

test("a cold-start request that names nothing forbidden is well formed, and its extras are ignored", () => {
  for (const [kind, index] of COLD) {
    const harmless: [string, (w: Wire) => void][] = [
      ["a null base", (w) => (w.base = null)],
      ["an unknown field", (w) => (w.note = "hello")],
      [
        "a create operation without a base",
        (w) => (w.operations = [{ kind: "create", path: "a.md" }]),
      ],
      ["an empty operations list", (w) => (w.operations = [])],
      ["an empty members list", (w) => (w.members = [])],
      ["null delete and move fields", (w) => Object.assign(w, { delete: null, move: null })],
      ["a nested null base", (w) => (w.note = { base: null, toPath: null })],
      ["words that only sound forbidden", (w) => (w.note = { moved: 1, deleted: 2, baseline: 3 })],
      ["forbidden words as values", (w) => (w.note = { title: "delete", tags: ["move", "base"] })],
      ["a harmless nested kind", (w) => (w.note = { kind: "create" })],
      ["an operations object naming nothing", (w) => (w.operations = { kind: "create" })],
    ];
    for (const [name, mutate] of harmless) {
      const w = coldWire(index);
      mutate(w);
      const r = decodeRequestV1(w);
      assert.equal(r.kind, "request", `${kind}: ${name}`);
      assert.deepEqual(
        r.kind === "request" ? r.request : null,
        REQUESTS[index],
        `${kind}: ${name}`,
      );
    }
  }
});

test("W4 exception: a body nested too deeply for recursion is still searched", () => {
  const w = coldWire(10);
  let deep: unknown = { kind: "delete" };
  for (let i = 0; i < 200000; i++) deep = [deep];
  w.note = deep;
  assert.equal(decodeRequestV1(w).kind, "cold-start-violation");
});

test("a path that spells a forbidden word still decodes as an offer", () => {
  const w = coldWire(10);
  w.offers = [{ ...offer, path: "base/delete/move.md" }];
  assert.equal(decodeRequestV1(w).kind, "request");
});

test("a base, delete or move in a push or pull is not a cold-start violation", () => {
  const push = pushWire();
  push.base = { revision: REV1, epoch: EPOCH1 };
  assert.equal(decodeRequestV1(push).kind, "request");
  const pull = coldWire(2);
  pull.operations = [{ kind: "delete", base: "x" }];
  assert.equal(decodeRequestV1(pull).kind, "request");
});

test("a cold-start request with a broken envelope is malformed, not a violation", () => {
  const w = coldWire(6);
  w.base = { revision: REV1, epoch: EPOCH1 };
  w.nonce.counter = 5;
  assert.equal(decodeRequestV1(w).kind, "malformed");
  const v = coldWire(10);
  v.offers = [{ ...offer, base: "x" }];
  v.version = 2;
  assert.equal(decodeRequestV1(v).kind, "malformed");
});

test("a valid cold-start request that carries a forbidden field and a malformed body is still a violation", () => {
  // The forbidden field decides first. Check 11 passes it so that check 12 can reject it.
  const w = coldWire(6);
  w.base = "junk";
  w.priorLineage = 12;
  assert.equal(decodeRequestV1(w).kind, "cold-start-violation");
});

// ----- transfer requests ------------------------------------------------------------------

test("a transfer request is checked field by field", () => {
  const status = viaJson(encodeRequest(REQUESTS[12] as Request)) as Wire;
  const chunk = viaJson(encodeRequest(REQUESTS[13] as Request)) as Wire;
  const download = viaJson(encodeRequest(REQUESTS[14] as Request)) as Wire;
  malformed({ ...status, version: 2 });
  malformed({ ...status, size: -1 }, "size");
  malformed({ ...status, chunkSize: 1.5 }, "chunkSize");
  malformed({ ...status, hash: "sha256:00" }, "hash");
  malformed({ ...status, vault: null }, "vault");
  malformed({ ...status, coldStartId: "x" }, "coldStartId");
  malformed({ ...status, lineage: 5 }, "lineage");
  const noLineage = { ...status };
  delete noLineage.lineage;
  malformed(noLineage, "lineage");
  malformed({ ...chunk, index: -1 }, "index");
  malformed({ ...chunk, index: 2 ** 53 }, "index");
  malformed({ ...chunk, chunkHash: HASH2.toUpperCase() }, "chunkHash");
  for (const bad of ["A", "AAA", "AA=", "AA=A", "AAA!", "-_-_", "AA A", 5, null]) {
    malformed({ ...chunk, bytes: bad }, "bytes");
  }
  for (const good of ["", "AAAA", "AA==", "AAA=", "QUJD"]) {
    assert.equal(decodeRequestV1({ ...chunk, bytes: good }).kind, "request", good);
  }
  malformed({ ...download, offset: -1 }, "offset");
  malformed({ ...download, length: null }, "length");
  malformed({ ...download, source: null }, "source");
  malformed({ ...download, source: {} }, "source");
  malformed({ ...download, source: [] }, "source");
  malformed({ ...download, source: { hash: HASH1, revision: ref(REV1) } }, "source");
  malformed({ ...download, source: { hash: HASH1, file: FILE1, current: true } }, "source");
  malformed({ ...download, source: { file: FILE1 } }, "current");
  malformed({ ...download, source: { file: FILE1, current: false } }, "current");
  malformed({ ...download, source: { current: true } }, "file");
  malformed({ ...download, source: { revision: REV1 } }, "revision");
  malformed({ ...download, source: { hash: "x" } }, "hash");
});

test("a transfer request ignores unknown fields", () => {
  const w = viaJson(encodeRequest(REQUESTS[12] as Request)) as Record<string, unknown>;
  w.extra = 1;
  assert.deepEqual(decodeRequestV1(w), { kind: "request", request: REQUESTS[12] });
});

test("a capabilities request carries a version and decodes for any version", () => {
  assert.deepEqual(decodeRequestV1({ kind: "capabilities", version: 99, extra: 1 }), {
    kind: "request",
    request: { kind: "capabilities", version: 99 },
  });
  malformed({ kind: "capabilities", version: "1" }, "version");
  malformed({ kind: "capabilities" }, "version");
  malformed({ kind: "capabilities", version: -1 }, "version");
});

test("decodeAnyRequest agrees with stage 2 on every kind and on a malformed body", () => {
  assert.equal(decodeAnyRequest({ kind: "nope" }).ok, false);
  assert.equal(decodeAnyRequest(null).ok, false);
  assert.equal(decodeAnyRequest({ kind: "hint", vault: "v", epoch: EPOCH1, head: "1" }).ok, false);
});

test("a message body that is not JSON is reported, not thrown", () => {
  assert.equal(parseMessageText("{").ok, false);
  assert.equal(parseMessageText("").ok, false);
  assert.equal(parseMessageText("undefined").ok, false);
  const r = parseMessageText('{"a":[1,2]}');
  assert.ok(r.ok);
  assert.deepEqual(r.value, { a: [1, 2] });
});

// ----- responses --------------------------------------------------------------------------

const rbase = (counter: bigint | null = 7n) => ({
  version: 1,
  epoch: EPOCH1,
  signedEpoch,
  requestCounter: counter === null ? null : toCounter(counter),
});

const entry: PresentedEntry = {
  kind: "merge",
  seq: toSeq(SEQ_BIG),
  file: null,
  revisions: [
    {
      file: FILE1,
      revision: ref(REV1),
      hash: HASH1,
      size: 5,
      path: path("a.md"),
      state: "live",
      changes: ["content"],
      role: "device-version",
    },
    {
      file: FILE1,
      revision: ref(REV2),
      hash: HASH2,
      size: 6,
      path: path("a.md"),
      state: "live",
      changes: ["content", "path"],
      role: "merged",
    },
  ],
  members: [{ file: FILE2, revision: ref(REV2), fromPath: path("a"), toPath: path("b") }],
  holdId: HOLD1,
  autoMerged: true,
  envelope: null,
};

const result = {
  operationId: OP1,
  outcome: "committed",
  revision: ref(REV1),
  position: position(SEQ_BIG),
  file: FILE1,
  currentPath: path("a.md"),
  contentHash: HASH1,
} as const;

const RESPONSES = [
  {
    ...rbase(COUNTER_BIG),
    kind: "push-result",
    results: [result],
    seen: position(SEQ_BIG),
  } as PushResponse,
  { ...rbase(null), kind: "offer-result", results: [], seen: position(0n) } as OfferResponse,
  { ...rbase(), kind: "report-accepted", seen: position(1n) } as ReportResponse,
  {
    ...rbase(),
    kind: "held-confirmation",
    results: [
      { hash: HASH1, state: "held" },
      { hash: HASH2, state: "not-held" },
    ],
    seen: position(1n),
  } as ConfirmHeldResponse,
  {
    ...rbase(),
    kind: "pull-page",
    start: position(100n),
    end: position(100n),
    entries: [entry],
    more: true,
    remainingBeforePage: 2 ** 53 - 1,
    head: position(SEQ_BIG + 10n),
    floor: toSeq(SEQ_BIG),
    continuation: { seq: toSeq(SEQ_BIG), memberOffset: 3 },
  } as PullPage,
  {
    ...rbase(),
    kind: "pull-page",
    start: position(1n),
    end: position(2n),
    entries: [],
    more: false,
    remainingBeforePage: 0,
    head: position(2n),
    floor: toSeq(0n),
    continuation: null,
  } as PullPage,
  {
    ...rbase(),
    kind: "manifest-page",
    snapshot: position(100n),
    totalFiles: 2,
    files: [
      {
        file: FILE1,
        path: path("a.md"),
        revision: ref(REV1),
        hash: HASH1,
        size: 5,
        lastSeq: toSeq(SEQ_BIG),
      },
    ],
    nextPageToken: "t",
  } as ManifestPage,
  { ...rbase(), kind: "snapshot-expired" } as ManifestSnapshotExpired,
  { ...rbase(), kind: "cold-start-begun", lineage: signedLineage } as ColdStartBeginResponse,
  { ...rbase(), signedEpoch: null, kind: "rejection", code: "epoch-mismatch" } as Rejection,
  {
    ...rbase(),
    kind: "rejection",
    code: "version-unsupported",
    supportedVersions: [1],
  } as Rejection,
  {
    ...rbase(),
    kind: "rejection",
    code: "identity-conflict",
    reason: "unverified-value",
  } as Rejection,
  {
    ...rbase(),
    kind: "upload-status",
    state: "open",
    receivedChunks: [0, 2, 9],
  } as UploadStatusResponse,
  {
    ...rbase(),
    kind: "upload-chunk",
    accepted: false,
    state: "assembled-hash-mismatch",
    receivedChunks: [],
  } as UploadChunkResponse,
  {
    ...rbase(),
    kind: "download",
    hash: HASH1,
    offset: 0,
    totalSize: 3,
    bytes: "QUJD",
  } as DownloadResponse,
  {
    ...rbase(),
    kind: "download",
    hash: HASH1,
    offset: 0,
    totalSize: 3,
    bytes: "",
    current: { revision: ref(REV1), path: path("a.md"), state: "deleted" },
  } as DownloadResponse,
  { ...rbase(), kind: "download-not-held" } as DownloadNotHeldResponse,
];

test("every response kind round-trips through the wire", () => {
  for (const response of RESPONSES) {
    const wire = viaJson(encodeResponse(response));
    const back = decodeResponse(wire);
    assert.ok(back.ok, `${response.kind}: ${back.ok ? "" : back.reason}`);
    assert.deepEqual(back.value, response, response.kind);
  }
});

test("a sequence above 2^53 in a response travels as a decimal string", () => {
  const page = encodeResponse(RESPONSES[4] as PullPage) as Wire;
  assert.equal(page.floor, "9007199254740993");
  assert.equal(page.head.seq, "9007199254741003");
  assert.equal(page.entries[0].seq, "9007199254740993");
  assert.equal(page.continuation.seq, "9007199254740993");
  assert.equal(page.requestCounter, "7");
  const push = encodeResponse(RESPONSES[0] as PushResponse) as Wire;
  assert.equal(push.requestCounter, "9223372036854775807");
  assert.equal(push.results[0].position.seq, "9007199254740993");
});

test("every response states its epoch and its version, and a hint does not state a version", () => {
  for (const response of RESPONSES) {
    const wire = encodeResponse(response) as Record<string, unknown>;
    assert.equal(wire.epoch, EPOCH1, response.kind);
    assert.equal(wire.version, 1, response.kind);
    assert.ok("signedEpoch" in wire && "requestCounter" in wire, response.kind);
  }
});

test("a response is refused when a base field is wrong or missing", () => {
  const good = viaJson(encodeResponse(RESPONSES[2] as ReportResponse)) as Wire;
  const bad: [string, (w: Wire) => void][] = [
    ["epoch missing", (w) => delete w.epoch],
    ["epoch not a UUID", (w) => (w.epoch = "x")],
    ["epoch null", (w) => (w.epoch = null)],
    ["version missing", (w) => delete w.version],
    ["version a string", (w) => (w.version = "1")],
    ["signedEpoch key missing", (w) => delete w.signedEpoch],
    ["signedEpoch half there", (w) => (w.signedEpoch = { epoch: EPOCH1 })],
    ["requestCounter key missing", (w) => delete w.requestCounter],
    ["requestCounter a JSON number", (w) => (w.requestCounter = 7)],
    ["seen missing", (w) => delete w.seen],
    ["seen seq a number", (w) => (w.seen.seq = 1)],
    ["kind unknown", (w) => (w.kind = "report")],
    ["kind missing", (w) => delete w.kind],
  ];
  for (const [name, mutate] of bad) {
    const w = JSON.parse(JSON.stringify(good));
    mutate(w);
    assert.equal(decodeResponse(w).ok, false, name);
  }
  assert.equal(decodeResponse(null).ok, false);
  assert.equal(decodeResponse([]).ok, false);
  assert.equal(decodeResponse("x").ok, false);
});

test("a pull page, a manifest page and their entries are checked", () => {
  const page = viaJson(encodeResponse(RESPONSES[4] as PullPage)) as Wire;
  const manifest = viaJson(encodeResponse(RESPONSES[6] as ManifestPage)) as Wire;
  const bad: [Wire, string, (w: Wire) => void][] = [
    [page, "remainingBeforePage negative", (w) => (w.remainingBeforePage = -1)],
    [page, "remainingBeforePage above 2^53 - 1", (w) => (w.remainingBeforePage = 2 ** 53)],
    [page, "floor a number", (w) => (w.floor = 5)],
    [page, "more a string", (w) => (w.more = "yes")],
    [page, "continuation without memberOffset", (w) => delete w.continuation.memberOffset],
    [page, "continuation seq a number", (w) => (w.continuation.seq = 3)],
    [page, "entry kind unknown", (w) => (w.entries[0].kind = "rename")],
    [page, "entry envelope not empty", (w) => (w.entries[0].envelope = "x")],
    [page, "entry envelope missing", (w) => delete w.entries[0].envelope],
    [page, "entry changes repeat", (w) => (w.entries[0].revisions[1].changes = ["path", "path"])],
    [page, "entry change unknown", (w) => (w.entries[0].revisions[0].changes = ["both"])],
    [page, "entry role unknown", (w) => (w.entries[0].revisions[0].role = "old")],
    [page, "entry state unknown", (w) => (w.entries[0].revisions[0].state = "gone")],
    [page, "entry revision not qualified", (w) => (w.entries[0].revisions[0].revision = REV1)],
    [page, "entry member lacks fromPath", (w) => delete w.entries[0].members[0].fromPath],
    [page, "entry holdId not an id", (w) => (w.entries[0].holdId = "x")],
    [page, "entry seq a number", (w) => (w.entries[0].seq = 1)],
    [manifest, "totalFiles negative", (w) => (w.totalFiles = -1)],
    [manifest, "lastSeq a number", (w) => (w.files[0].lastSeq = 4)],
    [manifest, "file size fractional", (w) => (w.files[0].size = 0.5)],
    [manifest, "nextPageToken a number", (w) => (w.nextPageToken = 2)],
    [manifest, "snapshot missing", (w) => delete w.snapshot],
  ];
  for (const [good, name, mutate] of bad) {
    const w = JSON.parse(JSON.stringify(good));
    mutate(w);
    assert.equal(decodeResponse(w).ok, false, name);
  }
  assert.ok(decodeResponse(page).ok);
  assert.ok(decodeResponse(manifest).ok);
});

test("an upload or download response is checked", () => {
  const status = viaJson(encodeResponse(RESPONSES[12] as UploadStatusResponse)) as Wire;
  const chunk = viaJson(encodeResponse(RESPONSES[13] as UploadChunkResponse)) as Wire;
  const download = viaJson(encodeResponse(RESPONSES[14] as DownloadResponse)) as Wire;
  const cases: [Wire, (w: Wire) => void][] = [
    [status, (w) => (w.state = "assembled-hash-mismatch")],
    [status, (w) => (w.state = "closed")],
    [status, (w) => (w.receivedChunks = [-1])],
    [status, (w) => (w.receivedChunks = "0")],
    [chunk, (w) => (w.accepted = 0)],
    [chunk, (w) => (w.state = "")],
    [download, (w) => (w.totalSize = -1)],
    [download, (w) => (w.bytes = "A")],
    [download, (w) => (w.current = { revision: ref(REV1), path: "a", state: "gone" })],
    [download, (w) => (w.hash = "x")],
  ];
  for (const [good, mutate] of cases) {
    const w = JSON.parse(JSON.stringify(good));
    mutate(w);
    assert.equal(decodeResponse(w).ok, false);
  }
});

test("a rejection with an unknown code is refused, and every known code decodes", () => {
  const w = viaJson(encodeResponse(RESPONSES[9] as Rejection)) as Wire;
  assert.equal(decodeResponse({ ...w, code: "teapot" }).ok, false);
  assert.equal(decodeResponse({ ...w, code: undefined }).ok, false);
  assert.equal(decodeResponse({ ...w, reason: 5 }).ok, false);
  assert.equal(
    decodeResponse({ ...w, code: "version-unsupported", supportedVersions: ["1"] }).ok,
    false,
  );
  for (const code of [
    "not-authorized",
    "device-suspended",
    "cursor-outside-history",
    "epoch-mismatch",
    "nonce-regressed",
    "request-duplicate",
    "cursor-expired",
    "cursor-regressed",
    "envelope-unsupported",
    "cold-start-violation",
  ]) {
    assert.ok(decodeResponse({ ...w, code }).ok, code);
  }
  assert.ok(decodeResponse({ ...w, code: "sync-unavailable", reason: "plain-file-pending" }).ok);
  assert.equal(decodeResponse({ ...w, code: "sync-unavailable" }).ok, false);
  assert.equal(decodeResponse({ ...w, code: "identity-conflict" }).ok, false);
  assert.equal(decodeResponse({ ...w, code: "version-unsupported" }).ok, false);
});

test("encodeResponse refuses a response of an unknown kind and an incomplete rejection", () => {
  assert.throws(() => encodeResponse({ ...rbase(), kind: "other" } as never), RangeError);
  assert.throws(
    () => encodeResponse({ ...rbase(), kind: "rejection", code: "identity-conflict" } as Rejection),
    RangeError,
  );
});

test("W6: no response carries a timestamp, and the keys are exactly the contract's", () => {
  const wire = encodeResponse(RESPONSES[2] as ReportResponse) as Record<string, unknown>;
  assert.deepEqual(Object.keys(wire).sort(), [
    "epoch",
    "kind",
    "requestCounter",
    "seen",
    "signedEpoch",
    "version",
  ]);
});

// ----- hints and capabilities -------------------------------------------------------------

test("a hint carries a vault, an epoch and a head and nothing else (FR-102)", () => {
  const wire = encodeHint({ kind: "hint", vault: "vault-1", epoch: EPOCH1, head: toSeq(SEQ_BIG) });
  assert.deepEqual(wire, {
    kind: "hint",
    vault: "vault-1",
    epoch: EPOCH1,
    head: "9007199254740993",
  });
  assert.deepEqual(Object.keys(wire as object), ["kind", "vault", "epoch", "head"]);
  const back = decodeHint(viaJson(wire));
  assert.ok(back.ok);
  assert.equal(back.value.head, SEQ_BIG);
  // A hint states no version, so a missing version is not a fault.
  assert.ok("version" in (wire as object) === false);
  // Extra fields are ignored and never copied into the decoded hint.
  const extra = decodeHint({ kind: "hint", vault: "v", epoch: EPOCH1, head: "5", files: ["a.md"] });
  assert.ok(extra.ok);
  assert.deepEqual(Object.keys(extra.value), ["kind", "vault", "epoch", "head"]);
  for (const bad of [
    { kind: "hint", vault: "v", epoch: EPOCH1, head: 5 },
    { kind: "hint", vault: "v", epoch: "x", head: "5" },
    { kind: "hint", vault: 4, epoch: EPOCH1, head: "5" },
    { kind: "hint", epoch: EPOCH1, head: "5" },
    { kind: "pull", vault: "v", epoch: EPOCH1, head: "5" },
    { vault: "v", epoch: EPOCH1, head: "5" },
    null,
    "hint",
  ]) {
    assert.equal(decodeHint(bad).ok, false, JSON.stringify(bad));
  }
});

test("a capabilities response states the versions, the chunk size and that the server is single-host", () => {
  const caps = {
    version: 1,
    epoch: EPOCH1,
    currentVersion: 1,
    previousVersion: null,
    chunkSize: 1048576,
    singleHost: true,
  } as const;
  const wire = viaJson(encodeCapabilitiesResponse(caps));
  assert.deepEqual(decodeCapabilitiesResponse(wire), { ok: true, value: caps });
  assert.ok(decodeCapabilitiesResponse({ ...caps, previousVersion: 0 }).ok);
  for (const bad of [
    { ...caps, singleHost: false },
    { ...caps, singleHost: "true" },
    { ...caps, chunkSize: -1 },
    { ...caps, chunkSize: 1.5 },
    { ...caps, currentVersion: "1" },
    { ...caps, epoch: "x" },
    { ...caps, previousVersion: undefined },
  ]) {
    assert.equal(decodeCapabilitiesResponse(bad).ok, false, JSON.stringify(bad));
  }
  const missing = { ...caps } as Record<string, unknown>;
  delete missing.singleHost;
  assert.equal(decodeCapabilitiesResponse(missing).ok, false);
});
