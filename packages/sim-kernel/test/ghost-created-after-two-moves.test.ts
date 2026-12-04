/**
 * Decision F with a create queued after two user moves (seed 34 at 127 actions, device B; G3).
 * The user saves a new file, moves it, and moves it again before the device has recorded anything
 * of it. The device's waiting events are recorded against the vault as it is, so it first sees
 * the file where the second move left it and queues its create there. A crash then judges which
 * user moves the device never took in: the create took in both hops, so neither is judged
 * unobserved, and the user's later save there is the same file's edit.
 *
 * Still judged unobserved: a hop the user made after the device recorded the create, when the
 * create was queued at the path between the two hops.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { A, C2, C3, file, op, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const NEW = path("notes/n.md");
const INBOX = path("inbox.md");
const TODO = path("todo.md");

function crashAndRestart(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function queueCreateAt(w: World, at: VaultPath): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: at },
  });
}

/** The user saves C2 at NEW and moves it to INBOX, then to TODO; the device queues its create. */
function world(createdAt: "end" | "between"): { w: World; logical: string | null } {
  const w = new World();
  const saved = w.ledger.recordUserSave({
    device: A,
    path: NEW,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordUserMove({ device: A, fromPath: NEW, toPath: INBOX, leavesSyncedSet: false });
  if (createdAt === "between") queueCreateAt(w, INBOX);
  w.ledger.recordUserMove({ device: A, fromPath: INBOX, toPath: TODO, leavesSyncedSet: false });
  if (createdAt === "end") queueCreateAt(w, TODO);
  crashAndRestart(w);
  return { w, logical: w.ledger.identity.canonical(saved.logical) };
}

describe("decision F: a create queued where two user moves took a new file took in both", () => {
  test("seed 34: neither hop is judged unobserved, and the next save is the created file's edit", () => {
    const { w, logical } = world("end");
    assert.equal(w.ledger.identity.occupant(A, TODO)?.logical, logical);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OC"),
      kind: "create",
      file: null,
      path: TODO,
      base: null,
      contentHash: C2,
    });
    w.commit({ op: "OC", rev: "RG1", kind: "create", hash: C2, file: G, path: TODO });
    w.decide(A, "OC", "create", "committed", {
      hash: C2,
      revisions: [rev("RG1")],
      file: G,
      path: TODO,
    });
    w.acknowledge(A, "OC", "committed", rev("RG1"), C2);
    w.ledger.recordUserSave({
      device: A,
      path: TODO,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordVaultRead({ device: A, path: TODO, contentHash: C3 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: G,
      path: TODO,
      base: rev("RG1"),
      contentHash: C3,
    });
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      [],
    );
  });

  test("near miss: a create queued between the hops leaves the later hop judged unobserved", () => {
    const { w, logical } = world("between");
    assert.notEqual(w.ledger.identity.occupant(A, TODO)?.logical, logical);
  });
});
