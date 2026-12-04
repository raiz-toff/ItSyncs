/**
 * Seed 347 (restore profile, INV-2 `rollback-holder`, INV-10 `diverged-version`): a reconcile offers
 * queued content and the server commits it; the server is then put back to an older state with no
 * restore evidence, so it keeps its epoch and the pass never learns the revision is gone. The
 * finish used to drop the queue item and the staged bytes, and nothing offered the content again.
 * The pass now ends by sending every queued offer once more, in one request: the server answers
 * from its record, or decides again an offer whose record is gone.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import { isLive } from "../src/core.js";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { B_MD, C1, C2, C3, hashOf, path, Rig, rejection, text } from "./harness.js";

const C_MD = path("notes/c.md");

/**
 * A queued create of C2 at notes/b.md, and a local file of C3 at notes/c.md that no operation is
 * queued for. The server is put back when it decides the offer of C3, after it committed C2.
 */
function queuedThenRolledBack(mode: "none" | "keeps-bytes" | "loses-bytes") {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1", 100)];
  server.held.set(hashOf(C2), C2);
  server.held.set(hashOf(C3), C3);
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(C_MD, text(C3));
  let rolledBack = false;
  let firstFile: string | null = null;
  server.decide = (offer): OperationResult => {
    if (offer.content.hash === hashOf(C3)) {
      const first = [...server.records].find(([, r]) => r.contentHash === hashOf(C2));
      assert.ok(first !== undefined, "the queued content was committed first");
      firstFile = first[1].file ?? null;
      if (mode !== "none") {
        server.records.delete(first[0]);
        server.files = server.files.filter((f) => f.content !== C2);
        if (mode === "loses-bytes") server.held.delete(hashOf(C2));
        rolledBack = true;
      }
    }
    return server.commit(offer);
  };
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  return { rig, server, rolledBack, firstFile: firstFile as string | null };
}

function liveAt(rig: Rig, at: string): string[] {
  return rig
    .snapshot()
    .bindings.filter((b) => isLive(b) && b.path === at)
    .map((b) => b.fileId);
}

test("FR-068, seed 347: queued content whose committed revision a rollback removed is offered again before the finish", () => {
  const { rig, server, rolledBack, firstFile } = queuedThenRolledBack("keeps-bytes");
  assert.equal(rolledBack, true);
  const holders = server.files.filter((f) => f.content === C2);
  assert.equal(holders.length, 1, "the server holds the queued content when the reconcile ends");
  assert.notEqual(holders[0]?.file, firstFile, "as a file it committed after the rollback");
  assert.deepEqual(liveAt(rig, B_MD), [holders[0]?.file], "which the device binds at the path");
  assert.equal(rig.read(B_MD), C2);
  assert.deepEqual(rig.queue(), [], "the queued item ends once the content is confirmed");
});

test("FR-068, FR-025, seed 347: content the rolled-back server no longer holds is uploaded again", () => {
  const { rig, server, rolledBack } = queuedThenRolledBack("loses-bytes");
  assert.equal(rolledBack, true);
  const holders = server.files.filter((f) => f.content === C2);
  assert.equal(holders.length, 1, "the server holds the queued content when the reconcile ends");
  assert.deepEqual(liveAt(rig, B_MD), [holders[0]?.file]);
  assert.equal(rig.read(B_MD), C2);
});

test("FR-068, seed 347: every queued offer is confirmed in one request, the last of the pass", () => {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1", 100)];
  server.held.set(hashOf(C2), C2);
  server.held.set(hashOf(C3), C3);
  rig.vault.userSave(B_MD, text(C2));
  rig.vault.userSave(C_MD, text(C3));
  rig.deliverEvents();
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  const last = server.requests[server.requests.length - 1];
  assert.ok(last !== undefined && last.kind === "offer");
  assert.deepEqual(last.offers.map((o) => o.path).sort(), [B_MD, C_MD]);
  assert.equal(
    last.offers.every((o) => o.fromQueuedOperation),
    true,
  );
  assert.deepEqual(
    last.offers.map((o) => o.operationId).sort(),
    server.offers.map((o) => o.operationId).sort(),
    "under the operation IDs they were first sent with",
  );
  assert.deepEqual(rig.snapshot().state.seen, server.head, "its position is the seen position");
});

// Near miss: with no rollback the server answers from its record and nothing changes.
test("FR-073 near miss: a queued offer the server still holds is decided once and stays bound", () => {
  const { rig, server, rolledBack, firstFile } = queuedThenRolledBack("none");
  assert.equal(rolledBack, false);
  const holders = server.files.filter((f) => f.content === C2);
  assert.equal(holders.length, 1, "no second file is made");
  assert.equal(holders[0]?.file, firstFile);
  assert.deepEqual(liveAt(rig, B_MD), [firstFile]);
  assert.equal(server.offers.filter((o) => o.content.hash === hashOf(C2)).length, 1);
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.state.phase.kind, "running");
});

// Near miss: a pass that offered nothing from the queue sends no offer twice.
test("FR-073 near miss: a pass with no queued offer repeats none", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1", 100)];
  server.held.set(hashOf(C3), C3);
  rig.vault.seedFile(C_MD, text(C3));
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(server.offers.length, 1);
  assert.equal(server.repeats.length, 0);
  assert.equal(server.requests.filter((r) => r.kind === "offer").length, 1);
});
