import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fileIdFromBytes,
  holdIdFromBytes,
  sha256ContentHash,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { InMemoryServerStore } from "@obsidockd/server-core/testing";
import { runScripted, SERVER_NODE } from "@obsidockd/sim-kernel";
import { BASELINE_CONTENT, BASELINE_FILE, BASELINE_REVISION } from "#src/baseline.js";
import {
  contentHash,
  crashPointReached,
  deviceCrashed,
  requestSent,
  responseArrived,
  serverCrashed,
  World,
} from "#src/world.js";
import { LIE_CONTENT, LIE_PATH, lyingServer, pushingDevice } from "./lying-machines.js";

const PATH = "notes/a.md";
const C2 = "content two";

function assertFails(run: () => void, pattern: RegExp): void {
  assert.throws(run, pattern);
}

test("a device handle changes the vault double, and expect reads the vault double", () => {
  const world = new World();
  world.deviceA.create(PATH, C2);
  world.expect.deviceFile("A", PATH).toHold(C2);
  world.expect.deviceFile("B", PATH).toBeAbsent();
  world.deviceA.evict(PATH);
  world.expect.deviceFile("A", PATH).toBeAbsent();
  assertFails(() => world.expect.deviceFile("A", PATH).toHold(C2), /to hold/);
});

test("expect reads the server's durable layers, and they start empty", () => {
  const world = new World();
  world.settle();
  world.expect.head().toBe(0n);
  world.expect.journal().toHaveLength(0);
  world.expect.revisionsHolding(C2).toHaveLength(0);
  world.expect.serverFile(PATH).toBeAbsent();
  world.expect.plainFile(PATH).toBeAbsent();
  assertFails(() => world.expect.head().toBe(5n), /journal head to be 5/);
  assertFails(() => world.expect.journal().toHaveLength(1), /expected 1 journal entries/);
});

test("expect reads a device's queue and cursor from its store", () => {
  const world = new World();
  // Before A has run, its store holds no cursor.
  world.expect.cursor("A").toBe(null);
  world.settle();
  world.expect.queue("A").toHaveLength(0);
  // A reconciled with an empty server, so its cursor is that snapshot, at head 0 (FR-072).
  world.expect.cursor("A").toBe(0n);
  assertFails(() => world.expect.cursor("A").toBe(100n), /cursor to be 100/);
});

test("a machine's word is never taken for true state", () => {
  const world = new World({
    devices: ["A"],
    deviceMachine: pushingDevice,
    serverMachine: lyingServer,
  });
  world.settle();

  // The wire and the ledger saw the claim.
  world.expect.acknowledged("O1");

  // The durable record and the journal show that nothing happened.
  assertFails(() => world.expect.outcome("O1", "committed"), /recorded as committed, found null/);
  world.expect.noOutcome("O1");
  world.expect.journal().toHaveLength(0);
  world.expect.head().toBe(0n);
  world.expect.revisionsHolding(LIE_CONTENT).toHaveLength(0);
  world.expect.serverFile(LIE_PATH).toBeAbsent();

  // And the kernel reports the lie on its own: the acknowledged content is nowhere on the server.
  const lost = world.run.violations.find((violation) => violation.invariant === "INV-2");
  assert.match(lost?.message ?? "", /acknowledged-hash/);
  // The device lied too: it pushed bytes no read returned, for a file nothing created.
  const invented = world.run.violations.find((violation) => violation.invariant === "INV-7");
  assert.match(invented?.message ?? "", /G3:unknown-target/);
});

test("an operation that was never sent is an assertion failure, not a pass", () => {
  const world = new World();
  world.settle();
  assertFails(() => world.expect.outcome("O1", "committed"), /no operation O1 has been sent/);
  assertFails(() => world.expect.acknowledged("O1"), /no operation O1 has been sent/);
});

