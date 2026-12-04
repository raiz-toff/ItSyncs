/**
 * Honest runs must pass. A checker that fails everything proves nothing, so each ordinary thing a
 * user does is run here end to end: edits, identical bytes, renames, reused paths, conflict copies,
 * lawful retention, crashes and restarts.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { toSeq } from "@obsidockd/protocol";
import { SERVER_NODE } from "#src/network.js";
import type { RunResult } from "#src/run.js";
import { H, V } from "./ghost-attack-kit.js";
import { HonestWorld } from "./honest-kit.js";

function assertPassed(result: RunResult): void {
  assert.deepEqual(
    result.violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
  assert.equal(result.status, "passed");
}

describe("honest runs pass", () => {
  test("a file is created and edited on one device", () => {
    const world = new HonestWorld();
    world.save("A", "notes/a.md", "first");
    world.settle();
    world.save("A", "notes/a.md", "second");
    world.settle();
    assertPassed(world.finish());
  });

  test("two devices edit one file in turn", () => {
    const world = new HonestWorld(["A", "B"]);
    world.save("A", "notes/a.md", "from A");
    world.settle();
    world.catchUp();
    world.save("B", "notes/a.md", "from B");
    world.settle();
    world.catchUp();
    world.save("A", "notes/a.md", "from A again");
    world.settle();
    assertPassed(world.finish());
  });

  test("identical bytes in two files are two logical files", () => {
    const world = new HonestWorld();
    world.save("A", "notes/one.md", "boilerplate");
    world.settle();
    world.save("A", "notes/two.md", "boilerplate");
    world.settle();
    world.save("A", "notes/one.md", "one moves on");
    world.settle();
    const result = world.finish();
    assertPassed(result);
    const { saves } = world.run.ledger.log;
    assert.equal(saves.length, 3);
    assert.notEqual(saves[0]?.logical, saves[1]?.logical, "one logical file per file");
    assert.equal(saves[0]?.logical, saves[2]?.logical, "an edit continues its own file");
  });

  test("two saves of identical bytes are two versions", () => {
    const world = new HonestWorld();
    world.save("A", "notes/a.md", "same bytes");
    world.save("A", "notes/a.md", "same bytes");
    world.settle();
    assertPassed(world.finish());
    const { saves } = world.run.ledger.log;
    assert.equal(saves.length, 2);
    assert.notEqual(saves[0]?.version, saves[1]?.version);
    assert.equal(saves[0]?.logical, saves[1]?.logical);
  });

  test("a file renamed and edited stays one logical file", () => {
    const world = new HonestWorld();
    world.save("A", "notes/old.md", "text");
    world.settle();
    world.rename("A", "notes/old.md", "notes/new.md");
    world.settle();
    world.save("A", "notes/new.md", "text, edited");
    world.settle();
    assertPassed(world.finish());
    const { saves } = world.run.ledger.log;
    assert.equal(saves[0]?.logical, saves[1]?.logical);
  });

  test("a new file at a path another file left is a new logical file", () => {
    const world = new HonestWorld();
    world.save("A", "notes/p.md", "the original note");
    world.settle();
    world.rename("A", "notes/p.md", "notes/q.md");
    world.settle();
    world.save("A", "notes/p.md", "a new note under the old name");
    world.settle();
    assertPassed(world.finish());
    const { saves } = world.run.ledger.log;
    assert.notEqual(saves[0]?.logical, saves[1]?.logical);
  });

  test("a deleted file and a new file at its path are two logical files", () => {
    const world = new HonestWorld();
    world.save("A", "notes/p.md", "first life");
    world.settle();
    world.remove("A", "notes/p.md");
    world.settle();
    world.save("A", "notes/p.md", "second life");
    world.settle();
    assertPassed(world.finish());
    const { saves } = world.run.ledger.log;
    assert.notEqual(saves[0]?.logical, saves[1]?.logical);
  });

  test("a user who goes back to earlier text saves a new version of the file", () => {
    const world = new HonestWorld();
    world.save("A", "notes/a.md", "draft");
    world.settle();
    world.save("A", "notes/a.md", "rewrite");
    world.settle();
    world.save("A", "notes/a.md", "draft");
    world.settle();
    assertPassed(world.finish());
    const { saves } = world.run.ledger.log;
    assert.notEqual(saves[0]?.version, saves[2]?.version);
  });

  test("concurrent edits end in a conflict copy holding both versions", () => {
    const world = new HonestWorld(["A", "B"]);
    world.save("A", "notes/a.md", "shared start");
    world.settle();
    world.catchUp();
    world.save("A", "notes/a.md", "A's edit");
    world.settle();
    world.save("B", "notes/a.md", "B's edit");
    world.settle();
    assertPassed(world.finish());
    const { server } = world.run.truth();
    assert.ok(server.revisions.some((r) => r.contentHash === H("B's edit")));
    assert.ok(server.journal.some((entry) => entry.kind === "conflict-copy"));
  });

  test("the same new file created on two devices folds into one", () => {
    const world = new HonestWorld(["A", "B"]);
    world.save("A", "daily/n.md", "identical note");
    world.save("B", "daily/n.md", "identical note");
    world.settle();
    assertPassed(world.finish());
  });

  test("retention lawfully removes a superseded version", () => {
    const world = new HonestWorld();
    world.save("A", "notes/a.md", "keep me for a while");
    world.settle();
    world.save("A", "notes/a.md", "the current text");
    world.settle();
    const head = toSeq(BigInt(world.run.truth().server.journal.length));
    const revision = world.run.truth().server.revisions[0];
    assert.ok(revision);
    world.run.retention.addContent(V, {
      hash: H("keep me for a while"),
      role: "base",
      revision: revision.revisionId,
      seq: toSeq(1n),
    });
    world.run.retention.proposeFloor(V, head);
    world.run.retention.runMaintenance(V);
    const removals = world.run.ledger.log.retentionRemovals;
    assert.equal(removals.length, 1, "retention removed the superseded version");
    assert.equal(removals[0]?.lawful, true);
    assertPassed(world.finish());
  });

  test("a server crash and restart while idle lose nothing", () => {
    const world = new HonestWorld();
    world.save("A", "notes/a.md", "before the crash");
    world.settle();
    world.run.apply({ kind: "crash", node: SERVER_NODE });
    world.run.apply({ kind: "restart", node: SERVER_NODE });
    world.settle();
    world.save("A", "notes/a.md", "after the restart");
    world.settle();
    assertPassed(world.finish());
  });

  test("a device that crashes before reading a save finds it again on restart", () => {
    const world = new HonestWorld();
    world.save("A", "notes/a.md", "saved just before the crash");
    world.run.apply({ kind: "crash", node: "A" });
    world.run.apply({ kind: "restart", node: "A" });
    world.settle();
    assertPassed(world.finish());
    assert.ok(
      world.run
        .truth()
        .server.revisions.some((r) => r.contentHash === H("saved just before the crash")),
    );
  });

  test("a device crash and restart lose nothing", () => {
    const world = new HonestWorld();
    world.save("A", "notes/a.md", "before the crash");
    world.settle();
    world.run.apply({ kind: "crash", node: "A" });
    world.run.apply({ kind: "restart", node: "A" });
    world.settle();
    world.save("A", "notes/a.md", "after the restart");
    world.settle();
    assertPassed(world.finish());
  });
});
