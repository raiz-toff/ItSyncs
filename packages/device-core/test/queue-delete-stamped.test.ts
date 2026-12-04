/**
 * A user's delete is the delete of the file its event was stamped with as it arrived (FR-045,
 * FR-130, FR-136; data-model 3.11; seeds 4812, 260, 3012). What the device has bound at the path when
 * the event is at last recorded is not asked: the waiting events and the device's own writes may have
 * put another file there. The disk keeps its veto, and where the map does not say the rows decide.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, LocalId, VaultPath } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import type { PendingEvent } from "#src/state.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  C9,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  serveContents,
  text,
} from "./harness.js";

const X = fileId("X1");
const C_MD = path("daily/c.md");
const DAILY_B = path("daily/b.md");
const Z_MD = path("z.md");

/** The events due reach the core, and nothing the core then asks of the vault is answered yet. */
function arrive(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

function deletes(rig: Rig): unknown[] {
  return rig
    .queue()
    .filter((q) => q.kind === "delete")
    .map((q) => (q.target.kind === "file" ? q.target.file : q.target));
}

const missing = (rig: Rig): FileId[] => rig.snapshot().missing.map((m) => m.fileId);

const isDownload = (effect: DeviceEffect): boolean => effect.kind === "transfer";

/**
 * Server file X is being downloaded for notes/b.md. Meanwhile the user's events arrive, and `keep`
 * says which of them still wait when the device writes X at the path.
 */
function writtenBehind(user: (rig: Rig) => void, keep: (event: PendingEvent) => boolean): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  const created = entry({ seq: 101, file: X, path: B_MD, content: C2, kind: "create" });
  const download = rig.input(
    { kind: "response", response: page(rig.counter(), [created]) },
    isDownload,
  );
  assert.ok(download !== null, "X is downloading");
  user(rig);
  arrive(rig);
  rig.state = { ...rig.state, events: rig.state.events.filter(keep) };
  rig.run();
  rig.deliverEvents();
  rig.run();
  return rig;
}

// Seed 4812.

test("seed 4812: the delete of a file saved where the user's file had been is not the delete of that file", () => {
  // F1 went on to daily/c.md; the rename that says so was dropped meanwhile, as a reconcile does.
  const rig = writtenBehind(
    (r) => {
      r.vault.userRename(A_MD, B_MD);
      r.vault.userRename(B_MD, C_MD);
      r.vault.userSave(B_MD, text(C9));
      r.vault.userDelete(B_MD);
    },
    (event) => event.kind !== "rename" || event.toPath !== C_MD,
  );
  assert.equal(rig.read(C_MD), C1, "F1's file stands where the user put it");
  assert.equal(rig.read(B_MD), C2, "X was written at the empty path");
  assert.deepEqual(deletes(rig), [], "the user deleted a file the device never recorded");
});

test("near miss (seed 599): the delete of the user's file itself, at a path the device wrote since, is its delete", () => {
  const rig = writtenBehind(
    (r) => {
      r.vault.userRename(A_MD, B_MD);
      r.vault.userDelete(B_MD);
    },
    () => true,
  );
  assert.equal(rig.read(B_MD), C2);
  assert.deepEqual(deletes(rig), [F1]);
});

test("near miss: with the rename waiting too, the file the user moved on is moved and not deleted", () => {
  const rig = writtenBehind(
    (r) => {
      r.vault.userRename(A_MD, B_MD);
      r.vault.userRename(B_MD, C_MD);
      r.vault.userSave(B_MD, text(C9));
      r.vault.userDelete(B_MD);
    },
    () => true,
  );
  assert.deepEqual(deletes(rig), []);
  assert.equal(rig.bindingOf(F1)?.path, C_MD);
});

// Seed 260.