test("crashAt, settleUntil and restart act on the real run", () => {
  const world = new World();
  world.server.crashAt("B1-start-epoch", {
    at: { phase: "effect-performed", kind: "load-boot" },
  });
  world.settleUntil(serverCrashed());
  world.expect.nodeDown(SERVER_NODE);
  world.expect.crashReached("B1-start-epoch");
  world.server.restart();
  world.settle();
  world.expect.nodeUp(SERVER_NODE);
  assert.deepEqual(world.finish().violations, []);
});

test("a device crash and restart go through the kernel", () => {
  const world = new World();
  world.deviceB.crashAt("D1-staged", {
    at: { phase: "effect-performed", kind: "load-durable" },
  });
  world.settleUntil(deviceCrashed("B"));
  world.expect.nodeDown("B");
  world.settleUntil(crashPointReached("D1-staged"));
  world.deviceB.restart();
  world.settle();
  world.expect.nodeUp("B");
  assert.deepEqual(world.finish().violations, []);
});

test("restarting a node that is running is refused", () => {
  const world = new World();
  assertFails(() => world.server.restart(), /already running/);
});

test("expect.that states anything else about true state", () => {
  const world = new World();
  world.deviceA.create(PATH, C2);
  world.expect.that("device A holds C2", (truth) =>
    truth.devices.some(
      (device) =>
        device.device === "A" && device.files.some((file) => file.contentHash === contentHash(C2)),
    ),
  );
  world.expect.that("the ledger saw the save", (_truth, ledger) => ledger.log.saves.length === 1);
  assertFails(() => world.expect.that("something false", () => false), /expected something false/);
});

test("a world replays exactly from its own schedule", () => {
  const world = new World({ seed: 11 });
  world.deviceA.create(PATH, C2);
  world.deviceB.create("notes/b.md", "content of b");
  world.advance(250);
  world.server.crashAt("B3-start-gap", {
    at: { phase: "effect-performed", kind: "startup-check" },
  });
  world.server.crash();
  world.server.restart();
  world.settleUntil(serverCrashed());
  world.server.restart();
  const replay = runScripted(world.run.schedule());
  const original = world.finish();
  assert.equal(replay.traceDigest, original.traceDigest);
  assert.equal(replay.finalStateDigest, original.finalStateDigest);
  assert.deepEqual(replay.violations, original.violations);
});

test("content is compared by its bytes, in either form", () => {
  const world = new World();
  world.deviceA.create(PATH, utf8Encode(C2));
  world.expect.deviceFile("A", PATH).toHold(C2);
  world.expect.deviceFile("A", PATH).toHold(utf8Encode(C2));
  assert.equal(contentHash(C2), sha256ContentHash(utf8Encode(C2)));
});

test("a world can destroy a device's store and roll the server back", () => {
  const world = new World({ devices: ["A"] });
  world.settle();
  world.wipeDevice("A");
  assert.equal(world.run.ledger.log.storesDestroyed.length, 1);
  world.rollbackServer(toSeq(0n));
  assert.equal(world.run.ledger.log.rollbacks.length, 1);
});

test("a world states what a server-origin change carries", () => {
  const world = new World({ devices: ["A"] });
  world.serverOriginChange(
    { origin: "web", action: "edit", vault: "vault-1", path: PATH as never, base: null },
    { content: utf8Encode(C2) },
  );
  world.serverOriginChange(
    { origin: "web", action: "move", vault: "vault-1", path: PATH as never, base: null },
    { toPath: "notes/b.md" as never },
  );
  const [edit, move] = world.run.ledger.log.serverOriginChanges;
  assert.equal(edit?.contentHash, sha256ContentHash(utf8Encode(C2)));
  assert.equal(move?.toPath, "notes/b.md");
});

// Handles added for T112 and T113.

