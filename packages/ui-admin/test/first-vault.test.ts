/** The owner's card of a first sync, and the undo's list, in words (specs/008-first-vault). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Clock } from "@obsidockd/ui";
import {
  type FirstSyncCardFacts,
  firstSyncCardsModel,
  UNDO_WORDS,
  undoListModel,
} from "#src/first-vault.js";

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const clock: Clock = { nowMs: NOW, offsetMinutes: 0 };

const card = (facts: Partial<FirstSyncCardFacts>): FirstSyncCardFacts => ({
  device: "d1",
  name: "Laptop",
  state: "running",
  added: 1234,
  copies: 0,
  newestAtMs: NOW - 2_000,
  heardAtMs: NOW - 2_000,
  partial: false,
  canUndo: false,
  ...facts,
});

test("a running first sync says who sends, how many so far, and that nothing is removed", () => {
  const [vm] = firstSyncCardsModel([card({})], clock);
  assert.ok(vm !== undefined);
  assert.equal(vm.title, "Laptop is sending its vault");
  assert.equal(vm.line, "1,234 files so far · newest less than a minute ago");
  assert.match(vm.note, /Nothing on the server is changed or removed/);
  assert.equal(vm.part, null);
  assert.deepEqual(vm.buttons, []);

  const [told] = firstSyncCardsModel([card({ progress: { done: 1234, total: 5000 } })], clock);
  assert.equal(told?.line, "1,234 of 5,000 files sent · newest less than a minute ago");
  assert.equal(told?.part, 1234 / 5000);
});

test("a quiet first sync is not a failure, and says when it was last heard", () => {
  const [vm] = firstSyncCardsModel(
    [card({ state: "quiet", heardAtMs: NOW - 5 * 60_000, name: null, copies: 1 })],
    clock,
  );
  assert.equal(vm?.title, "A new device has not sent anything lately");
  assert.equal(vm?.line, "1,234 files so far · 1 kept as two copies");
  assert.match(vm?.note ?? "", /^Last heard 5 minutes ago\. It may be closed or offline\./);
  assert.doesNotMatch(vm?.note ?? "", /error|failed/i);
});

test("a finished first sync offers its list, and the undo only where the server can do it", () => {
  const done = card({ state: "done", added: 5000, copies: 20, partial: true });
  const [listOnly] = firstSyncCardsModel([done], clock);
  assert.equal(listOnly?.title, "Laptop joined");
  assert.match(listOnly?.line ?? "", /^at least 5,000 files added · 20 kept as two copies/);
  assert.deepEqual(
    listOnly?.buttons.map((b) => b.label),
    ["See the list"],
  );
  const [withUndo] = firstSyncCardsModel([{ ...done, canUndo: true }], clock);
  assert.deepEqual(
    withUndo?.buttons.map((b) => [b.label, b.action.kind, b.action.target]),
    [
      ["See the list", "first-sync-list", "d1"],
      ["Undo this first sync", "first-sync-undo", "d1"],
    ],
  );
});

test("running first syncs come first, then the newest", () => {
  const vms = firstSyncCardsModel(
    [
      card({ device: "old", state: "done", newestAtMs: NOW - 9_000 }),
      card({ device: "new", state: "done", newestAtMs: NOW - 1_000 }),
      card({ device: "run", state: "running" }),
      card({ device: "still", state: "quiet" }),
    ],
    clock,
  );
  assert.deepEqual(
    vms.map((vm) => vm.id),
    ["run", "still", "new", "old"],
  );
});

test("the undo's list says what goes, what stays and why, and waits for the whole list", () => {
  const pages = [
    {
      remove: [
        { path: "work/b.md", kind: "note" as const },
        { path: "a (conflict copy).md", kind: "copy" as const },
      ],
      keep: [],
    },
    {
      remove: [{ path: "work/a.md", kind: "note" as const }],
      keep: [{ path: "work/c.md", kind: "note" as const, why: "changed-since" as const }],
    },
  ];
  const reading = undoListModel("Laptop", "d1", pages.slice(0, 1), true, true);
  assert.equal(reading.lead, UNDO_WORDS.reading);
  assert.equal(reading.confirm?.off, "Wait until the whole list is read.");

  const vm = undoListModel("Laptop", "d1", pages, false, true);
  assert.equal(vm.title, "Undo the first sync of Laptop");
  assert.equal(
    vm.lead,
    "2 files it added and 1 conflict copy it made will go to the recycle bin. You can restore them from there. 1 file stays, because someone changed it since.",
  );
  assert.deepEqual(
    vm.remove.map((row) => row.path),
    ["a (conflict copy).md", "work/a.md", "work/b.md"],
  );
  assert.deepEqual(vm.keep, [{ path: "work/c.md", fate: "Stays: changed by someone since" }]);
  assert.equal(vm.confirm?.label, "Undo: remove 3 files");
  assert.equal(vm.confirm?.style, "danger");
  assert.equal(vm.confirm?.off, null);
  assert.ok(vm.safe.some((line) => /Its own files stay on it/.test(line)));

  const none = undoListModel(null, "d1", [{ remove: [], keep: [] }], false, true);
  assert.equal(none.confirm?.off, "Nothing to undo");
  assert.equal(none.lead, "Nothing that this device added is still unchanged on the server.");

  const listOnly = undoListModel("Laptop", "d1", pages, false, false);
  assert.equal(listOnly.title, "What Laptop added");
  assert.equal(listOnly.confirm, null);
  assert.equal(listOnly.cancel.label, "Close");
});
