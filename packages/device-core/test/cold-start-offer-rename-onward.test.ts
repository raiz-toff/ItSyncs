/**
 * FR-119, FR-136, decisions J and AK (seed 2462): while a cold start runs, the user moves a file the
 * device has no row for from `notes/x.md` to `notes/h.md`, where its bytes are offered and committed as
 * N1, and then on to `z.md`, where they are offered and committed as N2. The first rename still
 * waits, as it took no bound file anywhere. The second one is of N1, which is bound at its source, and
 * is dropped as any rename that brought an offer's bytes: N1 is missing at `notes/h.md`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ReconcileServer } from "./cold-start-harness.js";
import { C2, C3, C9, fileId, path, Rig, text } from "./harness.js";

const X_MD = path("notes/x.md");
const H_MD = path("notes/h.md");
const Z_MD = path("z.md");
const N1 = fileId("N1");
const N2 = fileId("N2");

/**
 * X is moved to notes/h.md before the vault is listed. As N1 is bound at notes/h.md, before the bytes at
 * z.md are read, the user does `steps`.
 */
function offeredTwice(...steps: ((v: Rig["vault"]) => void)[]): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  rig.vault.seedFile(X_MD, text(C2));
  rig.vault.seedFile(Z_MD, text(C9));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let moved = false;
  let acted = false;
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    for (;;) {
      const stop = rig.run((e) =>
        moved
          ? !acted && e.kind === "device-commit" && e.transaction.putBindings?.[0]?.fileId === N1
          : e.kind === "vault-list",
      );
      if (stop === null) break;
      if (moved) {
        acted = true;
        for (const step of steps) step(rig.vault);
      } else {
        moved = true;
        rig.vault.userRename(X_MD, H_MD);
      }
      rig.deliverEvents(() => true);
    }
  }
  rig.run();
  assert.ok(acted, "the moved file was offered and committed as N1");
  assert.equal(rig.state.phase.kind, "running");
  return rig;
}

const onFile = (rig: Rig, file: string) =>
  rig
    .queue()
    .filter((q) => JSON.stringify(q.target).includes(`"${file}"`))
    .map((q) => q.kind);

test("seed 2462: a file offered where the user moved it, moved on and offered again, is missing where it was bound", () => {
  const rig = offeredTwice(
    (v) => v.userDelete(Z_MD),
    (v) => v.userRename(H_MD, Z_MD),
  );
  assert.equal(rig.bindingOf(N2)?.path, Z_MD, "the local file there is the second offer's");
  assert.equal(rig.bindingOf(N1)?.path, H_MD);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: N1, path: H_MD, holdId: null }]);
  assert.deepEqual(onFile(rig, N1), [], "no move of N1 onto N2's path");
});

test("seed 2462: a save after the second move is an edit of the second offer's file", () => {
  const rig = offeredTwice(
    (v) => v.userDelete(Z_MD),
    (v) => v.userRename(H_MD, Z_MD),
  );
  rig.vault.userSave(Z_MD, text(C3));
  rig.deliverEvents();
  assert.deepEqual(onFile(rig, N1), []);
  assert.deepEqual(onFile(rig, N2), ["edit"]);
});

test("near miss: with no second move the first rename changes nothing of N1", () => {
  const rig = offeredTwice();
  assert.equal(rig.bindingOf(N1)?.path, H_MD);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(rig.queue(), []);
});