test("a wire condition stops a settle at the message it names, counted from that settle", () => {
  const world = new World({ baseline: true });
  world.settle();
  world.deviceA.edit(PATH, C2);
  const pushes = () =>
    world.run.wire.filter(
      (record) => record.event === "request-sent" && record.request.kind === "push",
    ).length;
  world.settleUntil(requestSent("A", "push"));
  assert.equal(pushes(), 1);
  world.settleUntil(responseArrived("A", "push-result"));
  world.expect.wire("a push result reached A", (wire) =>
    wire.some((record) => record.event === "response-arrived" && record.device === "A"),
  );
  world.settle();
  assert.equal(pushes(), 2, "the first push asked for the upload, the second committed");
});

test("a server handle sets the vault's quota, and the owner and the user are told", () => {
  const world = new World({ baseline: true });
  world.server.setQuota(1);
  world.deviceA.edit(PATH, C2);
  world.settleUntil(responseArrived("A", "push-result", 2));
  world.advance(1_000);
  world.expect.ownerAlerted("quota");
  world.expect.userNotified("A", "retry-later", "quota");
  assertFails(() => world.expect.ownerAlerted("plain-file-failure"), /owner alert/);
  assertFails(() => world.expect.userNotified("B", "retry-later"), /device B to show/);
  world.server.setQuota(null);
  world.settle();
  world.expect.serverFile(PATH).toHold(C2);
});

/** Edits then deletes the baseline file, so entry 101 is an edit that the delete at 102 supersedes. */
function editThenDelete(world: World): void {
  world.deviceA.edit(PATH, C2);
  world.settle();
  world.deviceA.remove(PATH);
  world.settle();
}

test("FR-012: a retention run moves the floor and compacts the journal, judged by the ledger", () => {
  const world = new World({ baseline: true });
  editThenDelete(world);
  world.server.runRetention(100n);
  const seqs = world.truth().server.journal.map((entry): bigint => entry.seq);
  assert.equal(seqs.includes(101n), false, "the superseded edit went");
  assert.equal(seqs.includes(102n), true, "the delete stayed");
  assert.deepEqual(
    world.run.ledger.log.compactions.map((c) => [c.seq, c.lawful]),
    [[101n, true]],
  );
  assert.equal(world.run.ledger.log.retentionFloors.at(-1)?.floor, 100n);
  world.server.runRetention();
  assert.equal(world.run.ledger.log.compactions.length, 1, "nothing more was removed");
  const result = world.finish();
  assert.equal(result.status, "passed");
  assert.deepEqual(result.violations, []);
});

test("FR-012: a store that compacts an entry FR-012 protects is caught", () => {
  const prototype = InMemoryServerStore.prototype as unknown as { compactable: unknown };
  const lawful = prototype.compactable;
  // A faulty store: any entry with a later entry goes, the create and the delete included.
  prototype.compactable = (_entry: unknown, later: readonly unknown[]) => later.length > 0;
  try {
    const world = new World({ baseline: true });
    editThenDelete(world);
    world.server.runRetention();
    assert.ok(
      world.run.ledger.log.compactions.some((c) => !c.lawful),
      "the ledger judged a removal unlawful",
    );
    const result = world.finish();
    assert.ok(
      result.violations.some(
        (violation) =>
          violation.invariant === "INV-6" && /unlawful-compaction/.test(violation.message),
      ),
      JSON.stringify(result.violations),
    );
  } finally {
    prototype.compactable = lawful;
  }
});

test("selective-sync rules and a file limit are scripted capabilities the ledger records", () => {
  const world = new World({ baseline: true });
  world.settle();
  world.deviceA.selectiveSync(["notes"]);
  world.deviceA.selectiveSync([]);
  const rules = world.run.ledger.log.causes.filter((cause) => cause.kind === "selective-sync");
  assert.equal(rules.length, 1);
  const [rule] = rules;
  assert.ok(rule !== undefined);
  assert.equal(world.run.ledger.causeInForce(rule), false, "a removed rule has ended");
  assert.throws(() => world.deviceA.fileLimit(10), /must be down/);
  world.deviceA.crash();
  world.deviceA.fileLimit(10);
  const limits = world.run.ledger.log.causes.flatMap((cause) =>
    cause.kind === "file-limit"
      ? [[cause.device, cause.path, cause.revisionId, cause.contentHash, cause.limit]]
      : [],
  );
  const { baseline } = world;
  assert.ok(baseline !== null);
  assert.deepEqual(limits, [["A", PATH, baseline.revision, baseline.contentHash, 10]]);
});

