import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentHash,
  type DeviceId,
  fileIdFromBytes,
  type MergeInput,
  type OperationId,
  operationIdFromBytes,
  revisionIdFromBytes,
  sha256ContentHash,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  createHarness,
  type MergePolicySubject,
  type Protection,
  runMergePolicyConformance,
} from "@obsidockd/protocol/testing";
import type { DeleteRequest } from "@obsidockd/server-core";
import {
  type DeleteGuardSubject,
  type RetentionSubject,
  runDeleteGuardConformance,
  runRetentionConformance,
} from "@obsidockd/server-core/testing";
import { LineMergePolicy, mergeLines, splitLines } from "#src/models/line-merge.js";
import { RetentionModel, type RetentionModelOptions } from "#src/models/retention-model.js";
import {
  DEFAULT_THRESHOLD_GUARD_LIMITS,
  ThresholdDeleteGuard,
  type ThresholdGuardLimits,
  thresholdHoldId,
} from "#src/models/threshold-guard.js";
import { RandomStream, Xoshiro128StarStar } from "#src/rng.js";

const path = (text: string): VaultPath => text as VaultPath;
const text = (lines: readonly string[]): Uint8Array => utf8Encode(lines.join(""));
const input = (
  at: string,
  base: readonly string[],
  device: readonly string[],
  server: readonly string[],
): MergeInput => ({ path: path(at), base: text(base), device: text(device), server: text(server) });
const decoded = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

// MergePolicy: the line merge.

const BASE = ["# Title\n", "one\n", "two\n", "three\n", "four\n"];

function lineMergeSubject(): MergePolicySubject {
  return {
    policy: new LineMergePolicy(),
    mergeable: [
      input(
        "notes/a.md",
        BASE,
        ["# Title\n", "one, edited on the device\n", "two\n", "three\n", "four\n"],
        ["# Title\n", "one\n", "two\n", "three\n", "four, edited on the server\n"],
      ),
      input("notes/b.txt", BASE, BASE, [...BASE, "five\n"]),
      input("notes/c.md", [], ["device\n"], []),
    ],
    opaque: [input("image.png", BASE, [...BASE, "x\n"], ["y\n", ...BASE])],
    failing: [
      input(
        "notes/d.md",
        BASE,
        ["# Title\n", "one by the device\n", "two\n", "three\n", "four\n"],
        ["# Title\n", "one by the server\n", "two\n", "three\n", "four\n"],
      ),
      {
        path: path("notes/e.md"),
        base: text(BASE),
        device: Uint8Array.of(0xff, 0xfe, 0x0a),
        server: text(BASE),
      },
      input("notes/f.md", ["a\n"], ["<<<<<<< ours\n", "a\n"], ["a\n", "b\n"]),
    ],
  };
}

test("LineMergePolicy passes the MergePolicy kit", async () => {
  const report = await runMergePolicyConformance(
    createHarness<MergePolicySubject>({ make: lineMergeSubject, reopen: (subject) => subject }),
  );
  assert.equal(report.cases.length, 5);
});

test("the line merge takes each side's change to separate lines", () => {
  const [first] = lineMergeSubject().mergeable;
  const result = new LineMergePolicy().merge(first as MergeInput);
  assert.equal(result.kind, "merged");
  if (result.kind !== "merged") return;
  assert.equal(
    decoded(result.content),
    "# Title\none, edited on the device\ntwo\nthree\nfour, edited on the server\n",
  );
});

test("the line merge takes the changed side when one side is unchanged, and keeps no newline", () => {
  const policy = new LineMergePolicy();
  const base = ["a\n", "b"];
  const changed = ["a\n", "b\n", "c"];
  for (const [device, server] of [
    [base, changed],
    [changed, base],
    [changed, changed],
  ] as const) {
    const result = policy.merge(input("x.md", base, device, server));
    assert.deepEqual(result, { kind: "merged", content: text(changed) });
  }
});

test("the line merge names why it could not merge", () => {
  const policy = new LineMergePolicy();
  const reasons = lineMergeSubject().failing.map((item) => {
    const result = policy.merge(item);
    return result.kind === "conflict" ? result.reason : "merged";
  });
  assert.deepEqual(reasons, ["overlapping-edits", "not-utf8", "merged-content-invalid"]);
  assert.deepEqual(policy.merge(lineMergeSubject().opaque[0] as MergeInput), {
    kind: "conflict",
    reason: "opaque-file-type",
  });
  const small = new LineMergePolicy({ maxCells: 4 });
  assert.deepEqual(small.merge(input("x.md", BASE, BASE, [...BASE, "y\n"])), {
    kind: "conflict",
    reason: "too-large-to-merge",
  });
});

