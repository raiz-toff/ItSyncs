/**
 * FR-049, FR-066, FR-045 (user-choices seed 8): the rules come to exclude a folder after a reconcile read the
 * manifest, and the device restarts. The reconcile went on with the files it had bound there: it wrote the
 * server's content into the excluded folder, and offered what the user had saved there, sending content the
 * user had excluded. Such a file is now recorded as excluded and nothing at its path is read or written.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { A_MD, C1, C2, C9, fileId, hashOf, path, Rig, text } from "./harness.js";

const F1 = fileId("F1");
const F2 = fileId("F2");
const OTHER = path("todo.md");

/** The manifest is read, the device crashes, `excluded` is excluded and `local` is at notes/a.md. */
function resumed(excluded: string, local: string | null) {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1), served("F2", "todo.md", C2)];
  rig.boot();
  server.drive(rig, () => rig.lastSent().kind === "manifest");
  const open = rig.input(
    { kind: "response", response: server.respond(rig.lastSent()) },
    (effect) => effect.kind === "transfer",
  );
  assert.equal(open?.kind, "transfer", "the manifest is read and the first download begins");
  assert.ok(rig.bindingOf(F1) !== undefined);
  rig.crash();
  if (local !== null) rig.vault.seedFile(A_MD, text(local));
  rig.capabilities.setRules({ excludedFolders: [path(excluded)] });
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  rig.run();
  return { rig, server };
}

test("user-choices seed 8: nothing is written into the excluded folder, and the file is recorded", () => {
  const { rig, server } = resumed("notes", null);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1), undefined);
  const record = rig.snapshot().exclusions.find((e) => e.fileId === F1);
  assert.deepEqual(
    [record?.path, record?.kind, record?.pulled?.baseHash],
    [A_MD, "excluded", hashOf(C1)],
  );
  assert.equal(rig.read(OTHER), C2);
  assert.equal(server.offers.length, 0);
});

test("user-choices seed 8: what the user saved there is not sent", () => {
  const { rig, server } = resumed("notes", C9);
  assert.equal(rig.read(A_MD), C9);
  assert.deepEqual([server.offers.length, server.uploads.length], [0, 0]);
  assert.equal(rig.bindingOf(F1), undefined);
});

test("near miss: with another folder excluded the file is written, and what is there is offered first", () => {
  assert.equal(resumed("archive", null).rig.read(A_MD), C1);
  const { server } = resumed("archive", C9);
  assert.equal(new Set(server.offers.map((o) => o.operationId)).size, 1);
});

test("near miss: a file it holds already is not touched by the rules", () => {
  const { rig } = resumed("notes", null);
  assert.equal(rig.bindingOf(F2)?.needsCurrent, false);
});
