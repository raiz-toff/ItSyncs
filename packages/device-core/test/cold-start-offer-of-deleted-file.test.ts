/**
 * FR-068 under owner decision P (2026-11-23, "keep it safe"; seed 410 at 180 actions): the device
 * had queued work for a file and the user then deleted the file. The reconcile's manifest still
 * lists the old server file at the path, because it was read before another device deleted that
 * file on the server; the offer of the queued content is then committed as a new file at the same
 * path (Table K row 7). The path belongs to the new file: the download step writes the queued
 * content there, and the manifest's file, which the server no longer holds there, is left to the
 * fetch after the reconcile. Before the fix the device wrote the manifest file's bytes at the path,
 * removed them when that file's delete arrived, and took the echo of its own removal for the
 * user's delete of the brought-back file.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { A_MD, C1, C2, fileId, hashOf, Rig, rejection, text } from "./harness.js";

const F1 = fileId("F1");

/** A device with a queued edit C2 of F1 whose user then deleted the file, rejected into a reconcile. */
function queuedThenDeleted(manifestHolds = C1): { rig: Rig; server: ReconcileServer } {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", manifestHolds, manifestHolds === C1 ? "R1" : "R2")];
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  return { rig, server };
}

function writesAt(rig: Rig): (string | null)[] {
  const out: (string | null)[] = [];
  for (const e of rig.emitted) {
    if (e.kind === "vault-apply" && e.intent.action === "write" && e.intent.path === A_MD) {
      out.push(e.intent.contentHash);
    }
  }
  return out;
}

test("FR-068, decision P: queued work of a deleted file committed as a new file is written at the path, never the manifest's old file", () => {
  const { rig, server } = queuedThenDeleted();
  const before = rig.sent.length;
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.ok(
    rig.sent.slice(before).every((r) => r.kind !== "push"),
    "the queued delete and edit are never sent (FR-068)",
  );
  const created = server.files.find((f) => f.file !== F1);
  assert.ok(created !== undefined, "the offer of the queued content is committed as a new file");
  assert.equal(created.path, A_MD);
  assert.deepEqual(writesAt(rig), [hashOf(C2)], "only the queued content is written at the path");
  assert.equal(rig.read(A_MD), C2, "the brought-back file's bytes are on disk");
  const bound = rig.bindingOf(created.file);
  assert.equal(bound?.path, A_MD);
  assert.equal(bound?.baseHash, hashOf(C2));
  assert.equal(bound?.needsCurrent, false, "the new file is bound and held");
  const waiting = rig.bindingOf(F1);
  assert.equal(waiting?.needsCurrent, true, "F1 is left to the fetch after the reconcile");
  assert.equal(waiting?.lastAck, null);
  assert.equal(waiting?.heldContentSeq, 0n, "the device holds nothing of F1");
  assert.deepEqual(rig.snapshot().blocked, [], "a never-held file gets no item (decision B)");
  assert.deepEqual(
    rig.queue().filter((item) => item.kind === "delete"),
    [],
    "no delete is queued",
  );
});

// Seed 410: the queued edit had been committed to F1 and its result lost, so the manifest's F1 and
// the new file hold the same bytes at the same path. The bytes written are the new file's; F1 was
// bound as held with them too, and its delete then removed the brought-back file.
test("FR-068, decision P: when the manifest's old file holds the same bytes, only the new file is bound as held", () => {
  const { rig, server } = queuedThenDeleted(C2);
  // The server already holds C2, so it asks for no upload before it commits the offer.
  server.held.set(hashOf(C2), C2);
  server.drive(rig, () => rig.state.phase.kind === "running");
  const created = server.files.find((f) => f.file !== F1);
  assert.ok(created !== undefined, "the offer of the queued content is committed as a new file");
  assert.deepEqual(writesAt(rig), [hashOf(C2)], "the queued content is written once");
  assert.equal(rig.read(A_MD), C2);
  assert.equal(rig.bindingOf(created.file)?.needsCurrent, false, "the new file is held");
  const waiting = rig.bindingOf(F1);
  assert.equal(waiting?.needsCurrent, true, "F1 holds nothing at the path");
  assert.equal(waiting?.heldContentSeq, 0n);
  assert.equal(waiting?.lastAck, null);
});

// Near miss: the queued content is preserved as a conflict copy elsewhere, so no new file took the
// path. The manifest's file is still the file there, and the download writes it (FR-071).
test("FR-071: with the queued content kept as a copy elsewhere, the manifest's file is still written at the path", () => {
  const { rig, server } = queuedThenDeleted();
  server.decide = (offer) => server.conflictCopy(offer, F1);
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.deepEqual(writesAt(rig), [hashOf(C1)]);
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
});

// Near miss: nothing was queued and nothing is at the path, so no offer names it and the manifest's
// file is downloaded as ever (FR-070, SP-139).
test("FR-070: a deleted file with nothing queued is downloaded again from the manifest", () => {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1")];
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.deepEqual(server.offers, [], "nothing is offered");
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
});