test("the validator checks content on its own terms", () => {
  const policy = new LineMergePolicy();
  const accepted = { kind: "accepted" };
  assert.deepEqual(policy.validate({ path: path("a.md"), content: text(BASE) }), accepted);
  // A setext heading underline is ordinary Markdown, not a conflict marker.
  assert.deepEqual(
    policy.validate({ path: path("a.md"), content: text(["T\n", "=======\n"]) }),
    accepted,
  );
  assert.deepEqual(policy.validate({ path: path("a.md"), content: text([">>>>>>> theirs\n"]) }), {
    kind: "rejected",
    reason: "conflict-marker",
  });
  assert.deepEqual(policy.validate({ path: path("a.md"), content: Uint8Array.of(0x61, 0) }), {
    kind: "rejected",
    reason: "nul-byte",
  });
  assert.deepEqual(policy.validate({ path: path("a.md"), content: Uint8Array.of(0xc3) }), {
    kind: "rejected",
    reason: "not-utf8",
  });
  assert.deepEqual(
    policy.validate({ path: path("a.png"), content: Uint8Array.of(0xc3, 0) }),
    accepted,
  );
  assert.equal(policy.mergeability(path("Notes/UPPER.MD")), "mergeable");
  assert.equal(policy.mergeability(path("notes/a.canvas")), "opaque");
});

test("a byte-order mark survives the merge", () => {
  const bom = "﻿a\n";
  const result = new LineMergePolicy().merge(input("x.md", [bom], [bom], [bom, "b\n"]));
  assert.deepEqual(result, { kind: "merged", content: utf8Encode(`${bom}b\n`) });
});

test("random three-way edits merge deterministically, and every merge validates", () => {
  const stream = new RandomStream("models-merge", new Xoshiro128StarStar(1, 2, 3, 4));
  const words = ["alpha\n", "beta\n", "gamma\n", "delta\n", "epsilon\n", "zeta"];
  const edit = (lines: readonly string[]): string[] => {
    const out = [...lines];
    for (let n = stream.nextBelow(3); n > 0; n--) {
      const at = stream.nextBelow(out.length + 1);
      if (stream.chance(1, 2) && at < out.length) out.splice(at, 1);
      else out.splice(at, 0, stream.pick(words));
    }
    return out;
  };
  const policy = new LineMergePolicy();
  const other = new LineMergePolicy();
  let merged = 0;
  let conflicts = 0;
  for (let round = 0; round < 300; round++) {
    const base = Array.from({ length: stream.nextBelow(8) }, () => stream.pick(words));
    const item = input("r.md", base, edit(base), edit(base));
    const result = policy.merge(item);
    assert.deepEqual(other.merge(item), result, `round ${round} is deterministic`);
    if (result.kind === "conflict") {
      conflicts++;
      continue;
    }
    merged++;
    assert.deepEqual(policy.validate({ path: item.path, content: result.content }), {
      kind: "accepted",
    });
    // A side that kept the base gets the other side's text back exactly.
    const sameSide = policy.merge({ ...item, device: item.base });
    assert.deepEqual(sameSide, { kind: "merged", content: item.server });
  }
  assert.ok(merged > 50, `merged ${merged}`);
  assert.ok(conflicts > 0, `conflicts ${conflicts}`);
});

test("mergeLines keeps every line both sides kept", () => {
  const base = splitLines("a\nb\nc\nd\n");
  const outcome = mergeLines(base, splitLines("a\nB\nc\nd\n"), splitLines("a\nb\nc\nD\nE\n"));
  assert.deepEqual(outcome, { kind: "merged", lines: splitLines("a\nB\nc\nD\nE\n") });
});

// DeleteGuardPort: the threshold guard.

interface GuardSubject extends DeleteGuardSubject {
  readonly model: ThresholdDeleteGuard;
}

function guardSubject(model: ThresholdDeleteGuard): GuardSubject {
  return {
    model,
    guard: model,
    scriptOperation: (operationId, answer) => model.scriptOperation(operationId, answer),
    scriptBatch: (batchId, answer) => model.scriptBatch(batchId, answer),
    ownerDecides: (operationId) => model.ownerDecides(operationId),
    devicePairsAgain: (vault, device) => model.devicePairsAgain(vault, device),
    counted: (vault) => model.counted(vault),
  };
}

function runGuardKit(limits: Partial<ThresholdGuardLimits> = {}) {
  return runDeleteGuardConformance(
    createHarness<DeleteGuardSubject>({
      make: () => guardSubject(new ThresholdDeleteGuard(limits)),
      reopen: (subject) => guardSubject((subject as GuardSubject).model.crash()),
    }),
  );
}

test("ThresholdDeleteGuard passes the DeleteGuardPort kit", async () => {
  const report = await runGuardKit();
  assert.equal(report.cases.length, 8);
});

