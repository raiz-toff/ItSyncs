/**
 * A delete queued behind an edit that ends as a conflict copy (Table O, FR-030, FR-052, FR-143; the
 * seed 18 sequence). A edits F to C2, saves C5 and then deletes F before the first edit is decided.
 * B's edit of F to C3 commits first, so A's edit is stale and ends as a conflict copy G. The save
 * and the delete follow the copy: A's edit of G to C5 commits, then A's delete of G. A binds G at
 * its own path with no local file, so G's pulled entries never write it, and no device keeps a
 * file of G. B's version stays at F's path everywhere.
 *
 * The ledger traces the delete of G to the user's delete queued behind the copied operation (owner
 * decision G, 2026-11-22: the delete follows the copy), so the run ends with no finding. No SP ID
 * covers this case, so it lives here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { contentHash, requestSent, World } from "#src/world.js";

const C2 = "content two";
const C3 = "content three";
const C5 = "content five, saved after";
const F: string = BASELINE_PATH;

test("FR-030, FR-143: a delete queued behind an edit that ends as a conflict copy deletes the copy, and no device keeps a file of it", () => {
  const world = new World({ baseline: true });
  // A's push is held, so B's edit commits first and A's edit, based on R1, comes back stale.
  world.network.fault(
    { channel: "request", from: "A", to: "server", kind: "push" },
    { kind: "delay", byMs: 3_000 },
  );
  world.deviceA.edit(F, C2);
  world.settleUntil(requestSent("A", "push"));
  // The edit is in flight, so the user's save and delete are queued behind it.
  world.deviceA.edit(F, C5);
  world.deviceA.remove(F);
  world.deviceB.edit(F, C3);
  world.settle();

  const sentByA = world.run.ledger.log.sent.filter((sent) => sent.device === "A");
  const copy = sentByA.find((sent) => sent.kind === "conflict-copy");
  assert.ok(copy !== undefined, "A pushed a conflict copy holding C2");
  world.expect.outcome(copy.operationId, "conflict-copy");

  const truth = world.truth();
  const g = truth.server.revisions.find((r) => r.contentHash === contentHash(C2))?.file;
  assert.ok(g !== undefined && g !== BASELINE_FILE, "C2 is held by a new file, the copy");
  const del = sentByA.find((sent) => sent.kind === "delete");
  assert.ok(del !== undefined, "A pushed the user's delete");
  assert.equal(del.file, g, "the delete names the copy file");
  world.expect.outcome(del.operationId, "committed");

  const latest = new Map<string, (typeof truth.server.revisions)[number]>();
  for (const revision of truth.server.revisions) latest.set(revision.file, revision);
  assert.equal(latest.get(g)?.state, "deleted", "the copy is deleted on the server");
  world.expect.serverFile(F).toHold(C3);
  for (const name of ["A", "B"] as const) {
    const device = truth.devices.find((d) => d.device === name);
    assert.ok(device !== undefined);
    assert.deepEqual(
      device.files.map((f) => f.path),
      [F],
      `${name} holds only F, and no file of the copy`,
    );
    assert.ok(
      !device.bindings.some((b) => b.file === g),
      `${name} holds no binding of the copy once its delete is applied`,
    );
    world.expect.deviceFile(name, F).toHold(C3);
  }

  const findings = world
    .finish()
    .violations.map((v) => `${v.invariant} ${v.message.slice(0, v.message.indexOf(": "))}`);
  assert.deepEqual(findings, [], `no finding: ${findings.join("; ")}`);
});
