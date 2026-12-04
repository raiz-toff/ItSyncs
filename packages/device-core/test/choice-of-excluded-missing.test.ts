/**
 * FR-134, FR-119 with decision H (user-choices seed 960): the server moved a missing file into a folder
 * the device's rules exclude, so the device keeps its binding and item at the old path and fetches
 * nothing. `download-again` could not be carried out and waited silently, so it is not offered either. A
 * server file that came to the old path waits behind no missing file that is not there any more.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { MissingItem } from "@obsidockd/protocol";
import { deviceStatus } from "#src/status.js";
import { missingItemChoices } from "#src/user-choices.js";
import {
  A_MD,
  binding,
  C1,
  C2,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  pos,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const F3 = fileId("F3");
const IN = path("archive/a.md");

/** F1 is missing at notes/a.md, and the server moved it to archive/, which may be excluded. */
function moved(excluded: boolean, more: ReturnType<typeof entry>[] = []): Rig {
  const rig = Rig.synced().ready();
  if (excluded) rig.capabilities.setRules({ excludedFolders: [path("archive")] });
  if (excluded) rig.input({ kind: "selective-sync-changed" });
  rig.run();
  rig.vault.evict(A_MD);
  rig.crash();
  rig.respondTransfer = serveContents(new Map([["R102", C2]]), {
    revision: rev("M1"),
    path: IN,
    content: C1,
  });
  rig.boot();
  if (rig.state.awaiting === null) rig.input({ kind: "timer", purpose: "periodic-pull" });
  const entries = [
    entry({ seq: 101, kind: "move", revision: "M1", path: IN, changes: ["path"] }),
    ...more,
  ];
  const response = page(rig.counter(), entries, {
    start: pos(100),
    end: pos(100 + entries.length),
  });
  rig.input({ kind: "response", response });
  rig.answerPulls(pos(100 + entries.length));
  return rig;
}

const item = (rig: Rig): MissingItem | undefined =>
  rig.snapshot().missing.find((m) => m.fileId === F1);

function chooseAgain(rig: Rig): void {
  rig.input({
    kind: "user-choice",
    choice: { item: "missing", file: F1, choice: "download-again" },
  });
  rig.run();
}

test("a missing file the server moved into an excluded folder is not offered download-again", () => {
  const rig = moved(true);
  const missing = item(rig);
  assert.ok(missing !== undefined);
  assert.deepEqual([missing.path, rig.bindingOf(F1)?.path], [A_MD, A_MD]);
  assert.deepEqual(missingItemChoices(rig.snapshot(), missing), ["keep"]);
  chooseAgain(rig);
  assert.equal(rig.snapshot().state.downloadAgain, undefined);
  assert.equal(rig.read(IN), null);
  assert.deepEqual(
    rig.notices.filter((code) => code === "missing-item"),
    ["missing-item"],
  );
  const { state, detail } = deviceStatus(rig.state);
  assert.deepEqual([state, detail.nextStep], ["error", "review-missing-items"]);
});

test("near miss: moved to a folder the device syncs, it is offered and downloaded there", () => {
  const rig = moved(false);
  const missing = { fileId: F1, path: IN, holdId: null };
  assert.deepEqual(missingItemChoices(rig.snapshot(), missing), ["keep", "download-again"]);
  chooseAgain(rig);
  assert.equal(rig.read(IN), C1);
  assert.equal(item(rig), undefined);
});

test("user-choices seed 960: another server file that came to the old path is fetched there", () => {
  const rig = moved(true, [
    entry({ seq: 102, kind: "create", file: F2, path: A_MD, content: C2, revision: "R102" }),
  ]);
  assert.equal(rig.read(A_MD), C2);
  assert.equal(rig.bindingOf(F2)?.needsCurrent, false);
  assert.ok(item(rig) !== undefined, "the missing file keeps its item");
});

/** F2 was never held at notes/a.md, where F1 is missing; the server's path of F1 is `record`. */
function waiting(record: typeof IN | null, target: typeof IN | null = null): Rig {
  const rig = new Rig({ capabilities: { rules: { excludedFolders: [path("archive")] } } });
  rig.seed([
    binding({ fileId: F1, path: A_MD, needsCurrent: true }),
    binding({
      fileId: F2,
      path: A_MD,
      base: rev("R90"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(0),
      appliedSeq: seq(90),
      lastAck: null,
      needsCurrent: true,
    }),
    ...(target === null || target === A_MD
      ? []
      : [binding({ fileId: F3, path: target, base: rev("R80"), baseHash: hashOf(C1) })]),
  ]);
  if (target !== null && target !== A_MD) rig.vault.seedFile(target, text(C1));
  rig.store.commit({
    putMissing: [{ fileId: F1, path: A_MD, holdId: null }],
    ...(record === null
      ? {}
      : { putExclusions: [{ fileId: F1, path: record, kind: "excluded" as const }] }),
    ...(target === null
      ? {}
      : {
          putBlocked: [
            {
              path: A_MD,
              reason: "local-obstacle" as const,
              fileId: F1,
              operationId: null,
              contentHash: null,
              targetPath: target,
            },
          ],
        }),
  });
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R90"), path: A_MD, content: C2 });
  rig.boot();
  rig.answerPulls();
  return rig;
}

test("user-choices seed 960: a file that already waits there is fetched", () => {
  assert.equal(waiting(IN).read(A_MD), C2);
});

test("near miss: behind a missing file the server still has at the path it waits", () => {
  const rig = waiting(null);
  assert.equal(rig.bindingOf(F2)?.needsCurrent, true);
});

test("user-choices seed 1430: so is one behind a missing file the server has where a kept file stands", () => {
  assert.equal(waiting(null, path("notes/b.md")).read(A_MD), C2);
});

test("near miss: not behind one whose item names that very path", () => {
  assert.equal(waiting(null, A_MD).bindingOf(F2)?.needsCurrent, true);
});
