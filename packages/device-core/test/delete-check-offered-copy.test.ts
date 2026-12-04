/**
 * Decision BN (FR-073, FR-130; seed 1964, device C): while a reconcile runs, the user moves F1 from
 * `notes/x.md` to `notes/y.md`, deletes it there and saves a new file at that path. The reconcile
 * offers the new file and the server answers with a conflict copy. The events wait until it is done.
 * The rename then binds F1 at `notes/y.md`, and the delete's check finds the new file there,
 * unchanged since its offer. It is adopted as the copy the answer named and nothing is sent for it.
 * F1 is recorded missing: its delete is not inferred.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId } from "@obsidockd/protocol";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { C1, C2, C3, C9, F1, fileId, hashOf, path, Rig, text } from "./harness.js";

const X_MD = path("notes/x.md");
const Y_MD = path("notes/y.md");
const Z_MD = path("notes/z.md");
const OTHER = fileId("OTHER");

/**
 * Reconciles; `act` runs when F1 is bound at `notes/x.md`, before `notes/y.md` is read and offered.
 * The vault events it leaves wait. Stops before the first effect once the device runs.
 */
function reconcile(act: (rig: Rig) => void, answersCopy = true): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/x.md", C2)];
  server.decide = (offer) =>
    answersCopy && offer.path === Y_MD ? server.conflictCopy(offer, OTHER) : server.commit(offer);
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
        (!acted &&
          e.kind === "device-commit" &&
          e.transaction.state === undefined &&
          e.transaction.putBindings?.[0]?.fileId === F1) ||
        rig.state.phase.kind === "running",
    );
    if (read !== null && !acted) {
      acted = true;
      act(rig);
      rig.deliverEvents(() => rig.state.phase.kind === "running");
    }
  }
  assert.ok(acted, "F1 was bound");
  assert.equal(rig.state.phase.kind, "running");
  return rig;
}

const movedThere = (rig: Rig): void => {
  rig.vault.userDelete(Y_MD);
  rig.vault.userRename(X_MD, Y_MD);
};

/** The user moves F1 to notes/y.md, deletes it and saves a new file there. */
const replaced = (rig: Rig): void => {
  movedThere(rig);
  rig.vault.userDelete(Y_MD);
  rig.vault.userSave(Y_MD, text(C3));
};

function settle(rig: Rig): void {
  rig.run();
  rig.deliverEvents();
}

const isMissing = (rig: Rig): boolean => rig.snapshot().missing.some((m) => m.fileId === F1);

/** The copy's file, when the device bound one that holds `content`. */
function copyOf(rig: Rig, content: string): FileId | null {
  const bound = rig
    .snapshot()
    .bindings.find((b) => b.fileId !== F1 && b.baseHash === hashOf(content));
  return bound?.fileId ?? null;
}

const sentFor = (rig: Rig, content: string): number =>
  rig.queue().filter((q) => q.contentHash === hashOf(content)).length;

test("decision BN: the unchanged offered file is adopted as its copy, and the moved file is missing", () => {
  const rig = reconcile(replaced);
  settle(rig);
  const copy = copyOf(rig, C3);
  assert.ok(copy !== null, "the file is bound as the copy");
  const at = rig.bindingOf(copy)?.path;
  assert.ok(at !== undefined && at !== Y_MD, "at the copy's path");
  assert.equal(rig.read(at), C3, "the user's bytes are there");
  assert.equal(rig.read(Y_MD), null);
  assert.equal(sentFor(rig, C3), 0, "nothing is sent for them");
  assert.equal(
    rig.queue().some((q) => q.kind === "delete"),
    false,
    "no delete of F1 is inferred",
  );
  assert.equal(isMissing(rig), true, "F1 is recorded missing");
  assert.equal(rig.snapshot().state.offeredCopies, undefined, "the record is used up");
});

test("decision BN: a crash after the adoption keeps it: nothing is sent and the bytes stand once", () => {
  const rig = reconcile(replaced);
  rig.run(
    (e) =>
      e.kind === "device-commit" &&
      (e.transaction.putIntents ?? []).some((i) => i.action === "move" && i.path === Y_MD),
  );
  const open = rig.open;
  assert.ok(open !== null, "the adoption is about to commit");
  rig.perform(open);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  rig.deliverEvents();
  const copy = copyOf(rig, C3);
  assert.ok(copy !== null);
  assert.equal(rig.read(rig.bindingOf(copy)?.path ?? Y_MD), C3);
  assert.equal(rig.read(Y_MD), null);
  assert.equal(sentFor(rig, C3), 0);
  assert.equal(isMissing(rig), true);
});

test("near miss: the new file was changed after its offer, so it is the same file saved again (FR-130)", () => {
  const rig = reconcile(replaced);
  rig.vault.userSave(Y_MD, text(C1));
  settle(rig);
  assert.equal(isMissing(rig), false);
  assert.equal(rig.read(Y_MD), C1);
  const edits = rig.queue().filter((q) => q.contentHash === hashOf(C1));
  assert.deepEqual(
    edits.map((q) => [q.kind, q.target]),
    [["edit", { kind: "file", file: F1 }]],
  );
});

test("near miss: with no delete at the path, the moved file's edited content stays its edit", () => {
  const rig = reconcile((r) => {
    movedThere(r);
    r.vault.userSave(Y_MD, text(C3));
  });
  settle(rig);
  assert.equal(isMissing(rig), false);
  assert.equal(rig.bindingOf(F1)?.path, Y_MD);
  assert.equal(rig.read(Y_MD), C3);
  assert.equal(copyOf(rig, C3), null);
});

test("near miss: the moved file was deleted and nothing was saved there, so its delete is sent", () => {
  const rig = reconcile((r) => {
    movedThere(r);
    r.vault.userDelete(Y_MD);
  });
  settle(rig);
  assert.equal(
    rig.queue().some((q) => q.kind === "delete" && q.target.kind === "file"),
    true,
  );
});

test("near miss: no file is bound at the path, so the file is adopted by its own event as before", () => {
  const rig = reconcile((r) => {
    r.vault.userDelete(Y_MD);
    r.vault.userSave(Y_MD, text(C3));
  });
  settle(rig);
  assert.equal(isMissing(rig), false);
  assert.ok(copyOf(rig, C3) !== null);
  assert.equal(sentFor(rig, C3), 0);
  assert.equal(rig.bindingOf(F1)?.path, X_MD);
});

test("near miss: the offered file then moved on is the copy's no longer, and the delete is real", () => {
  const rig = reconcile(replaced);
  rig.vault.userRename(Y_MD, Z_MD);
  settle(rig);
  assert.equal(rig.read(Z_MD), C3, "the user's file is where the user put it");
  assert.equal(
    rig.queue().some((q) => q.kind === "edit" && q.contentHash === hashOf(C3)),
    false,
    "and is no edit of F1",
  );
});