/** F1 at daily/b.md and F2 at notes/b.md, offline; `user` acts while nothing is recorded. */
function offline(user: (rig: Rig) => void): Rig {
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: DAILY_B })]);
  rig.vault.seedFile(DAILY_B, text(C1));
  rig.ready();
  rig.input({ kind: "connection-lost" });
  user(rig);
  arrive(rig);
  rig.run();
  rig.deliverEvents();
  rig.run();
  return rig;
}

test("seed 260: a delete, then a folder rename that brings a file the device never recorded to the path, is the user's delete", () => {
  const rig = offline((r) => {
    r.vault.userSave(path("notes/b.md"), text(C9));
    r.vault.userDelete(DAILY_B);
    r.vault.userRenameFolder(path("notes"), path("daily"));
  });
  assert.equal(rig.read(DAILY_B), C9);
  assert.deepEqual(deletes(rig), [F1]);
  const created = rig.queue().filter((q) => q.kind === "create");
  assert.equal(created.length, 1, "the file that came with the folder is its own");
});

test("near miss (decision BH): a delete and a save at the path that still stands is that file saved again", () => {
  const rig = offline((r) => {
    r.vault.userDelete(DAILY_B);
    r.vault.userSave(DAILY_B, text(C9));
  });
  assert.deepEqual(deletes(rig), []);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [["edit", { kind: "file", file: F1 }]],
  );
});

test("seed 3012 (decision BH): a file saved again and deleted no longer stands, so the first delete is the user's", () => {
  const rig = offline((r) => {
    r.vault.userDelete(DAILY_B);
    r.vault.userSave(DAILY_B, text(C9));
    r.vault.userDelete(DAILY_B);
    r.vault.userSave(DAILY_B, text(C3));
  });
  assert.deepEqual(deletes(rig), [F1]);
  assert.equal(rig.queue().filter((q) => q.kind === "create").length, 1);
  assert.equal(rig.read(DAILY_B), C3);
});

test("near miss: a folder rename that brings nothing to the path leaves a file saved again there the same file", () => {
  const rig = offline((r) => {
    r.vault.userSave(path("notes/q.md"), text(C9));
    r.vault.userDelete(DAILY_B);
    r.vault.userSave(DAILY_B, text(C3));
    r.vault.userRename(path("notes/q.md"), path("notes/r.md"));
  });
  assert.deepEqual(deletes(rig), []);
});

// Where the stamp names nothing, or is not to be relied on.

/** A map that has lost F1: the device has it at notes/a.md and the map knows nothing there. */
function forgotten(): Rig {
  const rig = Rig.synced().ready();
  const { shadow } = rig.state;
  assert.ok(shadow !== undefined);
  const seen = { ...shadow.seen, at: new Map(), where: new Map() };
  rig.state = { ...rig.state, shadow: { ...shadow, seen } };
  return rig;
}

test("FR-045, FR-119: a delete event whose stamp names no file queues no delete, and the file is found gone", () => {
  const rig = forgotten();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(deletes(rig), []);
  assert.deepEqual(missing(rig), [F1]);
});

test("near miss: a delete event whose stamp names no file, with the file at its path, changes nothing", () => {
  const rig = forgotten();
  const before = rig.snapshot().queue;
  rig.step({ kind: "vault-event", event: { kind: "delete", path: A_MD, modifiedMs: 1 } as never });
  rig.run();
  assert.deepEqual(rig.snapshot().queue, before);
  assert.deepEqual(missing(rig), []);
});

test("near miss: a file of that path standing elsewhere by the map is not reported gone", () => {
  const rig = forgotten();
  const { shadow } = rig.state;
  const local = rig.bindingOf(F1)?.local as LocalId;
  assert.ok(shadow !== undefined);
  const seen = {
    ...shadow.seen,
    at: new Map<VaultPath, LocalId>([[Z_MD, local]]),
    where: new Map<LocalId, VaultPath>([[local, Z_MD]]),
  };
  rig.state = { ...rig.state, shadow: { ...shadow, seen } };
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(deletes(rig), []);
  assert.deepEqual(missing(rig), []);
});

