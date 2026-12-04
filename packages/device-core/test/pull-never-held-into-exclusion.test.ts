/**
 * A never-held file whose binding gives way to an exclusion inside a page that is then delivered
 * again (FR-052 rule 1, FR-047, FR-049 rule 5, data-model 3.2; seed 130, profile mixed, INV-6).
 *
 * The device excludes `archive/` and holds F1 at notes/a.md. Another device creates F2 at
 * notes/a.md (the device binds it as never held, rule 2a) and then moves it to archive/a.md, so the
 * binding gives way to an exclusion. The cursor moves only once the page is done. If the binding is
 * removed at once, a page cut short and delivered again applies F2's create a second time: the
 * device has forgotten that it applied the later move. The binding therefore stays as a tombstone
 * until the cursor passes the move, as a held file's does when it leaves the synced set.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry } from "@obsidockd/protocol";
import { isLive } from "#src/core.js";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  C1,
  C2,
  C3,
  entry,
  F1,
  fileId,
  page,
  path,
  pos,
  Rig,
  type RigOptions,
  seq,
  serveContents,
} from "./harness.js";

const F2 = fileId("F2");
const F3 = fileId("F3");
const ARCHIVE_A = path("archive/a.md");
const NOTES_C = path("notes/c.md");
const EXCLUDES_ARCHIVE: RigOptions = {
  capabilities: { rules: { excludedFolders: [path("archive")] } },
};

const PAGE: PresentedEntry[] = [
  entry({ seq: 101, file: F2, revision: "R101", content: C2, path: A_MD, kind: "create" }),
  entry({
    seq: 102,
    file: F2,
    revision: "R102",
    content: C2,
    path: ARCHIVE_A,
    kind: "move",
    changes: ["path"],
  }),
  entry({ seq: 103, file: F3, revision: "R103", content: C3, path: NOTES_C, kind: "create" }),
];

function pulling(): Rig {
  const rig = Rig.synced(EXCLUDES_ARCHIVE);
  rig.respondTransfer = serveContents(new Map([["R103", C3]]));
  rig.boot();
  return rig;
}

/** Delivers the page and stops before the download of its last entry, then crashes. */
function cutShort(rig: Rig): void {
  const open = rig.input(
    { kind: "response", response: page(rig.counter(), PAGE) },
    (effect) => effect.kind === "transfer",
  );
  assert.equal(open?.kind, "transfer", "the page is still being applied");
  assert.equal(rig.snapshot().state.cursor?.seq, 100n, "the cursor has not moved");
}

/** The live bindings of F2 that commits made from effect `from` on. */
function liveBindingsOfF2(rig: Rig, from: number): number {
  let count = 0;
  for (const effect of rig.emitted.slice(from)) {
    if (effect.kind !== "device-commit") continue;
    const commit = effect as Extract<DeviceEffect, { kind: "device-commit" }>;
    for (const b of commit.transaction.putBindings ?? []) {
      if (b.fileId === F2 && isLive(b)) count++;
    }
  }
  return count;
}

test("FR-052 rule 1: a never-held file that gave way to an exclusion keeps its applied position until the cursor passes", () => {
  const rig = pulling();
  cutShort(rig);
  const bound = rig.bindingOf(F2);
  assert.ok(bound, "the binding stays while the page is open");
  assert.equal(bound.tombstone, true, "as a tombstone: it names no local file");
  assert.equal(bound.appliedSeq, seq(102));
  assert.deepEqual(
    rig.snapshot().exclusions.map((e) => [e.fileId, e.path, e.kind]),
    [[F2, ARCHIVE_A, "excluded"]],
  );
  assert.equal(rig.read(A_MD), C1, "the occupier's file is untouched");
});

test("seed 130: the page delivered again after a crash does not apply the file's create a second time", () => {
  const rig = pulling();
  cutShort(rig);
  rig.crash();
  rig.boot();
  const from = rig.emitted.length;
  rig.input({ kind: "response", response: page(rig.counter(), PAGE) });
  assert.equal(liveBindingsOfF2(rig, from), 0, "F2 is never bound again at its old path");
  assert.equal(rig.snapshot().state.cursor?.seq, 103n, "the page is done");
  assert.equal(rig.bindingOf(F2), undefined, "the tombstone ends once the cursor passes the move");
  assert.deepEqual(
    rig.snapshot().exclusions.map((e) => [e.fileId, e.path, e.kind]),
    [[F2, ARCHIVE_A, "excluded"]],
  );
  assert.equal(rig.read(NOTES_C), C3, "the rest of the page is applied");
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.read(ARCHIVE_A), null, "nothing is written in the excluded folder");
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

test("near miss: a later move of the file out of the excluded folder is still applied", () => {
  const rig = pulling();
  rig.respondTransfer = serveContents(
    new Map([
      ["R103", C3],
      ["R104", C2],
    ]),
  );
  rig.input({ kind: "response", response: page(rig.counter(), PAGE) });
  assert.equal(rig.bindingOf(F2), undefined);
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(rig.lastSent().kind, "pull");
  const back = path("notes/d.md");
  rig.input({
    kind: "response",
    response: page(
      rig.counter(),
      [
        entry({
          seq: 104,
          file: F2,
          revision: "R104",
          content: C2,
          path: back,
          kind: "move",
          changes: ["path"],
        }),
      ],
      { start: pos(103) },
    ),
  });
  assert.equal(rig.read(back), C2, "the file is fetched at its new path");
  assert.equal(rig.bindingOf(F2)?.path, back);
  assert.deepEqual(rig.snapshot().exclusions, []);
});
