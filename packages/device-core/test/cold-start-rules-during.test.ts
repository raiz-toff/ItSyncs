/**
 * FR-045, FR-066: the rules come to exclude a folder WHILE a reconcile runs. The device read them only when
 * the reconcile had ended, so a file the user saved there after excluding the folder was still offered and
 * its content uploaded, and the server's files were still written there. The reconcile now reads the rules
 * before its next step, and before the next write or upload of a step under way.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceEffect } from "#src/effects.js";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { A_MD, C1, C2, C9, fileId, hashOf, path, Rig, text } from "./harness.js";

const F1 = fileId("F1");
const OTHER = path("todo.md");

interface During {
  readonly excluded: string;
  /** What lies at notes/a.md before the reconcile. */
  readonly local?: string;
  /** The effect before which the rules change. */
  readonly at: (effect: DeviceEffect) => boolean;
  readonly after?: (rig: Rig) => void;
}

/** A lost device whose rules change while the effect `at` is in flight. */
function during(options: During) {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1), served("F2", "todo.md", C2)];
  if (options.local !== undefined) rig.vault.seedFile(A_MD, text(options.local));
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let open = rig.boot(options.at);
  for (let guard = 0; open === null && guard < 100; guard++) {
    const response = server.respond(rig.lastSent());
    open = rig.input({ kind: "response", response }, options.at);
  }
  assert.notEqual(open, null, "the effect was reached");
  rig.capabilities.setRules({ excludedFolders: [path(options.excluded)] });
  rig.step({ kind: "selective-sync-changed" });
  options.after?.(rig);
  rig.run();
  if (rig.state.phase.kind === "cold-start") {
    server.drive(rig, () => rig.state.phase.kind !== "cold-start");
  }
  assert.equal(rig.state.phase.kind, "running");
  return { rig, server };
}

const listing = (e: DeviceEffect): boolean => e.kind === "vault-list";
const downloading = (e: DeviceEffect): boolean => e.kind === "transfer";
const reading = (e: DeviceEffect): boolean => e.kind === "vault-read" && e.path === A_MD;
const staging = (e: DeviceEffect): boolean => e.kind === "stage-content";
const offering = (e: DeviceEffect): boolean => e.kind === "send" && e.request.kind === "offer";
const asking = (e: DeviceEffect): boolean =>
  e.kind === "transfer" && e.request.kind === "upload-status";

for (const [name, at] of Object.entries({ listing, reading, staging })) {
  test(`what the user has in a folder excluded during the reconcile is not offered (${name})`, () => {
    const { rig, server } = during({ excluded: "notes", local: C9, at });
    assert.deepEqual([server.offers.length, server.uploads.length], [0, 0]);
    assert.equal(rig.read(A_MD), C9);
    assert.equal(rig.bindingOf(F1), undefined);
    assert.equal(rig.snapshot().exclusions.find((e) => e.fileId === F1)?.path, A_MD);
  });
}

for (const [name, at] of Object.entries({ offering, asking })) {
  test(`its content is not uploaded once the folder is excluded (${name})`, () => {
    const { rig, server } = during({ excluded: "notes", local: C9, at });
    assert.equal(server.uploads.length, 0);
    assert.equal(server.offers.length, 1, "the offer already on the wire is the only one");
    assert.equal(rig.read(A_MD), C9);
    assert.equal(rig.bindingOf(F1), undefined);
  });
}

test("a save the device had read before the change, and the user saved over since, is dropped too", () => {
  const { rig, server } = during({
    excluded: "notes",
    local: C9,
    at: asking,
    after: (rig) => rig.vault.userSave(A_MD, text("after")),
  });
  assert.deepEqual(server.uploads, []);
  assert.equal(
    rig.read(A_MD),
    "after",
    "what the user saved in the excluded folder stays there, unsent",
  );
});

test("near miss: an offer held back goes on when the folder is included again, also after a save over the file (seed 459)", () => {
  const { server } = during({
    excluded: "notes",
    local: C9,
    at: asking,
    after: (rig) => {
      rig.run((e) => e.kind === "transfer" || e.kind === "vault-apply" || e.kind === "send");
      rig.vault.userSave(A_MD, text("after"));
      rig.capabilities.setRules({ excludedFolders: [] });
      rig.step({ kind: "selective-sync-changed" });
    },
  });
  assert.ok(server.uploads.includes(hashOf(C9)));
});

test("a download under way is not written into a folder excluded meanwhile", () => {
  const { rig } = during({ excluded: "notes", at: downloading });
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1), undefined);
  assert.equal(
    rig.snapshot().exclusions.find((e) => e.fileId === F1)?.pulled?.baseHash,
    hashOf(C1),
  );
  assert.equal(rig.read(OTHER), C2);
});

test("a second change during the reconcile is read as well", () => {
  const { rig, server } = during({
    excluded: "archive",
    local: C9,
    at: listing,
    after: (rig) => {
      rig.run((e) => e.kind === "read-capabilities");
      const open = rig.open as DeviceEffect;
      rig.open = null;
      rig.step({ kind: "effect-result", id: open.id, result: rig.perform(open) });
      rig.capabilities.setRules({ excludedFolders: [path("notes")] });
      rig.step({ kind: "selective-sync-changed" });
    },
  });
  assert.deepEqual([server.offers.length, server.uploads.length], [0, 0]);
  assert.equal(rig.read(A_MD), C9);
});

test("near miss: with another folder excluded the file is offered and the server's file is written", () => {
  const { server } = during({ excluded: "archive", local: C9, at: listing });
  assert.equal(new Set(server.offers.map((o) => o.operationId)).size, 1);
  assert.equal(server.uploads.length, 1);
  assert.equal(during({ excluded: "archive", at: downloading }).rig.read(A_MD), C1);
});

test("near miss: a file bound before the change keeps its binding and its bytes", () => {
  const { rig, server } = during({ excluded: "notes", local: C1, at: downloading });
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
  assert.equal(server.offers.length, 0);
});

test("near miss: a folder excluded and included again during the reconcile is synced after it", () => {
  const { rig, server } = during({
    excluded: "notes",
    local: C9,
    at: listing,
    after: (rig) => {
      rig.run((e) => e.kind === "vault-hash" && e.path === OTHER);
      rig.capabilities.setRules({ excludedFolders: [] });
      rig.step({ kind: "selective-sync-changed" });
    },
  });
  rig.run();
  assert.equal(rig.snapshot().exclusions.length, 0);
  assert.notEqual(rig.bindingOf(F1), undefined);
  const queued = rig.snapshot().queue.some((q) => q.contentHash === hashOf(C9));
  assert.ok(queued || server.uploads.includes(hashOf(C9)), "the save is sent");
});
