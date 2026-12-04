/**
 * FR-073, FR-068 (seed 3400, device A): while a reconcile runs the user moves the file of a queued
 * create away and back. The pass read the file where it was then, so it offered the queued content
 * at its own path alone. The server answered with a copy of it. One offer covers the queued content
 * and a local file holding it at that path, so the file is adopted as that copy, as when the pass had
 * read it there, and is not sent once more.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { FileId, OperationResult } from "@obsidockd/protocol";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { B_MD, C1, C2, C3, hashOf, path, Rig, rejection, text } from "./harness.js";

const FX = "FX" as FileId;
const AWAY = path("notes/away.md");

/** `back` is what the user leaves at the path before the finish. */
function movedAwayAndBack(back: string | null): Rig {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1", 100)];
  server.held.set(hashOf(C2), C2);
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(B_MD, AWAY);
  const paths: string[] = [];
  server.decide = (offer): OperationResult => {
    paths.push(offer.path);
    if (paths.length === 1) {
      rig.vault.userRename(AWAY, B_MD);
      if (back === null) rig.vault.userDelete(B_MD);
      else if (back !== C2) rig.vault.userSave(B_MD, text(back));
    }
    return server.conflictCopy(offer, FX);
  };
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.deepEqual(
    paths,
    [AWAY, B_MD],
    "the file was offered where it was, the queued content at its path",
  );
  rig.deliverEvents();
  return rig;
}

const creates = (rig: Rig): (readonly [unknown, unknown])[] =>
  rig
    .queue()
    .filter((q) => q.kind === "create")
    .map((q) => [q.target, q.contentHash] as const);

test("FR-073 (seed 3400): a file put back at the queued content's path is adopted as that content's copy, not sent again", () => {
  const rig = movedAwayAndBack(C2);
  assert.deepEqual(creates(rig), []);
  const held = rig.snapshot().bindings.filter((b) => b.baseHash === hashOf(C2));
  assert.equal(held.length, 1, "one file holds the user's bytes");
  assert.equal(rig.read(held[0]?.path ?? B_MD), C2);
});

test("near miss: a file put back with other bytes is a new file", () => {
  const rig = movedAwayAndBack(C3);
  assert.deepEqual(creates(rig), [[{ kind: "path", path: B_MD }, hashOf(C3)]]);
});

test("near miss: nothing is bound or sent when the file is gone", () => {
  const rig = movedAwayAndBack(null);
  assert.deepEqual(creates(rig), []);
  assert.deepEqual(
    rig.snapshot().bindings.filter((b) => b.path === B_MD),
    [],
  );
});