test("paths a device cannot represent are a scripted capability the ledger records", () => {
  const ODD = "odd/x.md";
  const world = new World({ baseline: true });
  world.settle();
  assert.throws(() => world.deviceA.unrepresentable([ODD]), /must be down/);
  world.deviceA.crash();
  world.deviceA.unrepresentable([ODD]);
  world.deviceA.unrepresentable([]);
  const causes = world.run.ledger.log.causes.filter((cause) => cause.kind === "device-capability");
  assert.deepEqual(
    causes.map((cause) => [cause.device, cause.path]),
    [["A", ODD]],
  );
  const [cause] = causes;
  assert.ok(cause !== undefined);
  assert.equal(world.run.ledger.causeInForce(cause), false, "a replaced set has ended");

  world.deviceA.unrepresentable([ODD]);
  world.deviceA.restart();
  world.deviceB.create(ODD, "a note A cannot hold");
  world.settle();
  world.expect.deviceFile("A", ODD).toBeAbsent();
  world.expect.deviceFile("B", ODD).toHold("a note A cannot hold");
  assert.equal(world.finish().violations.length, 0);
});

test("R4-M1: a placeholder ends when a fitting revision lands, so the user's next edit syncs", () => {
  const world = new World({ baseline: true });
  world.deviceA.crash();
  world.deviceA.fileLimit(100);
  world.deviceA.restart();
  world.deviceB.edit(PATH, "x".repeat(300));
  world.settle();
  world.deviceB.edit(PATH, "small again");
  world.settle();
  world.expect.deviceFile("A", PATH).toHold("small again");
  world.expect.that("A no longer reports a placeholder for the file", (truth) =>
    truth.devices.every(
      (device) => device.device !== "A" || !device.items.some((item) => item.path === PATH),
    ),
  );
  world.deviceA.edit(PATH, "A's edit");
  world.settle();
  world.expect.serverFile(PATH).toHold("A's edit");
  world.expect.deviceFile("B", PATH).toHold("A's edit");
  assert.deepEqual(world.finish().violations, []);
});

// Handles added for the User Story 1 part A scenarios (T110, T111).

test("operation labels name what the ledger saw sent, and other labels pass through", () => {
  const world = new World({ baseline: true });
  world.deviceA.edit(PATH, C2);
  world.settle();
  assert.equal(world.operation("O1"), world.run.ledger.log.sent[0]?.operationId);
  assert.equal(world.operation("not-a-label"), "not-a-label");
});

test("each response on the wire states the server's start and its pending plain-file changes", () => {
  const world = new World({ baseline: true });
  world.server.failPlainFile();
  world.deviceA.edit(PATH, C2);
  world.settle();
  const sent = world.run.wire.filter((record) => record.event === "response-sent");
  assert.ok(sent.length > 0);
  assert.ok(sent.every((record) => record.serverIncarnation === 1));
  assert.ok(sent.some((record) => record.pendingPlainChanges === 1));
  world.server.crash();
  world.server.restart();
  world.deviceA.resumeSync();
  world.settle();
  assert.ok(
    world.run.wire.some(
      (record) => record.event === "response-sent" && record.serverIncarnation === 2,
    ),
  );
});

test("a scripted plain-file failure is on the ledger's own record", () => {
  const world = new World({ baseline: true });
  world.server.failPlainFile();
  world.deviceA.edit(PATH, C2);
  world.settle();
  assert.deepEqual(
    world.run.ledger.log.plainFailures.map((failure) => [failure.path, failure.seq]),
    [[PATH, 101n]],
  );
});