test("ThresholdDeleteGuard passes the kit at the tightest limits its cases allow", async () => {
  // The kit makes two unscripted-or-scripted deletes and batches of at most 3 changes.
  const report = await runGuardKit({ deletesPerDevice: 2, deletesPerVault: 2, changesPerBatch: 3 });
  assert.equal(report.cases.length, 8);
});

let nextOperation = 0;
function deleteBy(device: DeviceId | "server", vault = "vault-one"): DeleteRequest {
  nextOperation++;
  const bytes = new Uint8Array(16);
  bytes[0] = nextOperation & 0xff;
  bytes[1] = nextOperation >> 8;
  return {
    vault,
    device,
    file: fileIdFromBytes(new Uint8Array(16).fill(1)),
    base: revisionIdFromBytes(new Uint8Array(16).fill(2)),
    operationId: operationIdFromBytes(bytes),
    movedOutOfSyncedSet: false,
  };
}

test("a device's deletes past its own threshold are held", () => {
  const guard = new ThresholdDeleteGuard({ deletesPerDevice: 2, deletesPerVault: 10 });
  const answers = [1, 2, 3, 4].map(() => guard.consult(deleteBy("A")).kind);
  assert.deepEqual(answers, ["apply", "apply", "hold", "hold"]);
  assert.equal(guard.consult(deleteBy("B")).kind, "apply", "another device has its own count");
});

test("deletes across devices past the vault threshold are held, in that vault only", () => {
  const guard = new ThresholdDeleteGuard({ deletesPerDevice: 10, deletesPerVault: 3 });
  const answers = ["A", "B", "server", "A"].map((device) => guard.consult(deleteBy(device)).kind);
  assert.deepEqual(answers, ["apply", "apply", "apply", "hold"]);
  assert.equal(guard.consult(deleteBy("A", "vault-two")).kind, "apply");
});

test("a held delete names a hold drawn from its operation ID, and a repeat counts once", () => {
  const guard = new ThresholdDeleteGuard({ deletesPerDevice: 0 });
  const request = deleteBy("A");
  const expected = { kind: "hold", holdId: thresholdHoldId(request.operationId) };
  assert.deepEqual(guard.consult(request), expected);
  assert.deepEqual(guard.consult(request), expected);
  assert.equal(guard.counted("vault-one").operations, 1);
  assert.equal(guard.unreviewed("vault-one", "A"), 1);
  assert.notEqual(thresholdHoldId(deleteBy("A").operationId), expected.holdId);
});

test("the owner's decision ends the hold and resets the unreviewed counts, never the totals", () => {
  const guard = new ThresholdDeleteGuard({ deletesPerDevice: 1, deletesPerVault: 10 });
  guard.consult(deleteBy("A"));
  const held = deleteBy("A");
  assert.equal(guard.consult(held).kind, "hold");
  guard.ownerDecides(held.operationId);
  assert.deepEqual(guard.consult(held), { kind: "apply" }, "the decided operation applies");
  assert.equal(guard.unreviewed("vault-one", "A"), 0);
  assert.equal(guard.consult(deleteBy("A")).kind, "apply", "the device starts again");
  assert.equal(guard.counted("vault-one").operations, 3);
  guard.ownerDecides("never-asked" as OperationId);
  assert.equal(guard.counted("vault-one").operations, 3);
});

test("thresholds survive a crash, and re-pairing resets nothing", () => {
  const guard = new ThresholdDeleteGuard({ deletesPerDevice: 2, deletesPerVault: 10 });
  guard.consult(deleteBy("A"));
  guard.consult(deleteBy("A"));
  guard.devicePairsAgain("vault-one", "A");
  const reopened = guard.crash();
  assert.equal(reopened.unreviewed("vault-one", "A"), 2);
  assert.equal(reopened.consult(deleteBy("A")).kind, "hold");
});

test("a batch of disk changes over the batch threshold is held", () => {
  const guard = new ThresholdDeleteGuard({ changesPerBatch: 4 });
  const batch = (batchId: string, edited: number, created: number) => ({
    vault: "vault-one",
    batchId,
    edited,
    created,
  });
  assert.deepEqual(guard.consultDiskChanges(batch("at", 2, 2)), { kind: "apply" });
  assert.deepEqual(guard.consultDiskChanges(batch("over", 3, 2)), { kind: "hold" });
  assert.deepEqual(guard.crash().consultDiskChanges(batch("over", 3, 2)), { kind: "hold" });
  assert.deepEqual(guard.counted("vault-one"), { operations: 0, edited: 5, created: 4 });
});

test("the guard refuses a limit that is not a count, and has sane defaults", () => {
  assert.throws(() => new ThresholdDeleteGuard({ deletesPerVault: -1 }), RangeError);
  assert.throws(() => new ThresholdDeleteGuard({ changesPerBatch: 1.5 }), RangeError);
  const { deletesPerDevice, deletesPerVault } = DEFAULT_THRESHOLD_GUARD_LIMITS;
  assert.ok(deletesPerDevice >= 1 && deletesPerDevice <= deletesPerVault);
});

