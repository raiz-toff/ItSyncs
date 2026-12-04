/**
 * FR-045, data-model KeptCopy (owner ruling of 2026-12-01; plugin-host-e2e skipped.test.ts). The device
 * holds F1 at notes/a.md. Its rules then exclude notes/, which leaves the file bound (SP-039). Another
 * device deletes the file. The pulled delete removed this device's untouched copy, in a folder the user
 * had told it to leave alone. The copy stays, as when the file is held only as an `excluded` record
 * (`endPulledExclusion`) and as after a reconcile under the rule (seed 3676): it is not sent as a new
 * file when the rules include the folder again, and the user is told once.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry } from "@obsidockd/protocol";
import { A_MD, C1, C9, entry, F1, hashOf, page, path, pos, Rig, text } from "./harness.js";

const NOTES = { excludedFolders: [path("notes")] };

function deliver(rig: Rig, start: number, at: number, entries: PresentedEntry[]): void {
  if (rig.state.awaiting?.kind !== "pull") rig.input({ kind: "timer", purpose: "periodic-pull" });
  const ends = { start: pos(start), end: pos(at), head: pos(at) };
  rig.input({ kind: "response", response: page(rig.counter(), entries, ends) });
}

function setRules(rig: Rig, folders: string[], at = 101): void {
  rig.capabilities.setRules({ excludedFolders: folders.map(path) });
  rig.input({ kind: "selective-sync-changed" });
  rig.deliverEvents();
  rig.answerPulls(pos(at));
}

const gone = (): PresentedEntry =>
  entry({ seq: 101, file: F1, path: A_MD, kind: "delete", changes: [], state: "deleted" });

function pullDelete(rig: Rig): void {
  deliver(rig, 100, 101, [gone()]);
  rig.answerPulls(pos(101));
  rig.deliverEvents();
}

const sent = (rig: Rig): string[] => rig.queue().map((q) => `${q.kind} ${q.contentHash}`);
const removes = (rig: Rig): number =>
  rig.emitted.filter((e) => e.kind === "vault-apply" && e.intent.action === "remove").length;

test("a pulled delete of a file bound in a folder skipped while the device was closed keeps the untouched copy", () => {
  const rig = Rig.synced({ capabilities: { rules: NOTES } });
  rig.boot();
  pullDelete(rig);
  assert.equal(rig.read(A_MD), C1);
  assert.equal(removes(rig), 0);
  assert.deepEqual(rig.snapshot().state.keptCopies, [
    { file: F1, path: A_MD, contentHash: hashOf(C1), told: false },
  ]);
  assert.ok(rig.snapshot().bindings.every((b) => b.fileId !== F1 || b.tombstone === true));
  setRules(rig, []);
  assert.deepEqual(sent(rig), []);
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.notices.filter((code) => code === "kept-copy").length, 1);
});

test("the same for a folder skipped while the device runs, and after a restart", () => {
  const rig = Rig.synced();
  rig.ready();
  setRules(rig, ["notes"], 100);
  pullDelete(rig);
  assert.equal(rig.read(A_MD), C1);
  assert.equal(removes(rig), 0);
  rig.crash();
  rig.boot();
  rig.answerPulls(pos(101));
  setRules(rig, []);
  assert.deepEqual(sent(rig), []);
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.notices.filter((code) => code === "kept-copy").length, 1);
});

test("an edit of the kept copy sends it as the user's new file", () => {
  const rig = Rig.synced({ capabilities: { rules: NOTES } });
  rig.boot();
  pullDelete(rig);
  setRules(rig, []);
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents();
  assert.deepEqual(sent(rig), [`create ${hashOf(C9)}`]);
});

test("near miss: in a folder the rules include, the pulled delete removes the untouched copy as before", () => {
  const rig = Rig.synced();
  rig.ready();
  pullDelete(rig);
  assert.equal(rig.read(A_MD), null);
  assert.equal(removes(rig), 1);
  assert.equal(rig.snapshot().state.keptCopies, undefined);
});

test("near miss: a rule over another folder changes nothing", () => {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [path("archive")] } } });
  rig.boot();
  pullDelete(rig);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.snapshot().state.keptCopies, undefined);
});

test("near miss: what the user saved under the rule stays the user's own and is sent when the rule ends (decision M)", () => {
  const rig = Rig.synced({ capabilities: { rules: NOTES } });
  rig.boot();
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents();
  pullDelete(rig);
  assert.equal(rig.read(A_MD), C9);
  setRules(rig, []);
  assert.deepEqual(sent(rig), [`create ${hashOf(C9)}`]);
});
