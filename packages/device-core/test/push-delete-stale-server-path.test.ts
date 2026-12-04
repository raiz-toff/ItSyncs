/**
 * Owner decision Z (seed 821, device C): the user deleted F at notes/a.md and saved a new file
 * there. While the delete was queued another device moved F, and that entry was deferred, so F's
 * binding still named notes/a.md when the delete was answered `delete-stale`. The answer names the
 * path the server holds F at. F waits for that path, not for the one the user's new file stands
 * at: bound at notes/a.md it waited for ever, with nothing reported.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { neverHeld } from "#src/core.js";
import {
  A_MD,
  C1,
  C3,
  F1,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const ELSEWHERE = path("keep/a.md");
const EXCLUDED = path("secret/a.md");
const C5 = "content five";

/** The user deleted F1 and, when `saved`, put a new file there; the answer has F1 at `at`. */
function answered(at: VaultPath, saved = true): Rig {
  const rig = Rig.synced({
    capabilities: { rules: { excludedFolders: [path("secret")] } },
  }).ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const del = rig.lastOps()[0];
  assert.equal(del?.kind, "delete");
  if (saved) {
    rig.vault.userSave(A_MD, text(C5));
    rig.deliverEvents();
  }
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: at,
    content: C3,
  });
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: del.operationId,
        outcome: "delete-stale",
        revision: rev("R3"),
        position: pos(101),
        file: F1,
        currentPath: at,
      },
    ]),
  });
  rig.deliverEvents();
  return rig;
}

/** Answers the pulls and the pushes' absence until the device is quiet, so a fetch that may run does. */
function quiet(rig: Rig): void {
  rig.answerPulls(pos(101));
  rig.run();
}

test("decision Z: a file the server holds elsewhere is fetched there while the user's new file holds its old path", () => {
  const rig = answered(ELSEWHERE);
  assert.equal(rig.bindingOf(F1)?.path, ELSEWHERE);
  quiet(rig);
  assert.equal(rig.read(A_MD), C5, "the user's new file is not touched");
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["create", hashOf(C5)]],
  );
});

test("decision Z (seed 821): a file the server holds in a folder the rules exclude gets its exclusion", () => {
  const rig = answered(EXCLUDED);
  quiet(rig);
  assert.equal(
    rig.bindingOf(F1)?.path === A_MD,
    false,
    "it does not wait at the user's file's path",
  );
  assert.equal(rig.read(A_MD), C5);
  assert.equal(rig.read(EXCLUDED), null);
});

test("near miss: a file the server still holds at the path waits there, as before", () => {
  const rig = answered(A_MD);
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, A_MD);
  assert.ok(f !== undefined && neverHeld(f));
  quiet(rig);
  assert.equal(rig.read(A_MD), C5);
});

test("near miss: with no new file at the path, the file is fetched where the server holds it", () => {
  const rig = answered(ELSEWHERE, false);
  quiet(rig);
  assert.equal(rig.read(ELSEWHERE), C3);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, ELSEWHERE);
});

test("decision Z (seed 2832): nothing keeps the file at the path it was deleted at, though it cannot be fetched yet", () => {
  const rig = Rig.synced().ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const del = rig.lastOps()[0];
  assert.equal(del?.kind, "delete");
  rig.respondTransfer = () => ({ kind: "failed" }) as never;
  rig.input(
    {
      kind: "response",
      response: pushResult(rig.counter(), [
        {
          operationId: del.operationId,
          outcome: "delete-stale",
          revision: rev("R3"),
          position: pos(101),
          file: F1,
          currentPath: ELSEWHERE,
        },
      ]),
    },
    (effect) => effect.kind === "transfer",
  );
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, ELSEWHERE, "it waits where the server holds it");
  assert.ok(f !== undefined && neverHeld(f));
});
