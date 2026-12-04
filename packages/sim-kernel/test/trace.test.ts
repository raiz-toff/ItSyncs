import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { encodeTraceEvent, Trace, type TraceEvent, type TraceField } from "#src/trace.js";

const sha256 = (bytes: Uint8Array): Uint8Array =>
  new Uint8Array(createHash("sha256").update(bytes).digest());

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

// Every expected value below was produced by a separate Python program that writes the encoding
// out by hand from the format in trace.ts and hashes it with hashlib. None comes from this code.
const GENESIS = "64c7b06d56a5126af441d94407f8dd2efcf8680a72a74edfa013f852f46045a5";

const GOLDEN: readonly {
  time: number;
  kind: string;
  fields: readonly TraceField[];
  bytes: string;
  head: string;
}[] = [
  {
    time: 0,
    kind: "deliver",
    fields: [
      ["device", "A"],
      ["op", 7],
    ],
    bytes:
      "000000000000000000000000000000000000000764656c697665720000000200000006646576696365030000000141000000026f7002000000000000000007",
    head: "338d293dcf030e6fe12e84ecdb9cbdb10f15f1c4bba90ab8d687270b3ce7e171",
  },
  {
    time: 250,
    kind: "crash",
    fields: [
      ["point", "S4-committed"],
      ["lost", true],
      ["note", null],
    ],
    bytes:
      "000000000000000100000000000000fa0000000563726173680000000300000005706f696e74030000000c53342d636f6d6d6974746564000000046c6f73740101000000046e6f746500",
    head: "0fca785d161e8b30bc2a125701deaada055cd53603dedc52f9f7e1a8b0fab88f",
  },
  {
    time: Number.MAX_SAFE_INTEGER,
    kind: "café",
    fields: [
      ["delta", -3],
      ["raw", Uint8Array.of(0, 255)],
      ["list", [1, "İ"]],
    ],
    bytes:
      "0000000000000002001fffffffffffff00000005636166c3a9000000030000000564656c74610201000000000000000300000003726177040000000200ff000000046c6973740500000002020000000000000000010300000002c4b0",
    head: "14eb10646a2653794240e3595372cc5960ab54f9a7046bbc70512f244d8143a3",
  },
];

test("an empty trace has the independently computed genesis digest", () => {
  assert.equal(new Trace({ hash: sha256 }).digest, GENESIS);
});

test("events encode to the independently computed bytes and chain to the golden digests", () => {
  const trace = new Trace({ hash: sha256 });
  GOLDEN.forEach(({ time, kind, fields, bytes, head }, index) => {
    const event = trace.record(time, kind, fields);
    assert.equal(event.index, index);
    assert.equal(hex(encodeTraceEvent(event)), bytes);
    assert.equal(trace.digest, head);
  });
  assert.equal(trace.length, GOLDEN.length);
});

test("capture changes what is kept, never the digest", () => {
  const plain = new Trace({ hash: sha256 });
  const capturing = new Trace({ hash: sha256, capture: true });
  for (const { time, kind, fields } of GOLDEN) {
    plain.record(time, kind, fields);
    capturing.record(time, kind, fields);
  }
  assert.equal(plain.digest, capturing.digest);
  assert.deepEqual(
    capturing.events.map((event) => event.kind),
    GOLDEN.map((event) => event.kind),
  );
  assert.throws(() => plain.events, /without capture/);
});

function digestOf(fields: readonly TraceField[], kind = "k", time = 1): string {
  const trace = new Trace({ hash: sha256 });
  trace.record(time, kind, fields);
  return trace.digest;
}

test("the digest changes with every part of an event", () => {
  const base = digestOf([["a", 1]]);
  assert.notEqual(digestOf([["a", 2]]), base);
  assert.notEqual(digestOf([["b", 1]]), base);
  assert.notEqual(digestOf([["a", 1]], "other"), base);
  assert.notEqual(digestOf([["a", 1]], "k", 2), base);
});

