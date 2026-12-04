/**
 * Owner decision AF (2026-11-23, seeds 16, 128, 289, 496): the conflict-copy adoption window. An
 * edit of F ends as a conflict copy, so the device moves its local file to the copy's path and
 * keeps F bound at its own path, waiting to fetch F's current content. From that commit the device
 * holds no content of F there (`neverHeld`): a file the user saves at the path, or moves onto it,
 * before the fetch writes is a new file sent as a create, never an edit of F. Once the fetch has
 * written F, a save there is F's edit again.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import { neverHeld } from "#src/core.js";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  C9,
  F1,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const G1 = fileId("G1");
const COPY = path("notes/a (conflict).md");

const isCurrentDownload = (effect: DeviceEffect): boolean =>
  effect.kind === "transfer" &&
  effect.request.kind === "download" &&
  "current" in effect.request.source;

/**
 * The user's edit C2 of F1 ends as conflict copy G1. With `fetched` false the run stops before the
 * download of F1's current content C3, so its path is empty; otherwise the fetch writes it.
 */
function adopted(fetched: boolean): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op !== undefined && op.status === "sent");
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: A_MD,
    content: C3,
  });
  const result: OperationResult = {
    operationId: op.operationId,
    outcome: "conflict-copy",
    copy: { file: G1, path: COPY, revision: rev("RC") },
    contentHash: hashOf(C2),
    position: pos(101),
    file: F1,
  };
  rig.input(
    { kind: "response", response: pushResult(rig.counter(), [result]) },
    fetched ? undefined : isCurrentDownload,
  );
  if (fetched) rig.answerPulls(pos(101));
  assert.equal(rig.read(COPY), C2, "the local file became the copy and moved to its path");
  return rig;
}

function ofF1(rig: Rig) {
  return rig.queue().filter((q) => q.target.kind === "file" && q.target.file === F1);
}

test("decision AF: after adoption the original holds no content at its path", () => {
  const rig = adopted(false);
  const f = rig.bindingOf(F1);
  assert.ok(f !== undefined && neverHeld(f), "F is marked not held");
  assert.equal(f.path, A_MD);
  assert.equal(rig.read(A_MD), null, "its path is empty until the fetch writes");
  assert.equal(rig.bindingOf(G1)?.path, COPY);
});

test("decision AF: a save at the original's path before the fetch writes is a new file", () => {
  const rig = adopted(false);
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents(isCurrentDownload);
  const saved = rig.queue().filter((q) => q.contentHash === hashOf(C9));
  assert.deepEqual(
    saved.map((q) => [q.kind, q.target]),
    [["create", { kind: "path", path: A_MD }]],
    "the save is sent as a create",
  );
  assert.deepEqual(ofF1(rig), [], "never as an edit of F");
  assert.equal(rig.read(A_MD), C9, "the user's new file is not overwritten");
});

test("decision AF: a file moved onto the original's path before the fetch writes is not an edit or move of F", () => {
  const rig = adopted(false);
  rig.vault.seedFile(B_MD, text(C9));
  rig.vault.userRename(B_MD, A_MD);
  rig.deliverEvents(isCurrentDownload);
  const recorded = rig.queue().filter((q) => q.contentHash === hashOf(C9));
  assert.deepEqual(
    recorded.map((q) => [q.kind, q.target]),
    [["create", { kind: "path", path: A_MD }]],
  );
  assert.deepEqual(ofF1(rig), []);
});

test("decision AF near miss: the fetch already wrote F at its path, so a save there is an edit of F", () => {
  const rig = adopted(true);
  assert.equal(rig.read(A_MD), C3, "F's current content is written back");
  const f = rig.bindingOf(F1);
  assert.ok(f !== undefined && !neverHeld(f) && !f.needsCurrent && f.baseHash === hashOf(C3));
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents();
  const saved = rig.queue().filter((q) => q.contentHash === hashOf(C9));
  assert.deepEqual(
    saved.map((q) => [q.kind, q.target]),
    [["edit", { kind: "file", file: F1 }]],
  );
});
