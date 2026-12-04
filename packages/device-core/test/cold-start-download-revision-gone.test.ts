/**
 * Seed 347: a reconcile offers queued content that is not on disk and the server commits it as a
 * new file; a rollback removes that file before the pass downloads it, so the server answers
 * `download-not-held`. No bytes failed a check: the revision the answer named is gone. The file
 * was bound from that answer, after the manifest's snapshot, and never held, so its binding is
 * removed with no blocked item. A manifest file the server cannot serve keeps its place and item.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { isLive } from "../src/core.js";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { A_MD, B_MD, C1, C2, C3, hashOf, notHeld, path, Rig, rejection, text } from "./harness.js";

const C_MD = path("notes/c.md");

test("FR-049, seed 347: a download not held, of a file this pass bound from an offer's answer, ends the binding and blocks nothing", () => {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1", 100)];
  server.held.set(hashOf(C2), C2);
  // The queued create of C2 is frozen; the user then removes the file (no event is read yet).
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(B_MD);
  let first: string | null = null;
  const inner = server.transfer.bind(server);
  server.transfer = (request, r) => {
    if (request.kind === "download" && first === null) {
      // The rollback: the committed file and the record of its operation are gone.
      const committed = server.files.find((f) => f.content === C2);
      assert.ok(committed !== undefined, "the queued content was committed");
      first = committed.file;
      server.files = server.files.filter((f) => f.file !== committed.file);
      server.records.clear();
    }
    return inner(request, r);
  };
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.ok(first !== null, "the first download was asked for");
  const store = rig.snapshot();
  assert.deepEqual(
    store.blocked.filter((b) => b.reason === "verification-failed"),
    [],
    "no bytes failed verification, so nothing is blocked",
  );
  assert.equal(
    store.bindings.some((b) => b.fileId === first),
    false,
    "the binding of the file the server no longer has is gone",
  );
  const holder = server.files.find((f) => f.content === C2);
  assert.ok(holder !== undefined, "the server holds the queued content again");
  assert.deepEqual(
    store.bindings.filter((b) => isLive(b) && b.path === B_MD).map((b) => b.fileId),
    [holder.file],
  );
  assert.equal(rig.read(B_MD), C2);
});

test("FR-049, FR-066 near miss: a manifest file the server does not hold stays bound and blocked", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [
    served("F1", "notes/a.md", C1, "R1", 100),
    served("F2", "notes/c.md", C3, "R-F2", 100),
  ];
  rig.vault.seedFile(A_MD, text(C1));
  const inner = server.transfer.bind(server);
  server.transfer = (request, r) => (request.kind === "download" ? notHeld() : inner(request, r));
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  const store = rig.snapshot();
  assert.deepEqual(
    store.blocked.filter((b) => b.reason === "verification-failed").map((b) => b.path),
    [C_MD],
  );
  assert.equal(
    store.bindings.some((b) => b.fileId === "F2" && isLive(b) && b.needsCurrent),
    true,
    "the manifest's file stays to be fetched",
  );
});
