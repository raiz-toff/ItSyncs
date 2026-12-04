/**
 * FR-136, FR-045, rule 0 (user-choices seed 141): the rules change while a page is applied, and a save of the
 * file a later entry names waits to be recorded under the new rules. The page went on, the entry moved the
 * file with its unrecorded save into a folder the new rules exclude, and the save was never sent.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceEffect } from "#src/index.js";
import {
  A_MD,
  C2,
  C3,
  C9,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  pos,
  Rig,
  serveContents,
  text,
} from "./harness.js";

const ARCHIVE = path("archive");
const IN = path("archive/a.md");
const OTHER = path("notes/o.md");
const NEW = path("notes/z.md");

const isTransfer = (effect: DeviceEffect) => effect.kind === "transfer";

/** A page downloads another file, then moves F1 into archive/. `act` runs during the download. */
function duringPage(
  act: (rig: Rig) => void,
  rules: boolean | "widened" = true,
): { rig: Rig; steps: string[] } {
  const before = rules === "widened" ? [path("daily")] : [];
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: before } } }).ready();
  rig.respondTransfer = serveContents(new Map([["R101", C9]]));
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  const entries = [
    entry({
      seq: 101,
      kind: "create",
      file: fileId("F9"),
      path: OTHER,
      content: C9,
      revision: "R101",
    }),
    entry({ seq: 102, kind: "move", revision: "M1", path: IN, changes: ["path"] }),
  ];
  const response = page(rig.counter(), entries, { start: pos(100), end: pos(102) });
  rig.input({ kind: "response", response }, isTransfer);
  if (rules) {
    rig.capabilities.setRules({ excludedFolders: rules === "widened" ? [] : [ARCHIVE] });
    rig.step({ kind: "selective-sync-changed" });
  }
  act(rig);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  const steps: string[] = [];
  const open = rig.run((effect) => {
    if (effect.kind === "read-capabilities") steps.push("rules");
    if (effect.kind === "vault-list") steps.push("scan");
    if (effect.kind === "vault-apply" && effect.intent.fileId === F1) steps.push("apply");
    return false;
  });
  assert.equal(open, null);
  return { rig, steps };
}

test("user-choices seed 141: a save of the file is recorded before the entry moves it", () => {
  const { rig, steps } = duringPage((r) => r.vault.userSave(A_MD, text(C3)));
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["edit", hashOf(C3)]],
  );
  assert.deepEqual([rig.read(A_MD), rig.read(IN)], [C3, null], "kept until it is acknowledged");
  assert.deepEqual(steps, ["rules"]);
});

test("near miss: a save elsewhere does not hold the page up", () => {
  const { rig, steps } = duringPage((r) => r.vault.userSave(NEW, text(C2)));
  assert.deepEqual(steps, ["apply", "rules"]);
  assert.equal(rig.read(IN) !== null, true);
});

test("near miss: with no change of the rules the save is carried with the file", () => {
  const { rig, steps } = duringPage((r) => r.vault.userSave(A_MD, text(C3)), false);
  assert.deepEqual([rig.read(A_MD), rig.read(IN)], [null, C3]);
  assert.deepEqual(steps, ["apply"]);
});

test("user-choices seed 71: a scan the rules ask for waits for the page and the events that wait", () => {
  const { rig, steps } = duringPage((r) => r.vault.userSave(A_MD, text(C3)), "widened");
  assert.deepEqual(steps, ["rules", "apply", "scan"]);
  assert.equal(rig.read(IN), C3);
});