test("moving a folder moves every file under it and sends one folder move", () => {
  const world = new World({ baseline: true });
  world.deviceA.create("projects/one.md", "one");
  world.deviceA.create("projects/two.md", "two");
  world.settle();
  world.deviceA.moveFolder("projects", "archive");
  world.expect.deviceFile("A", "archive/one.md").toHold("one");
  world.expect.deviceFile("A", "projects/one.md").toBeAbsent();
  world.settle();
  assert.ok(world.run.ledger.log.sent.some((sent) => sent.kind === "folder-move"));
  world.expect.serverFile("archive/two.md").toHold("two");
  world.expect.deviceFile("B", "archive/one.md").toHold("one");
  assert.throws(() => world.deviceA.moveFolder("nowhere", "elsewhere"), /is not a folder/);
  assert.deepEqual(world.finish().violations, []);
});

// The delete guard's script by file, the shared path policy and the server's plain files (T135).

const GUARD_HOLD = holdIdFromBytes(new Uint8Array(16).fill(0x4d));

test("a hold scripted by file holds a device's delete, and the guard's requests are recorded", () => {
  const world = new World({ baseline: true });
  world.server.holdDeletesOf(BASELINE_FILE, GUARD_HOLD);
  world.deviceA.remove(PATH);
  world.settle();
  const asked = world.run.guardRequests();
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.file, BASELINE_FILE);
  assert.equal(asked[0]?.device, "A");
  assert.equal(asked[0]?.base, BASELINE_REVISION);
  world.expect.outcome(asked[0]?.operationId ?? "O1", "delete-held");
  world.expect.serverFile(PATH).toHold(BASELINE_CONTENT);
  assert.ok(
    world.run
      .schedule()
      .steps.some((step) => step.kind === "seed" && step.target.double === "guard"),
    "the script is a step of the schedule",
  );
  assert.deepEqual(world.finish().violations, []);
});

test("a hold scripted for another file leaves the guard's answer apply", () => {
  const world = new World({ baseline: true });
  world.server.holdDeletesOf(fileIdFromBytes(new Uint8Array(16).fill(0x77)), GUARD_HOLD);
  world.deviceA.remove(PATH);
  world.settle();
  const asked = world.run.guardRequests();
  assert.equal(asked.length, 1);
  world.expect.outcome(asked[0]?.operationId ?? "O1", "committed");
  world.expect.serverFile(PATH).toBeAbsent();
  assert.deepEqual(world.finish().violations, []);
});

test("the world's path policy can reject a path, for the server and every device", () => {
  const rejecting = new World({ paths: { rejected: ["bad:name.md"] } });
  assert.equal(rejecting.run.paths.check("bad:name.md" as VaultPath).ok, false);
  assert.equal(rejecting.run.paths.check(PATH as VaultPath).ok, true);
  assert.equal(new World().run.paths.check("bad:name.md" as VaultPath).ok, true);
});

test("a write or removal of the server's plain file reaches the disk and the ledger's record", () => {
  const world = new World({ baseline: true });
  world.server.writePlainFile(PATH, C2);
  world.expect.plainFile(PATH).toHold(C2);
  world.server.removePlainFile(PATH);
  world.expect.plainFile(PATH).toBeAbsent();
  assert.deepEqual(
    world.run.ledger.log.diskMutations.map((mutation) => mutation.disk.kind),
    ["file", "absent"],
  );
});

test("a create the server refused stays queued as blocked, which is nothing pending at quiescence", () => {
  const world = new World({ baseline: true, paths: { rejected: ["bad:name.md"] } });
  world.deviceA.create("bad:name.md", C2);
  world.settle();
  world.expect.outcome("O1", "path-rejected");
  world.expect.queue("A").toHaveLength(1);
  // The kernel once counted the blocked item as pending, so the run never reached quiescence.
  assert.deepEqual(world.finish().violations, []);
  world.expect.queue("A").toHaveLength(1);
});
