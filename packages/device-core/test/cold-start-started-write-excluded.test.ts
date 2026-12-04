/**
 * FR-045, FR-066 (seed 3406): a reconcile had started writing a file when the device stopped. The user
 * then excluded the folder and saved a file of their own at the path. After the restart the started write
 * finds those bytes instead of what it expected (FR-071), and the reconcile offered them, sending content
 * the user had saved in an excluded folder. A reconcile offers nothing at a path the rules exclude: the
 * bytes stay the user's own file there.
 *
 * Near miss: with another folder excluded the bytes found are offered, as before.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { A_MD, C1, C9, path, Rig, text } from "./harness.js";

/** A write of notes/a.md is started, the device stops, `excluded` is excluded and the user saves there. */
function resumed(excluded: string) {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1)];
  rig.boot();
  server.drive(rig, () => rig.lastSent().kind === "manifest");
  rig.respondTransfer = (request) => server.transfer(request, rig);
  const open = rig.input(
    { kind: "response", response: server.respond(rig.lastSent()) },
    (effect) => effect.kind === "vault-apply",
  );
  assert.equal(open?.kind, "vault-apply", "the write is started and not yet applied");
  assert.ok(rig.snapshot().intents.some((i) => i.path === A_MD && i.started === true));
  rig.crash();
  rig.vault.seedFile(A_MD, text(C9));
  rig.capabilities.setRules({ excludedFolders: [path(excluded)] });
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  rig.run();
  return { rig, server };
}

test("seed 3406: bytes found in place of a started write in a folder excluded since are not offered", () => {
  const { rig, server } = resumed("notes");
  assert.equal(rig.read(A_MD), C9);
  assert.deepEqual([server.offers.length, server.uploads.length], [0, 0]);
});

test("near miss: with another folder excluded the bytes found are offered", () => {
  const { rig, server } = resumed("archive");
  assert.equal(rig.read(A_MD), C9);
  assert.equal(new Set(server.offers.map((o) => o.operationId)).size, 1);
});