test("field order is part of the digest", () => {
  const forward = digestOf([
    ["a", 1],
    ["b", 2],
  ]);
  const backward = digestOf([
    ["b", 2],
    ["a", 1],
  ]);
  assert.notEqual(forward, backward);
});

test("event order is part of the digest", () => {
  const first = new Trace({ hash: sha256 });
  first.record(1, "a");
  first.record(1, "b");
  const second = new Trace({ hash: sha256 });
  second.record(1, "b");
  second.record(1, "a");
  assert.notEqual(first.digest, second.digest);
});

test("values of different types never encode alike", () => {
  const digests = [
    digestOf([["v", null]]),
    digestOf([["v", false]]),
    digestOf([["v", 0]]),
    digestOf([["v", ""]]),
    digestOf([["v", new Uint8Array()]]),
    digestOf([["v", []]]),
    digestOf([["v", "0"]]),
    digestOf([["v", [[]]]]),
  ];
  assert.equal(new Set(digests).size, digests.length);
});

test("text is hashed as written, with no Unicode normalisation", () => {
  assert.notEqual(digestOf([["v", "café"]]), digestOf([["v", "café"]]));
});

test("a captured event cannot be changed through the caller's values", () => {
  const raw = Uint8Array.of(1, 2);
  const list: number[] = [1];
  const trace = new Trace({ hash: sha256, capture: true });
  trace.record(0, "k", [
    ["raw", raw],
    ["list", list],
  ]);
  raw[0] = 9;
  list.push(2);
  const event = trace.events[0] as TraceEvent;
  assert.deepEqual(event.fields[0]?.[1], Uint8Array.of(1, 2));
  assert.deepEqual(event.fields[1]?.[1], [1]);
  assert.ok(Object.isFrozen(event));
});

test("record refuses values with no single canonical form", () => {
  const trace = new Trace({ hash: sha256 });
  for (const value of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
    assert.throws(() => trace.record(0, "k", [["v", value]]), RangeError);
  }
  assert.throws(() => trace.record(0, "k", [["v", "\ud800"]]), RangeError);
  assert.throws(
    () =>
      trace.record(0, "k", [
        ["a", 1],
        ["a", 2],
      ]),
    /twice/,
  );
  assert.throws(() => trace.record(0, ""), /kind/);
  assert.throws(() => trace.record(-1, "k"), RangeError);
  assert.equal(trace.length, 0);
  assert.equal(trace.digest, GENESIS);
});

test("trace time never goes backwards", () => {
  const trace = new Trace({ hash: sha256 });
  trace.record(5, "a");
  trace.record(5, "b");
  assert.throws(() => trace.record(4, "c"), /backwards/);
});

test("a hash that does not return 32 bytes is refused", () => {
  assert.throws(() => new Trace({ hash: () => new Uint8Array(20) }), /32 bytes/);
});

test("the golden digest is the same under another locale, time zone and ICU setting", () => {
  const moduleUrl = new URL("../src/trace.js", import.meta.url).href;
  const script = `
    import { createHash } from "node:crypto";
    const { Trace } = await import(${JSON.stringify(moduleUrl)});
    const hash = (bytes) => new Uint8Array(createHash("sha256").update(bytes).digest());
    const trace = new Trace({ hash });
    trace.record(0, "deliver", [["device", "A"], ["op", 7]]);
    trace.record(250, "crash", [["point", "S4-committed"], ["lost", true], ["note", null]]);
    trace.record(Number.MAX_SAFE_INTEGER, "caf\\u00e9", [
      ["delta", -3], ["raw", Uint8Array.of(0, 255)], ["list", [1, "\\u0130"]],
    ]);
    process.stdout.write(trace.digest);
  `;
  const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
  for (const locale of ["tr_TR.UTF-8", "lt_LT.UTF-8", "C"]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...env, LANG: locale, LC_ALL: locale, TZ: "Asia/Kathmandu" },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, GOLDEN[2]?.head, locale);
  }
});
