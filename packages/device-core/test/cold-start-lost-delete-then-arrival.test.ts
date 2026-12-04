/**
 * Seed 1961 (mixed, 234 actions, device B), owner decision AA (FR-119, FR-136, machine-interface
 * 5.6). A cold-start reconcile binds F1 at `notes/b.md` by hash. While the reconcile runs, the
 * user deletes `notes/b.md`; the delete event waits behind the reconcile and is lost when the
 * device crashes. The device restarts and resumes the reconcile, which lists the vault: the path is
 * empty. The startup scan that would record F1 missing waits until the reconcile has finished, and
 * meanwhile the user moves a folder whose `b.md` lands on `notes/b.md`. Before, nothing recorded
 * that F1's local file was gone, so the arriving file was taken for F1: the user's later move of
 * it was sent as a move of F1 and its delete as a delete of F1 (INV-7 G4 no-provenance, INV-3 G4
 * unrequested-delete).
 *
 * The rule: after a restart, a bound file whose local file the listing does not find is recorded
 * missing before any waiting event can put another file at its path; once missing, a file arriving
 * at that path by a move is not it. The evidence is the listing and the waiting events, never the
 * bytes.
 *
 * Near misses: the file is really there; the delete event survives (the user deletes after the
 * restart, so the event waits through the listing) and is sent as the user's delete; the user saves
 * a new file at the path after the listing, which is a new file.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import { ReconcileServer, served } from "./cold-start-harness.js";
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
  seq,
  serveContents,
  text,
} from "./harness.js";

const Z_MD = path("notes/z.md");
const C_MD = path("notes/c.md");
const DAILY = path("daily");
const DAILY_B = path("daily/b.md");

const inReconcile = (rig: Rig): boolean => rig.state.phase.kind === "cold-start";

/** Answers requests and transfers until `stop` matches the next effect, or nothing is awaited. */
function respondUntil(
  rig: Rig,
  server: ReconcileServer,
  stop: (effect: DeviceEffect) => boolean = () => false,
): DeviceEffect | null {
  rig.respondTransfer = (request) => server.transfer(request, rig);
  for (let guard = 0; guard < 200; guard++) {
    const stopped = rig.run(stop);
    if (stopped !== null) return stopped;
    if (rig.state.awaiting === null || !inReconcile(rig)) return null;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
  }
  throw new Error("the reconcile never settled");
}

/** Hands the vault events of what the user just did to the core, without performing anything. */
function handEvents(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

interface Shape {
  /** The user deletes `notes/b.md` before the crash, and the event is lost with it. */
  readonly lostDelete: boolean;
  /** What the user does once the resumed reconcile has listed the vault. */
  readonly afterListing?: (rig: Rig) => void;
  /** What the user does after the restart, before the resumed reconcile lists the vault. */
  readonly beforeListing?: (rig: Rig) => void;
}

/**
 * F1 at `notes/b.md` and F3 at `notes/a.md` are bound by hash; the reconcile stops before it
 * downloads F2, and the device crashes there. It restarts and resumes the reconcile to the end.
 */
function resumed(shape: Shape): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", B_MD, C1), served("F3", A_MD, C3), served("F2", Z_MD, C2)];
  rig.vault.seedFile(B_MD, text(C1));
  rig.vault.seedFile(A_MD, text(C3));
  rig.vault.seedFile(path("daily/d.md"), text("daily d"));
  rig.boot();
  const download = respondUntil(rig, server, (e) => e.kind === "transfer");
  assert.ok(download !== null, "the reconcile reached its download of F2");
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.ok((rig.bindingOf(F1)?.heldContentSeq ?? 0n) > 0n, "F1 is bound by hash");
  if (shape.lostDelete) {
    rig.vault.userDelete(B_MD);
    handEvents(rig);
    assert.ok(rig.state.events.length > 0, "the delete event waits behind the reconcile");
  }
  rig.crash();
  rig.boot();
  assert.ok(inReconcile(rig), "the reconcile resumes");
  if (shape.beforeListing !== undefined) {
    shape.beforeListing(rig);
    handEvents(rig);
  }
  // The resumed reconcile lists the vault and then hashes what it listed.
  const compare = respondUntil(rig, server, (e) => e.kind === "vault-hash" && inReconcile(rig));
  assert.ok(compare !== null, "the resumed reconcile listed the vault");
  if (shape.afterListing !== undefined) {
    shape.afterListing(rig);
    handEvents(rig);
  }
  respondUntil(rig, server);
  assert.equal(rig.state.phase.kind, "running", "the reconcile finished");
  rig.run();
  rig.answerPulls();
  rig.run();
  return rig;
}

const onF1 = (q: QueueItem): boolean => JSON.stringify(q.target).includes(`"${F1}"`);

/** The user saves a file in `daily` and moves the folder onto `notes`: it lands on `notes/b.md`. */
function folderArrives(rig: Rig): void {
  rig.vault.userSave(DAILY_B, text(C9));
  rig.vault.userRenameFolder(DAILY, path("notes"));
}

