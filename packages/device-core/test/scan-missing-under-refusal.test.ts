/**
 * FR-119 with FR-044 and decision AA (seed 4432): a file is reported missing at a path where another
 * file's refused move stands. The user saves a new file there while the device runs; the refusal
 * withholds it, so nothing durable tells of it. A restart then took it for the missing file returning
 * and sent the user's new file as an edit of that file. The refusal withholds what stands at the path
 * at a startup too: the missing file keeps its item, and the content is read again and recorded as a
 * new file when the refusal ends.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  F1,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const ON = path("other/on.md");

/**
 * F1 is missing at A_MD. With `refused`, F2's move onto A_MD was refused, and the user has moved F2
 * on to `ON`, which waits for its answer.
 */
function missingAt(refused: boolean): Rig {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD, base: rev("R2") })]);
  rig.vault.seedFile(B_MD, text(C1));
  rig.ready();
  rig.vault.evict(A_MD);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(
    rig.snapshot().missing.map((m) => m.fileId),
    [F1],
  );
  if (!refused) return rig;
  rename(rig, B_MD, A_MD);
  answerMove(rig, "path-collision");
  rename(rig, A_MD, ON);
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.fileId, b.path]),
    [[F2, A_MD]],
  );
  return rig;
}

function rename(rig: Rig, from: VaultPath, to: VaultPath): void {
  rig.vault.userRename(from, to);
  rig.deliverEvents();
  rig.answerPulls();
}

function answerMove(rig: Rig, outcome: "path-collision" | "committed"): void {
  const move = rig.queue().find((q) => q.kind === "move" && q.status === "sent");
  assert.ok(move !== undefined, "the move is sent");
  const result =
    outcome === "committed"
      ? {
          operationId: move.operationId,
          outcome,
          revision: rev("R9"),
          position: pos(101),
          file: F2,
          currentPath: ON,
        }
      : { operationId: move.operationId, outcome, collidingPaths: [A_MD] };
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [result as never], pos(101)),
  });
  rig.answerPulls(pos(101));
}

function restart(rig: Rig): void {
  rig.crash();
  rig.boot();
  rig.answerPulls();
  rig.run();
}

const recorded = (rig: Rig) =>
  rig
    .queue()
    .filter((q) => q.contentHash === hashOf(C2))
    .map((q) => [q.kind, q.target]);

const missing = (rig: Rig) => rig.snapshot().missing.map((m) => m.fileId);

function savedWhileRunning(): Rig {
  const rig = missingAt(true);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.answerPulls();
  assert.deepEqual(recorded(rig), [], "withheld by F2's refusal");
  restart(rig);
  return rig;
}

test("seed 4432: a new file a refusal withheld is not the missing file returning at a restart", () => {
  const rig = savedWhileRunning();
  assert.deepEqual(recorded(rig), [], "still withheld, and no edit of F1");
  assert.deepEqual(missing(rig), [F1]);
  assert.equal(rig.read(A_MD), C2);
});

test("seed 4432: it is recorded as a new file once the refusal ends", () => {
  const rig = savedWhileRunning();
  answerMove(rig, "committed");
  rig.run();
  assert.deepEqual(rig.snapshot().blocked, []);
  assert.deepEqual(recorded(rig), [["create", { kind: "path", path: A_MD }]]);
  assert.deepEqual(missing(rig), [F1]);
});

test("near miss: with no refusal there, a file found at a restart is the missing file returning (decision F2)", () => {
  const rig = missingAt(false);
  rig.crash();
  rig.vault.seedFile(A_MD, text(C2));
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(missing(rig), []);
  assert.deepEqual(recorded(rig), [["edit", { kind: "file", file: F1 }]]);
});

test("near miss: with no refusal there, a save of the running device is a new file at once (decision AA)", () => {
  const rig = missingAt(false);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.answerPulls();
  assert.deepEqual(recorded(rig), [["create", { kind: "path", path: A_MD }]]);
  assert.deepEqual(missing(rig), [F1]);
});