test("rule 31: a delete received after a restart and before its first listing is decided by the rows", () => {
  const rig = Rig.synced().ready();
  rig.crash();
  const listing = rig.boot((effect) => effect.kind === "vault-list");
  assert.ok(listing !== null);
  const { shadow } = rig.state;
  assert.ok(shadow !== undefined);
  // The map is as the rows were, which the stop may have made wrong.
  const seen = { ...shadow.seen, at: new Map(), where: new Map() };
  rig.state = { ...rig.state, shadow: { ...shadow, seen } };
  rig.vault.userDelete(A_MD);
  arrive(rig);
  const [event] = rig.state.events;
  assert.equal(event?.mark?.gap, true);
  // The event is decided as the rows say, though its stamp names nothing.
  rig.open = null;
  rig.step({ kind: "effect-result", id: listing.id, result: rig.perform(listing) });
  rig.run();
  assert.deepEqual([deletes(rig), missing(rig)], [[F1], []]);
});

test("a file known only by what may be a late echo leaves the delete to the rows, and the delete is sent (seed 3772)", () => {
  const rig = writtenBehind(
    () => {},
    () => true,
  );
  // The user deletes X, whose own write's echo has not come, moves the folder away and saves a file.
  rig.vault.holdEchoes();
  rig.input({ kind: "connection-lost" });
  rig.vault.userDelete(B_MD);
  rig.vault.userRenameFolder(path("notes"), path("old"));
  rig.vault.userSave(B_MD, text(C9));
  arrive(rig);
  const { shadow } = rig.state;
  assert.ok(shadow !== undefined);
  rig.state = {
    ...rig.state,
    shadow: {
      ...shadow,
      seen: { ...shadow.seen, suspect: new Set([shadow.seen.at.get(B_MD) as LocalId]) },
    },
  };
  rig.run();
  assert.deepEqual(deletes(rig), [X]);
});

// Several deletes kept for one open step.

test("FR-144: of two deletes kept for an open step, each is the delete of the file it names", () => {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  const created = entry({ seq: 101, file: X, path: B_MD, content: C2, kind: "create" });
  const apply = rig.input(
    { kind: "response", response: page(rig.counter(), [created]) },
    (effect) => effect.kind === "vault-apply",
  );
  assert.ok(apply !== null && apply.kind === "vault-apply");
  rig.vault.failNextApply(apply.intent.intentId);
  rig.run();
  // The user's file, then a new one, pass through the path while the failed write waits.
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  rig.vault.userSave(B_MD, text(C9));
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  assert.deepEqual(rig.state.kept, [B_MD]);
  assert.equal(rig.state.keptMarks?.length, 2);
  rig.input({ kind: "timer", purpose: "retry" });
  rig.run();
  rig.deliverEvents();
  rig.run();
  assert.equal(rig.read(B_MD), C2);
  assert.deepEqual(deletes(rig), [F1]);
  assert.deepEqual(rig.state.keptMarks, []);
});

// A file the rows record as gone already.

/** The rules exclude notes/, read before anything else is done. */
function excludedNotes(user: (rig: Rig) => void): Rig {
  const rig = new Rig();
  rig.seed([]);
  rig.ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(Z_MD, text(C9));
  rig.deliverEvents();
  rig.capabilities.setRules({ excludedFolders: [path("notes")] });
  rig.input({ kind: "selective-sync-changed" });
  user(rig);
  return rig;
}

test("decision AC (seed 3010): the delete of a file moved out of the synced set changes nothing of its create", () => {
  const rig = excludedNotes((r) => {
    r.vault.userRename(Z_MD, A_MD);
    r.deliverEvents();
  });
  const before = rig.queue();
  assert.deepEqual(
    before.map((q) => q.kind),
    ["create", "delete"],
  );
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), before);
});

