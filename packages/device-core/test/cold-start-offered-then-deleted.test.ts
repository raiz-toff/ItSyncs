/**
 * Seed 731 (mixed, device B): the reconcile offered the user's file at `notes/a.md`, the server
 * committed it as new file N1 and the device bound N1 there. The user then deleted that file; the
 * event waits (section 5.6). The download of the server's F1 finds the path empty and writes it
 * there, and the held file N1 is still bound at the path. The waiting delete removed what was
 * there before the write, which was N1's file: it is N1's delete, never lost because the path
 * holds F1's bytes now (FR-045, FR-136), and F1's file is never deleted.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { A_MD, B_MD, C1, C2, fileId, Rig } from "./harness.js";

/** N1 is bound at notes/a.md by the offer's acknowledgement; `act` runs just before F1's path check. */
function offeredThen(act: (rig: Rig) => void, seedUser = true): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1)];
  if (seedUser) rig.vault.seedFile(A_MD, new TextEncoder().encode(C2));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let acted = false;
  const n1Bound = () => rig.bindingOf(fileId("N1"))?.path === A_MD;
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    const check = rig.run((e) => !acted && n1Bound() && e.kind === "vault-hash" && e.path === A_MD);
    if (check !== null) {
      acted = true;
      act(rig);
      rig.deliverEvents();
    }
  }
  rig.run();
  assert.ok(acted, "the offer was committed as N1 and bound at notes/a.md");
  return rig;
}

test("FR-045, FR-136: a delete waiting from before a download is the delete of the held file that left, not of the downloaded file (seed 731)", () => {
  const rig = offeredThen((r) => r.vault.userDelete(A_MD));
  assert.equal(rig.read(A_MD), C1, "the server's file is downloaded where the path was empty");
  assert.equal(rig.bindingOf(fileId("F1"))?.path, A_MD);
  const deletes = rig.queue().filter((q) => q.kind === "delete");
  assert.equal(deletes.length, 1, `N1's delete is queued: ${rig.queue().map((q) => q.kind)}`);
  assert.deepEqual(deletes[0]?.target, { kind: "file", file: fileId("N1") });
});

test("near miss: a rename waiting from before the download still moves the held file that left", () => {
  const rig = offeredThen((r) => r.vault.userRename(A_MD, B_MD));
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.read(B_MD), C2);
  assert.equal(rig.bindingOf(fileId("N1"))?.path, B_MD);
  assert.ok(rig.queue().every((q) => q.kind !== "delete"));
});

test("near miss: with the user's file still at the path, the download is not written over it and nothing is deleted", () => {
  const rig = offeredThen(() => {});
  assert.equal(rig.read(A_MD), C2, "the user's file keeps its bytes");
  assert.ok(rig.queue().every((q) => q.kind !== "delete"));
});
