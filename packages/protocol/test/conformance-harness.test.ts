import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertDurableConnections,
  ConformanceFailure,
  type ConformanceHarness,
  createHarness,
  dataEqual,
  FaultInjectingStorage,
  failedKitCases,
  runKit,
} from "#src/testing/index.js";

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);

function harnessFor<T>(value: T): ConformanceHarness<T> {
  return createHarness({ make: () => value, reopen: () => value });
}

test("storageIo: a write that was never flushed is gone after a crash", () => {
  const io = new FaultInjectingStorage();
  io.write("a", bytes(1));
  io.crash();
  assert.equal(io.read("a"), null);
});

test("storageIo: a flushed file needs its directory flushed too", () => {
  const io = new FaultInjectingStorage();
  io.write("a", bytes(1));
  io.flushFile("a");
  io.crash();
  assert.equal(io.read("a"), null, "the name never reached the disk");

  io.write("a", bytes(1));
  io.flushFile("a");
  io.flushDirectory("");
  io.crash();
  assert.deepEqual(io.read("a"), bytes(1));
});

test("storageIo: a flushed name without flushed bytes comes back empty", () => {
  const io = new FaultInjectingStorage();
  io.write("a", bytes(1, 2, 3));
  io.flushDirectory("");
  io.crash();
  assert.deepEqual(io.read("a"), bytes());
});

test("storageIo: an unflushed overwrite returns to the last flushed bytes", () => {
  const io = new FaultInjectingStorage();
  io.write("a", bytes(1));
  io.flushFile("a");
  io.flushDirectory("");
  io.write("a", bytes(2));
  assert.deepEqual(io.read("a"), bytes(2));
  io.crash();
  assert.deepEqual(io.read("a"), bytes(1));
});

test("storageIo: a rename is lost until both directories are flushed", () => {
  const io = new FaultInjectingStorage();
  io.mkdir("d");
  io.flushDirectory("");
  io.write("a", bytes(1));
  io.flushFile("a");
  io.flushDirectory("");
  io.rename("a", "d/b");
  io.crash();
  assert.deepEqual(io.read("a"), bytes(1), "the old name is still the durable one");
  assert.equal(io.read("d/b"), null);

  io.rename("a", "d/b");
  io.flushDirectory("d");
  io.flushDirectory("");
  io.crash();
  assert.equal(io.read("a"), null);
  assert.deepEqual(io.read("d/b"), bytes(1));
});

test("storageIo: a file in a directory whose own name was not flushed is lost", () => {
  const io = new FaultInjectingStorage();
  io.mkdir("d");
  io.write("d/a", bytes(1));
  io.flushFile("d/a");
  io.flushDirectory("d");
  io.crash();
  assert.throws(() => io.read("d/a") ?? io.list("d"), RangeError);
});

test("storageIo: a removed file comes back until its directory is flushed", () => {
  const io = new FaultInjectingStorage();
  io.write("a", bytes(1));
  io.flushFile("a");
  io.flushDirectory("");
  io.remove("a");
  io.crash();
  assert.deepEqual(io.read("a"), bytes(1));
});

test("storageIo: every flush is recorded in order", () => {
  const harness = createHarness({ make: () => 1, reopen: () => 1 });
  harness.storageIo.write("a", bytes(1));
  harness.storageIo.flushFile("a");
  harness.storageIo.flushDirectory("");
  assert.deepEqual(harness.flushLog(), [
    { order: 0, kind: "file", path: "a" },
    { order: 1, kind: "directory", path: "" },
  ]);
});

test("storageIo: returned and stored bytes are copies", () => {
  const io = new FaultInjectingStorage();
  const input = bytes(1);
  io.write("a", input);
  input[0] = 9;
  const out = io.read("a") as Uint8Array;
  assert.deepEqual(out, bytes(1));
  out[0] = 8;
  assert.deepEqual(io.read("a"), bytes(1));
});

test("storageIo: a path that could escape its directory is refused", () => {
  const io = new FaultInjectingStorage();
  for (const path of ["", "../a", "a/../b", "/a", "a//b"]) {
    assert.throws(() => io.write(path, bytes(1)), RangeError, path);
  }
});

test("crashAndReopen drops unflushed writes before reopening", async () => {
  let seen: Uint8Array | null = bytes(9);
  const harness = createHarness({
    make: () => "subject",
    reopen: (subject, context) => {
      seen = context.storageIo.read("a");
      return subject;
    },
  });
  harness.storageIo.write("a", bytes(1));
  await harness.crashAndReopen(await harness.make());
  assert.equal(seen, null);
});

test("assert: deepEqual compares bigint, bytes and nested data, ignoring key order", () => {
  assert.ok(dataEqual({ a: 1n, b: [bytes(1)] }, { b: [bytes(1)], a: 1n }));
  assert.ok(!dataEqual({ a: 1n }, { a: 2n }));
  assert.ok(!dataEqual(bytes(1), bytes(2)));
  assert.ok(!dataEqual(bytes(1), [1]));
  assert.ok(!dataEqual({ a: undefined }, { b: undefined }));
  assert.ok(!dataEqual([1, 2], [1]));
  const { assert: check } = harnessFor(1);
  assert.throws(() => check.deepEqual({ a: 1 }, { a: 2 }, "values"), /values/);
  assert.throws(() => check.equal(1, 2, "numbers"), /numbers/);
  assert.throws(() => check.notEqual(1, 1, "same"), /same/);
  assert.throws(() => check.ok(false, "falsy"), /falsy/);
  assert.throws(() => check.fail("stop"), /stop/);
});

test("runKit reports every failed case by name", async () => {
  const harness = harnessFor(1);
  await assert.rejects(
    runKit(harness, "kit", {
      passes: () => harness.assert.ok(true, "fine"),
      "fails on assert": () => harness.assert.ok(false, "broken"),
      "fails by throwing": () => {
        throw new Error("boom");
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof ConformanceFailure);
      assert.deepEqual(
        error.failures.map((failure) => failure.caseName),
        ["fails on assert", "fails by throwing"],
      );
      return true;
    },
  );
});

test("runKit fails a case that made no assertion", async () => {
  const harness = harnessFor(1);
  const failed = await failedKitCases(() => runKit(harness, "kit", { "checks nothing": () => {} }));
  assert.deepEqual(failed, ["checks nothing"]);
});

test("durabilityReport: SQLite must run with wal and full on every connection", async () => {
  const report = (journalMode: string, synchronous: string) =>
    createHarness({
      make: () => 1,
      reopen: () => 1,
      durabilityReport: () => ({ engine: "sqlite", connections: [{ journalMode, synchronous }] }),
    });
  await assertDurableConnections(report("wal", "full"));
  await assert.rejects(assertDurableConnections(report("delete", "full")), /journal_mode/);
  await assert.rejects(assertDurableConnections(report("wal", "normal")), /synchronous/);
  await assert.rejects(
    assertDurableConnections(
      createHarness({
        make: () => 1,
        reopen: () => 1,
        durabilityReport: () => ({ engine: "sqlite", connections: [] }),
      }),
    ),
    /open connections/,
  );
});

test("protect goes through the implementation's hook", async () => {
  const seen: unknown[] = [];
  const harness = createHarness({
    make: () => "subject",
    reopen: (subject) => subject,
    protect: (_subject, protection) => {
      seen.push(protection);
    },
  });
  const protection = { kind: "undo-point", vault: "v", undoPointId: "u", revisions: [] } as const;
  await harness.protect("subject", protection);
  assert.deepEqual(seen, [protection]);
  assert.throws(() => harnessFor("x").protect("x", protection), /no protect hook/);
});