test("near miss (decision X): a create deleted under an exclusion is recorded absent", () => {
  const rig = excludedNotes(() => {});
  assert.deepEqual(
    rig.queue().map((q) => q.foundAbsent === true),
    [false],
  );
  rig.capabilities.setRules({ excludedFolders: [path("notes"), path("z.md")] });
  rig.input({ kind: "selective-sync-changed" });
  rig.vault.userDelete(Z_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.foundAbsent === true]),
    [["create", true]],
  );
});

// A file a row was made from.

/** F1, edited, is renamed from a.md to b.md in notes/ offline, while `excluded` are the rules. */
function renamedUnder(excluded: readonly VaultPath[], after: typeof C3 | null = C3): Rig {
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: A_MD })]);
  rig.vault.seedFile(A_MD, text(C1));
  rig.ready();
  rig.input({ kind: "connection-lost" });
  // A queued edit keeps the file bound under the exclusion (FR-042).
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.capabilities.setRules({ excludedFolders: excluded });
  rig.input({ kind: "selective-sync-changed" });
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  if (after === null) return rig;
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" });
  rig.vault.userSave(B_MD, text(after));
  rig.deliverEvents();
  rig.run();
  return rig;
}

test("seed 5839: a new file recorded of a missing file's bytes has its local file, and its delete is recorded", () => {
  const rig = renamedUnder([path("notes")]);
  assert.deepEqual(missing(rig), [F1], "a move inside an excluded folder is not recorded");
  const [create] = rig.queue().filter((q) => q.kind === "create");
  assert.ok(create !== undefined);
  assert.equal(rig.state.shadow?.seen.at.get(B_MD), create.local);
  assert.equal(rig.bindingOf(F1)?.local, null, "the missing file has it no more");
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  assert.deepEqual(deletes(rig), [{ kind: "queued", operationId: create.operationId }]);
  assert.deepEqual(missing(rig), [F1]);
});

test("near miss: a file whose move is recorded keeps its local file, and the delete is its own", () => {
  const rig = renamedUnder([]);
  const local = rig.bindingOf(F1)?.local;
  assert.deepEqual(missing(rig), []);
  assert.equal(rig.state.shadow?.seen.at.get(B_MD), local);
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  assert.deepEqual(deletes(rig), [F1]);
});

test("near miss: a missing file no row was made from keeps its local file", () => {
  const rig = renamedUnder([path("notes")], null);
  assert.deepEqual(missing(rig), [F1]);
  assert.notEqual(rig.bindingOf(F1)?.local, null);
});

/** F1 was deleted and a file saved in its place, offline; `rows` change before either is recorded. */
function savedAgain(named: boolean): Rig {
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: DAILY_B })]);
  rig.vault.seedFile(DAILY_B, text(C1));
  rig.ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userDelete(DAILY_B);
  rig.vault.userSave(DAILY_B, text(C9));
  // The first event's check is asked for, and its answer waits.
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  const { store, shadow } = rig.state;
  assert.ok(store !== null && shadow !== undefined);
  const local = shadow.seen.at.get(DAILY_B) as LocalId;
  if (named) {
    // A reconcile offered the save and the server committed it as a file of its own.
    const own = binding({ fileId: X, path: DAILY_B, baseHash: hashOf(C9), local });
    rig.state = { ...rig.state, store: { ...store, bindings: [...store.bindings, own] } };
  }
  rig.run();
  return rig;
}

test("seed 5813: a save the rows have as a file of its own does not resume the deleted file, whose delete is sent", () => {
  const rig = savedAgain(true);
  assert.deepEqual(deletes(rig), [F1]);
  const { shadow, store } = rig.state;
  const own = store?.bindings.find((b) => b.fileId === X);
  assert.equal(shadow?.seen.at.get(DAILY_B), own?.local);
});

test("near miss (decision BH): a save no row names is the deleted file saved again", () => {
  const rig = savedAgain(false);
  assert.deepEqual(deletes(rig), []);
});
