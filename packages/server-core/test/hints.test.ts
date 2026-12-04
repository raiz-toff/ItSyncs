import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type HoldId,
  type Operation,
  type RevisionId,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { hintEffects } from "#src/operation-pipeline.js";
import type { StepContext } from "#src/pipeline.js";
import { Harness } from "./support/harness.js";
import { diskWatcher, done, journal, owner, webChange } from "./support/lane.js";
import { createOp, E1, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);

test("FR-102: after each committed entry, a hint carries only the vault, epoch and head", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  b.pull();
  const result = a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results[0];
  const hints = h.hints();
  assert.equal(hints.length, 2, "one per device the server has accepted since it started");
  for (const message of hints) {
    assert.ok(message.to === "live-update");
    assert.deepEqual(Object.keys(message.hint).sort(), ["epoch", "head", "kind", "vault"]);
    assert.deepEqual(message.hint, {
      kind: "hint",
      vault: VAULT,
      epoch: E1,
      head: result?.position?.seq,
    });
  }
  assert.deepEqual(
    hints.map((m) => (m.to === "live-update" ? m.connection : null)),
    ["live:device-b", "live:device-a"],
  );
});

test("FR-102: the hint follows the evidence record and precedes the plain file and the result", () => {
  const h = new Harness().start();
  const a = h.device();
  a.pull();
  const mark = h.effects.length;
  a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]);
  const kinds: string[] = h.effects
    .slice(mark)
    .map((e) => (e.kind === "send" ? e.message.to : e.kind));
  const at = (kind: string) => kinds.indexOf(kind);
  assert.ok(at("record-evidence") < at("live-update"));
  assert.ok(at("live-update") < at("apply-plain-file"));
  assert.ok(at("apply-plain-file") < at("connection"));
});

test("FR-102: an outcome with no journal entry sends no hint", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const created = a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results[0];
  b.push([
    editOp(
      opId(2),
      created?.file as FileId,
      created?.revision?.revision as RevisionId,
      h.hold(text("b")),
      1,
    ),
  ]);
  const before = h.hints().length;
  const stale = a.push([
    editOp(
      opId(3),
      created?.file as FileId,
      created?.revision?.revision as RevisionId,
      h.hold(text("a")),
      1,
    ),
  ]).results[0];
  assert.equal(stale?.outcome, "stale");
  assert.equal(h.hints().length, before);
});

test("FR-103: with no live-update route configured, no hint is sent and nothing else changes", () => {
  const ctx = {
    config: { liveUpdateConnection: undefined },
    liveDevices: () => ["device-a"],
  } as unknown as StepContext;
  assert.deepEqual(hintEffects(ctx, VAULT, E1, 5n as never), []);
});

test("FR-122: every committed entry sends a hint to each live device, whatever its origin", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  b.pull();
  const live = 2;
  const heads = () => h.hints().map((m) => (m.to === "live-update" ? m.hint.head : null));
  /** Runs one change and checks one hint per live device for each entry it committed. */
  const hinted = (origin: string, change: () => void) => {
    const entries = journal(h).length;
    const hints = h.hints().length;
    change();
    const added = journal(h).slice(entries);
    assert.ok(added.length > 0, `${origin} commits an entry`);
    assert.equal(h.hints().length - hints, added.length * live, `${origin}: one hint per entry`);
    assert.deepEqual(
      heads().slice(hints),
      added.flatMap((entry) => Array<unknown>(live).fill(entry.seq)),
      `${origin}: each hint names the head the entry made`,
    );
  };
  let file = "" as FileId;
  let first = "" as RevisionId;
  hinted("a device push", () => {
    const result = a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results[0];
    file = result?.file as FileId;
    first = result?.revision?.revision as RevisionId;
  });
  hinted("a web change", () => {
    done(
      webChange(h, { action: "edit", path: "a.md" as VaultPath, base: first, content: text("w") }),
    );
  });
  hinted("a disk-watcher change", () => {
    h.store.userWrite(VAULT, "a.md" as VaultPath, text("disk"));
    diskWatcher(h, "a.md");
  });
  hinted("an owner restore of a revision", () => {
    const seen = journal(h).at(-1)?.revisions[0]?.revisionId as RevisionId;
    done(owner(h, "restore-file", first, seen));
  });
  const hold = "SEhISEhISEhISEhISEhISA" as HoldId;
  const current = journal(h).at(-1)?.revisions[0]?.revisionId as RevisionId;
  h.guard.scriptOperation(opId(9), { kind: "hold", holdId: hold });
  const remove: Operation = {
    operationId: opId(9),
    envelope: null,
    kind: "delete",
    file,
    base: { revision: current, epoch: E1 },
    movedOutOfSyncedSet: false,
  };
  assert.equal(a.push([remove]).results[0]?.outcome, "delete-held");
  hinted("an owner decision on a held delete", () => {
    done(owner(h, "restore-hold", hold));
  });
});
