/**
 * FR-042, FR-136: the loss of a request the device gave up before can arrive while a reconcile is at
 * a later step. It pauses what would be sent next and ends no step under way: a downloaded file's
 * write goes on to its end, so the rename of the file that stood there before is still dropped.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { DeviceEffect } from "#src/effects.js";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { C1, C2, fileId, hashOf, path, Rig, text } from "./harness.js";

const X_MD = path("notes/x.md");
const B_MD = path("notes/b.md");
const INBOX = path("inbox.md");
const N1 = fileId("N1");

/** N1 is bound at notes/x.md by its offer. As F1 is written at inbox.md the user renames N1 there. */
function reconcile(lossAt: number | null): { rig: Rig; steps: number } {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "inbox.md", C1)];
  server.decide = (offer) =>
    offer.path === INBOX ? server.conflictCopy(offer, fileId("F1")) : server.commit(offer);
  rig.vault.seedFile(X_MD, text(C2));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let acted = false;
  let steps = 0;
  const watch = (e: DeviceEffect): boolean => {
    if (
      !acted &&
      rig.bindingOf(N1)?.path === X_MD &&
      e.kind === "vault-apply" &&
      e.intent.path === INBOX
    ) {
      acted = true;
      rig.vault.userRename(X_MD, B_MD);
      rig.vault.userRename(B_MD, INBOX);
      rig.vault.settle();
      for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
    }
    // While a request is out its own loss may come; only a late one comes at a step.
    if (rig.state.awaiting === null && rig.state.job !== null && steps++ === lossAt) {
      const { job } = rig.state;
      rig.step({ kind: "connection-lost" });
      assert.equal(rig.state.job, job, "the step under way goes on");
    }
    return false;
  };
  for (let guard = 0; guard < 200 && rig.state.phase.kind === "cold-start"; guard++) {
    rig.step(
      rig.state.awaiting === null
        ? { kind: "timer", purpose: "retry" }
        : { kind: "response", response: server.respond(rig.lastSent()) },
    );
    rig.run(watch);
  }
  rig.run();
  assert.ok(acted, "the offer was committed as N1 and bound at notes/x.md");
  assert.equal(rig.state.phase.kind, "running");
  return { rig, steps };
}

function ended(rig: Rig) {
  const s = rig.snapshot();
  return {
    files: rig.vault.list().map((f) => [f.path, rig.read(f.path)]),
    bindings: s.bindings.map((b) => [b.fileId, b.path, b.baseHash, b.needsCurrent]),
    queue: rig.queue().map((q) => [q.kind, q.target]),
    missing: s.missing,
    intents: s.intents,
  };
}

test("FR-136: a late connection loss at any step of a reconcile ends no step of it", () => {
  const plain = reconcile(null);
  assert.equal(plain.rig.read(INBOX), C1);
  assert.deepEqual(
    plain.rig.snapshot().missing.map((m) => m.fileId),
    [N1],
  );
  assert.ok(plain.steps > 10);
  for (let at = 0; at < plain.steps; at++) {
    assert.deepEqual(ended(reconcile(at).rig), ended(plain.rig), `the loss at step ${at}`);
  }
  assert.equal(plain.rig.bindingOf(fileId("F1"))?.baseHash, hashOf(C1));
});
