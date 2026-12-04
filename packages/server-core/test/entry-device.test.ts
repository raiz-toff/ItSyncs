/** The device of a stored entry (data-model 2.6): who made it, and nothing decided or served by it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type HoldId,
  type Operation,
  type OperationId,
  type OperationResult,
  type RevisionId,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { genesis, nextCheck } from "#src/journal/index.js";
import type { JournalEntry } from "#src/ports/index.js";
import { Harness } from "./support/harness.js";
import { diskWatcher, done, fileOf, holdOf, journal, owner, webChange } from "./support/lane.js";
import { createOp, E1, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const A = "a.md" as VaultPath;
const HOLD = "SEhISEhISEhISEhISEhISA" as HoldId;

function only(results: readonly OperationResult[]): OperationResult {
  assert.equal(results.length, 1);
  return results[0] as OperationResult;
}

function deleteOp(id: OperationId, file: FileId, base: RevisionId): Operation {
  return {
    operationId: id,
    envelope: null,
    kind: "delete",
    file,
    base: { revision: base, epoch: E1 },
    movedOutOfSyncedSet: false,
  };
}

const last = (h: Harness): JournalEntry => h.store.entryRecords(VAULT).at(-1) as JournalEntry;

/** `a.md` created by device A. */
function created() {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const result = only(a.push([createOp(opId(1), A, h.hold(text("one")), 3)]).results);
  return { h, a, b, file: result.file as FileId, first: result.revision?.revision as RevisionId };
}

test("data-model 2.6: each pushed entry names the device that pushed it", () => {
  const { h, b, file, first } = created();
  assert.equal(last(h).device, "device-a");
  const edit = only(b.push([editOp(opId(2), file, first, h.hold(text("two")), 3)]).results);
  assert.equal(last(h).device, "device-b");
  const second = edit.revision?.revision as RevisionId;
  // A delete gone stale leaves a conflict note, made by the device that asked for the delete.
  assert.equal(only(b.push([deleteOp(opId(3), file, first)]).results).outcome, "delete-stale");
  assert.equal(last(h).kind, "conflict-note");
  assert.equal(last(h).device, "device-b");
  assert.equal(only(b.push([deleteOp(opId(4), file, second)]).results).outcome, "committed");
  assert.equal(last(h).kind, "delete");
  assert.equal(last(h).device, "device-b");
});

test("data-model 2.6: an accepted hold's entry names the device whose delete was held", () => {
  const { h, b, file, first } = created();
  h.guard.scriptOperation(opId(2), { kind: "hold", holdId: HOLD });
  assert.equal(only(b.push([deleteOp(opId(2), file, first)]).results).outcome, "delete-held");
  done(owner(h, "accept-hold", HOLD));
  assert.equal(holdOf(h, HOLD)?.state, "accepted");
  assert.equal(last(h).kind, "delete");
  assert.equal(last(h).device, "device-b");
});

test("data-model 2.6: so does the conflict note of an accepted hold that went stale", () => {
  const { h, a, b, file, first } = created();
  h.guard.scriptOperation(opId(2), { kind: "hold", holdId: HOLD });
  only(b.push([deleteOp(opId(2), file, first)]).results);
  only(a.push([editOp(opId(3), file, first, h.hold(text("two")), 3)]).results);
  done(owner(h, "accept-hold", HOLD));
  assert.equal(holdOf(h, HOLD)?.state, "accepted-stale");
  assert.equal(last(h).kind, "conflict-note");
  assert.equal(last(h).device, "device-b");
});

test("data-model 2.6: near miss: a delete the web asked for and the guard held names no device", () => {
  const { h, first } = created();
  h.before("consult-guard", (effect) => {
    assert.ok(effect.kind === "consult-guard");
    h.guard.scriptOperation(effect.request.operationId, { kind: "hold", holdId: HOLD });
  });
  done(webChange(h, { action: "delete", path: A, base: first }));
  assert.equal(holdOf(h, HOLD)?.state, "pending");
  done(owner(h, "accept-hold", HOLD));
  assert.equal(last(h).kind, "delete");
  assert.equal(last(h).device, null);
});

test("data-model 2.6: near miss: the disk, the web, the API, a restore and a restored hold name none", () => {
  const { h, b, file, first } = created();
  h.store.userWrite(VAULT, A, text("disk"));
  diskWatcher(h, A);
  assert.equal(last(h).kind, "server-disk");
  assert.equal(last(h).device, null);
  for (const from of ["web", "api"] as const) {
    const base = fileOf(h, file)?.latestRevision as RevisionId;
    done(webChange(h, { action: "edit", path: A, base, content: text(from), origin: from }));
    assert.equal(last(h).kind, "edit");
    assert.equal(last(h).device, null, from);
  }
  done(owner(h, "restore-file", first, fileOf(h, file)?.latestRevision));
  assert.equal(last(h).kind, "restore");
  assert.equal(last(h).device, null);
  h.guard.scriptOperation(opId(2), { kind: "hold", holdId: HOLD });
  const base = fileOf(h, file)?.latestRevision as RevisionId;
  only(b.push([deleteOp(opId(2), file, base)]).results);
  done(owner(h, "restore-hold", HOLD));
  assert.equal(last(h).kind, "hold-resolved");
  assert.equal(last(h).device, null);
});

test("data-model 2.6: the device is in no served entry and in no history check", () => {
  const { h, b, file, first } = created();
  only(b.push([editOp(opId(2), file, first, h.hold(text("two")), 3)]).results);
  assert.deepEqual(
    h.store.entryRecords(VAULT).map((entry) => entry.device),
    ["device-a", "device-b"],
  );
  let check = genesis(VAULT);
  for (const served of journal(h)) {
    assert.equal(Object.hasOwn(served, "device"), false, "a served entry has no device");
    check = nextCheck(check, served);
  }
  const vault = h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT);
  assert.equal(vault?.headCheck, check, "the chain is of served entries");
});
