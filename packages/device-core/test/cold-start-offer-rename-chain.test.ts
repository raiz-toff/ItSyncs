/**
 * FR-119, FR-136, decision J (seed 5092, the route through an offer): a cold-start offer read the bytes
 * that two renames of the bound file F1 had brought to `inbox.md`, and the server committed them as a
 * new file N1. The last rename is dropped (`forgetBroughtToOffer`, seed 336), but only a file bound at
 * its source was looked for: F1 is bound where the first rename left from, so both renames were recorded
 * and F1 was bound at N1's path. The first rename is kept as one whose file left its target again.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { C2, C9, F1, fileId, path, Rig, text } from "./harness.js";

const X_MD = path("notes/x.md");
const H_MD = path("notes/h.md");
const Y_MD = path("inbox.md");
const N1 = fileId("N1");

/** F1 is bound at `notes/x.md`; the user then does `steps`, and the bytes at `inbox.md` are offered. */
function duringOffer(...steps: ((v: Rig["vault"]) => void)[]): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/x.md", C2)];
  server.decide = (offer) => server.commit(offer);
  rig.vault.seedFile(X_MD, text(C2));
  rig.vault.seedFile(Y_MD, text(C9));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let acted = false;
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    const read = rig.run(
      (e) =>
        !acted &&
        e.kind === "device-commit" &&
        e.transaction.state === undefined &&
        e.transaction.putBindings?.[0]?.fileId === F1,
    );
    if (read !== null) {
      acted = true;
      // All of it is done in the vault before the device is told anything.
      for (const step of steps) step(rig.vault);
      rig.deliverEvents();
    }
  }
  rig.run();
  assert.ok(acted, "F1 was bound");
  assert.equal(rig.state.phase.kind, "running");
  return rig;
}

test("seed 5092 with decision J: the same when the bytes were offered and committed as a new file", () => {
  const rig = duringOffer(
    (v) => v.userDelete(Y_MD),
    (v) => v.userRename(X_MD, H_MD),
    (v) => v.userRename(H_MD, Y_MD),
  );
  assert.equal(rig.bindingOf(N1)?.path, Y_MD, "the local file there is the offered one");
  assert.equal(rig.bindingOf(F1)?.path, H_MD);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: H_MD, holdId: null }]);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move"],
  );
});

test("near miss: one rename onto the offered path leaves its file bound and missing at its source", () => {
  const rig = duringOffer(
    (v) => v.userDelete(Y_MD),
    (v) => v.userRename(X_MD, Y_MD),
  );
  assert.equal(rig.bindingOf(F1)?.path, X_MD);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: X_MD, holdId: null }]);
  assert.deepEqual(rig.queue(), []);
});

test("near miss: a chain of renames that ends elsewhere moves its file there", () => {
  const rig = duringOffer(
    (v) => v.userRename(X_MD, H_MD),
    (v) => v.userRename(H_MD, path("notes/z.md")),
  );
  assert.equal(rig.bindingOf(F1)?.path, path("notes/z.md"));
  assert.deepEqual(rig.snapshot().missing, []);
});