// RetentionPort: the retention model.

interface RetentionModelSubject extends RetentionSubject {
  readonly model: RetentionModel;
}

function retentionSubject(model: RetentionModel): RetentionModelSubject {
  return {
    model,
    retention: model,
    addContent: (vault, content) => model.addContent(vault, content),
    proposeFloor: (vault, floor) => model.proposeFloor(vault, toSeq(floor)),
    deleteUndoPoint: (vault, id) => model.deleteUndoPoint(vault, id),
    setQuotaReached: (vault, reached) => model.setQuotaReached(vault, reached),
  };
}

function protect(subject: RetentionSubject, protection: Protection): void {
  const { model } = subject as RetentionModelSubject;
  if (protection.kind === "retention-pin") model.pin(protection.vault, protection.hash);
  else model.addUndoPoint(protection.vault, protection.undoPointId, protection.revisions);
}

function runRetentionKit(options: RetentionModelOptions = {}) {
  return runRetentionConformance(
    createHarness<RetentionSubject>({
      make: () => retentionSubject(new RetentionModel(options)),
      reopen: (subject) => retentionSubject((subject as RetentionModelSubject).model.crash()),
      protect,
    }),
  );
}

test("RetentionModel passes the RetentionPort kit", async () => {
  const report = await runRetentionKit();
  assert.equal(report.cases.length, 10);
});

const hashOf = (value: string): ContentHash => sha256ContentHash(utf8Encode(value));

test("expendable history outlives its grace windows unless the quota is reached", () => {
  const model = new RetentionModel({ historyWindows: 2 });
  model.addContent("v", { hash: hashOf("old"), role: "expendable" });
  model.runMaintenance("v");
  model.runMaintenance("v");
  assert.equal(model.contentHeld("v", hashOf("old")), true, "two windows of grace");
  model.runMaintenance("v");
  assert.equal(model.contentHeld("v", hashOf("old")), false, "then it goes");

  model.addContent("v", { hash: hashOf("recent"), role: "expendable" });
  model.setQuotaReached("v", true);
  model.runMaintenance("v");
  assert.equal(model.contentHeld("v", hashOf("recent")), false, "the quota ends the grace");
  assert.throws(() => new RetentionModel({ historyWindows: -1 }), RangeError);
});

test("the floor never passes the lowest reported device position", () => {
  const floors: bigint[] = [];
  const model = new RetentionModel({ onFloor: (_vault, floor) => floors.push(floor) });
  model.reportDevicePosition("v", "A", toSeq(30n));
  model.reportDevicePosition("v", "B", toSeq(20n));
  model.proposeFloor("v", toSeq(50n));
  model.runMaintenance("v");
  assert.equal(model.floor("v"), toSeq(20n), "held back by B");
  model.reportDevicePosition("v", "B", toSeq(40n));
  model.runMaintenance("v");
  assert.equal(model.floor("v"), toSeq(30n), "with no proposal, the floor follows the devices");
  model.forgetDevice("v", "A");
  model.reportDevicePosition("v", "B", toSeq(10n));
  model.runMaintenance("v");
  assert.equal(model.floor("v"), toSeq(30n), "and never falls");
  model.startEpoch("v", toSeq(5n));
  assert.deepEqual(floors, [20n, 30n, 5n]);
});

test("the model reports removals in hash order, defers to its store, and compacts each run", () => {
  const events: string[] = [];
  const kept = hashOf("kept by the store");
  const model = new RetentionModel({
    onRemove: (_vault, hash) => {
      events.push(`remove ${hash}`);
      return hash !== kept;
    },
    compact: (vault) => events.push(`compact ${vault}`),
  });
  const hashes = [hashOf("z"), kept, hashOf("a")];
  for (const hash of hashes) model.addContent("v", { hash, role: "expendable" });
  model.runMaintenance("v");
  const sorted = [...hashes].sort();
  assert.deepEqual(events, [...sorted.map((hash) => `remove ${hash}`), "compact v"]);
  assert.equal(model.contentHeld("v", kept), true);
  assert.equal(model.contentHeld("v", hashOf("z")), false);
});

test("an undo point protects its revisions across a crash and the quota", () => {
  const model = new RetentionModel();
  const revision = revisionIdFromBytes(new Uint8Array(16).fill(9));
  model.addContent("v", { hash: hashOf("undo"), role: "expendable", revision });
  model.addUndoPoint("v", "u", [revision]);
  model.setQuotaReached("v", true);
  const reopened = model.crash();
  for (let run = 0; run < 5; run++) reopened.runMaintenance("v");
  assert.equal(reopened.contentHeld("v", hashOf("undo")), true);
});