test("seed 1961: a bound file whose delete a crash lost is recorded missing when the resumed reconcile lists the vault", () => {
  const rig = resumed({ lostDelete: true, afterListing: folderArrives });
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.path]),
    [[F1, B_MD]],
    "F1's local file is gone, which the device records (FR-119)",
  );
  assert.deepEqual(rig.queue().filter(onF1), [], "nothing is queued against F1");
  assert.equal(rig.read(B_MD), C9, "the arriving file is where the user put it");
  assert.ok(
    rig.queue().some((q) => q.kind === "create" && q.contentHash === hashOf(C9)),
    "the arriving file is a new file (decision AA)",
  );
});

test("seed 1961: the arriving file's later move and delete are never sent as a move or delete of F1", () => {
  const rig = resumed({
    lostDelete: true,
    afterListing: (r) => {
      folderArrives(r);
      r.vault.userSave(B_MD, text(C2));
      r.vault.userRename(B_MD, C_MD);
      r.vault.userDelete(C_MD);
    },
  });
  assert.deepEqual(rig.queue().filter(onF1), [], "no move or delete of F1");
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.path]),
    [[F1, B_MD]],
  );
  assert.equal(rig.bindingOf(F1)?.path, B_MD, "F1 stays bound where it was");
});

test("near miss: the file is really there, so nothing is missing and nothing is queued for it", () => {
  const rig = resumed({
    lostDelete: false,
    afterListing: (r) => r.vault.userRenameFolder(DAILY, path("notes")),
  });
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(rig.queue().filter(onF1), []);
  assert.equal(rig.read(B_MD), C1);
  assert.ok((rig.bindingOf(F1)?.heldContentSeq ?? 0n) > 0n);
});

test("near miss: a delete whose event waits through the listing is the user's delete of F1", () => {
  const rig = resumed({ lostDelete: false, beforeListing: (r) => r.vault.userDelete(B_MD) });
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [["delete", { kind: "file", file: F1 }]],
    "the delete the user made is recorded",
  );
  assert.deepEqual(rig.snapshot().missing, []);
});

test("near miss: a new file the user saves at the path after the listing is a create, not an edit of F1", () => {
  const rig = resumed({
    lostDelete: true,
    afterListing: (r) => r.vault.userSave(B_MD, text(C9)),
  });
  assert.deepEqual(rig.queue().filter(onF1), [], "no edit of F1");
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash, q.target]),
    [["create", hashOf(C9), { kind: "path", path: B_MD }]],
  );
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.path]),
    [[F1, B_MD]],
  );
});

test("near miss, decision F2: a waiting folder rename to a folder that does not hold the path does not keep the missing file from returning", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.evict(A_MD);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  rig.crash();
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.userSave(DAILY_B, text(C9));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot((effect) => effect.kind === "vault-hash");
  rig.vault.userRenameFolder(DAILY, path("archive"));
  handEvents(rig);
  rig.run();
  rig.answerPulls();
  assert.deepEqual(
    rig
      .queue()
      .filter(onF1)
      .map((q) => [q.kind, q.contentHash]),
    [["edit", hashOf(C3)]],
    "the file put there while the device was down is F1 returning",
  );
  assert.deepEqual(rig.snapshot().missing, [], "the file returned");
});

/**
 * The same rule on a pull's route. F1 is recorded missing at `notes/b.md`. While a pulled move
 * of server file X onto that path downloads, the user moves a folder whose `b.md` lands there and
 * then renames it to `notes/c.md`; the events wait. X's write finds the path empty. F1 had no
 * local file there, so the waiting rename moved the file the folder brought, never F1.
 */
test("decision AA: a waiting rename from a missing file's path, where a pulled write then lands, is never a move of the missing file", () => {
  const X = fileId("X1");
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: B_MD }),
    binding({ fileId: X, path: path("x.md"), needsCurrent: true, heldContentSeq: seq(0) }),
  ]);
  rig.vault.seedFile(A_MD, text(C3));
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.path]),
    [[F1, B_MD]],
    "the startup scan records F1 missing",
  );
  const moved = entry({ seq: 101, file: X, path: B_MD, content: C2, changes: ["content", "path"] });
  const stopped = rig.input(
    { kind: "response", response: page(rig.counter(), [moved]) },
    (e) => e.kind === "transfer",
  );
  assert.equal(stopped?.kind, "transfer", "X's download is in flight");
  folderArrives(rig);
  rig.vault.userRename(B_MD, C_MD);
  handEvents(rig);
  rig.run();
  rig.deliverEvents();
  rig.deliverEvents();
  assert.equal(rig.read(B_MD), C2, "X's write found the path empty and landed");
  assert.equal(rig.read(C_MD), C9, "the user's file is where the user put it");
  assert.deepEqual(rig.queue().filter(onF1), [], "no move of F1");
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.path]),
    [[F1, B_MD]],
    "F1 is still missing where it was",
  );
});
