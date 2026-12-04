/** Storage, deleted files and their restore, and what a device reported, in words (spec 007). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FAKE_CLOCK } from "@obsidockd/ui/testing";
import {
  DELETED,
  type DeletedFileFacts,
  type DiskFacts,
  deletedRowModel,
  devicesModel,
  diskModel,
  healthModel,
  notRestoredWords,
  type RestoreResultFacts,
  restoreSummary,
  storageModel,
  type VaultStorageFacts,
} from "#src/index.js";
import { fakeDevice, fakeServer } from "../preview/scenes.js";

const GB = 1000 ** 3;
const disk = (free: number, state: DiskFacts["state"]): DiskFacts => ({
  free: free * GB,
  total: 250 * GB,
  stopsAt: 12.5 * GB,
  warnsAt: 25 * GB,
  state,
});

test("the disk: enough, low and full each say the numbers, what is kept, and what to do", () => {
  const ok = diskModel(disk(212, "ok"));
  assert.equal(ok.free, "212 GB free of 250 GB");
  assert.equal(ok.badge.word, "Enough space");
  assert.equal(ok.todo, "Nothing to do.");
  assert.equal(Math.round(ok.usedPercent), 15);

  const low = diskModel(disk(19, "low"));
  assert.equal(low.badge.tone, "attention");
  assert.match(low.what, /getting full: 19 GB free of 250 GB/);
  assert.match(low.safe, /Syncing still works\. When less than 13 GB is free/);
  assert.match(low.safe, /Nothing is removed\./);
  assert.match(low.todo, /larger disk/);
  assert.equal(low.line, "19 GB free of 250 GB. Syncing stops when less than 13 GB is free.");

  const full = diskModel(disk(9.4, "full"));
  assert.equal(full.badge.tone, "stopped");
  assert.match(full.what, /takes no new changes/);
  assert.match(full.safe, /Nothing was removed\. Devices keep the changes they have not sent/);
  assert.match(full.todo, /keeps every version/);
  for (const vm of [ok, low, full]) {
    assert.doesNotMatch(`${vm.what} ${vm.safe} ${vm.todo}`, /NaN|undefined|null/);
  }
});

test("a disk that is nearly full is one of the things that need attention, before it stops", () => {
  const check = (result: "ok" | "attention" | "stopped") =>
    healthModel(fakeServer({ checks: [{ id: "disk-space", result, found: "19 GB free." }] }));
  assert.deepEqual(
    check("ok").needs.map((need) => need.id),
    [],
  );
  const low = check("attention").needs.find((need) => need.id === "disk");
  assert.match(low?.text ?? "", /getting full/);
  assert.match(low?.safe ?? "", /Syncing still works/);
  assert.equal(low?.button.label, "Show storage");
  const full = check("stopped").needs.find((need) => need.id === "disk");
  assert.match(full?.text ?? "", /takes no new changes/);
  assert.match(full?.safe ?? "", /Devices keep the changes/);
  assert.equal(check("stopped").rows[1]?.badge.word, "Stopped");
});

const vault = (name: string, over: Partial<VaultStorageFacts> = {}): VaultStorageFacts => ({
  vault: name,
  files: 1204,
  fileBytes: 310_000_000,
  deletedFiles: 37,
  keptBytes: 1_522_000_000,
  keptForFiles: 310_000_000,
  keptForDeleted: 12_000_000,
  keptForHistory: 1_200_000_000,
  ...over,
});

test("what a vault keeps: three groups and their sum, and all vaults together when there are more", () => {
  const one = storageModel({ vaults: [vault("notes")], disk: null });
  assert.equal(one.disk, null);
  assert.equal(one.all, null);
  assert.deepEqual(
    one.vaults[0]?.rows.map((row) => [row.id, row.value]),
    [
      ["files", "1,204 files, 310 MB"],
      ["history", "1.2 GB"],
      ["deleted", "37 files, 12 MB"],
      ["total", "1.5 GB"],
    ],
  );
  for (const row of one.vaults[0]?.rows ?? []) assert.match(row.help, /^[A-Z].*\.$/);
  const two = storageModel({
    vaults: [vault("notes"), vault("work", { files: 1, deletedFiles: 0 })],
    disk: disk(212, "ok"),
  });
  assert.deepEqual(
    two.all?.map((row) => row.value),
    ["1,205 files, 620 MB", "2.4 GB", "37 files, 24 MB", "3 GB"],
  );
  assert.equal(two.disk?.level, "ok");
  assert.match(two.note, /plain files in the server folder/);
});

const file = (over: Partial<DeletedFileFacts> = {}): DeletedFileFacts => ({
  id: "f1",
  path: "Projects/House/plan.md",
  base: "rev-1",
  deletedAt: FAKE_CLOCK.nowMs - 3 * 60 * 60 * 1000,
  deviceName: "Phone",
  sizeBytes: 4200,
  restorable: true,
  ...over,
});

test("a deleted file says where it was, since when, by whom and how large", () => {
  const row = deletedRowModel(file(), FAKE_CLOCK);
  assert.deepEqual(
    [row.folder, row.name, row.size, row.by],
    ["Projects/House/", "plan.md", "4.2 KB", "Phone"],
  );
  assert.match(row.about, /^Deleted .+ by Phone$/);
  assert.equal(row.off, null);
  const bare = deletedRowModel(
    file({ path: "top.md", deletedAt: null, deviceName: null, sizeBytes: null, restorable: false }),
    FAKE_CLOCK,
  );
  assert.deepEqual([bare.folder, bare.name, bare.size], ["", "top.md", "Size not known"]);
  assert.equal(bare.about, "Deleted at a time that was not recorded by the server");
  assert.equal(bare.off, DELETED.notKept);
  // A delete that no device of the list made says where it came from.
  assert.equal(
    deletedRowModel(file({ deviceName: null, origin: "web" }), FAKE_CLOCK).by,
    "the admin page",
  );
  assert.equal(
    deletedRowModel(file({ deviceName: null, origin: "device" }), FAKE_CLOCK).by,
    "a device that was removed",
  );
  assert.equal(DELETED.count(200, 1340), "200 of 1,340 deleted files shown");
  assert.equal(DELETED.count(1, 1), "1 deleted file");
  assert.equal(DELETED.selected(3, 12_000), "3 files selected, 12 KB");
});

const result = (kind: RestoreResultFacts["kind"], over: Partial<RestoreResultFacts> = {}) =>
  ({ id: "x", path: "a.md", kind, restoredAs: null, reason: null, ...over }) as RestoreResultFacts;

test("the result of a restore counts each group as it is, and names what went elsewhere", () => {
  const all = restoreSummary([result("restored"), result("restored")]);
  assert.equal(all.title, "2 files restored.");
  assert.equal(all.tone, "good");
  assert.deepEqual([all.elsewhere, all.failed], [[], []]);
  assert.match(all.todo, /delete the file again/);

  const moved = restoreSummary([
    result("restored-elsewhere", { path: "plan.md", restoredAs: "plan (2).md" }),
  ]);
  assert.equal(moved.title, "1 file restored.");
  assert.match(moved.what, /came back under another name.*Nothing was written over\./);
  assert.deepEqual(moved.elsewhere, [{ path: "plan.md", restoredAs: "plan (2).md" }]);

  const some = restoreSummary([
    result("restored"),
    result("not-restored", { path: "b.md", reason: "content-unavailable" }),
    result("not-restored", { path: null, reason: "something-new" }),
  ]);
  assert.equal(some.title, "1 of 3 files restored. 2 were not.");
  assert.equal(some.tone, "attention");
  assert.equal(some.badge.word, "Partly restored");
  assert.deepEqual(some.failed, [
    { path: "b.md", why: "Its content is no longer kept." },
    { path: "A file", why: "The server refused, for a reason this page does not know." },
  ]);

  const none = restoreSummary([result("not-restored", { reason: "no-answer" })]);
  assert.equal(none.title, "The file was not restored.");
  assert.equal(none.safe, "Nothing was changed.");
  assert.match(none.failed[0]?.why ?? "", /not known whether it was restored/);
  assert.equal(
    restoreSummary([result("not-restored"), result("not-restored")]).title,
    "None of the 2 files was restored.",
  );
  for (const reason of [
    "not-deleted",
    "unknown-target",
    "not-committed",
    "server-held",
    "job-running",
  ]) {
    assert.match(notRestoredWords(reason), /^[A-Z].*\.$/, reason);
  }
});

test("a device's raw codes are for support alone, and a problem of its own is told in words", () => {
  const report = {
    queueLength: 2,
    blockedCount: 1,
    heldCount: 0,
    missingCount: 3,
    lastErrorCode: "epoch-differs",
    protocolVersion: 1,
    softwareVersion: "0.3.0",
  };
  const [row] = devicesModel(
    fakeServer({ devices: [fakeDevice({ report, lastRejection: "not-authorized" })] }),
  ).rows;
  assert.ok(row !== undefined);
  assert.deepEqual(row.counts, [
    ["Files it can't sync", "1"],
    ["Changes kept on it, not sent", "0"],
    ["Files missing on it", "3"],
  ]);
  const plain = [row.what, row.safe, row.todo, ...row.notes, ...row.counts.flat()].join(" ");
  assert.doesNotMatch(plain, /epoch-differs|not-authorized|protocol/i);
  assert.match(plain, /reported a problem of its own/);
  assert.match(plain, /Last refusal: the server did not accept it/);
  assert.match(plain, /4 items that need attention on it/);
  assert.deepEqual(row.support.map(([, value]) => value).slice(1), [
    "epoch-differs",
    "not-authorized",
    "1",
  ]);
  // The same code twice is one problem, told once.
  const [same] = devicesModel(
    fakeServer({
      devices: [
        fakeDevice({
          report: { ...report, lastErrorCode: "not-authorized" },
          lastRejection: "not-authorized",
        }),
      ],
    }),
  ).rows;
  assert.doesNotMatch(same?.notes.join(" ") ?? "", /problem of its own/);
});
