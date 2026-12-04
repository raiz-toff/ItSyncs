import assert from "node:assert/strict";
import test from "node:test";
import type { ColdStartId, TransferRequest } from "@obsidockd/protocol";
import { ReconcileServer, served } from "./cold-start-harness.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  C9,
  E2,
  fileId,
  hashOf,
  path,
  pos,
  Rig,
  rejection,
  text,
} from "./harness.js";

const X_MD = path("notes/x.md");
const Y_MD = path("notes/y.md");

function threeFiles(server: ReconcileServer): void {
  server.files = [
    served("F1", "notes/a.md", C1),
    served("F2", "notes/x.md", C2),
    served("F3", "notes/y.md", C3),
  ];
}

/** Every vault change the device made, so a test can prove nothing was removed (FR-070). */
function removals(rig: Rig): number {
  return rig.emitted.filter(
    (e) => e.kind === "vault-apply" && (e.intent.action === "remove" || e.intent.action === "move"),
  ).length;
}

test("SP-126, FR-070: an empty device with lost state downloads every manifest file and deletes nothing", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  threeFiles(server);
  server.pageSize = 2;
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.read(X_MD), C2);
  assert.equal(rig.read(Y_MD), C3);
  assert.equal(server.offers.length, 0, "nothing to offer");
  assert.equal(removals(rig), 0);
  assert.deepEqual(
    server.requests.map((r) => r.kind),
    ["cold-start-begin", "manifest", "manifest"],
  );
  for (const file of ["F1", "F2", "F3"]) {
    const bound = rig.bindingOf(fileId(file));
    assert.equal(bound?.needsCurrent, false, file);
  }
});

test("SP-128, FR-066: a local file holding the manifest content is bound with no transfer", () => {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C1));
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1")];
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.transfers.length, 0, "no transfer");
  assert.equal(server.offers.length, 0, "no offer, so no revision");
  const bound = rig.bindingOf(fileId("F1"));
  assert.equal(bound?.baseHash, hashOf(C1));
  assert.equal(bound?.needsCurrent, false);
  assert.equal(bound?.base.revision, "R1");
});

test("SP-127, FR-070: local files the server lacks are offered and become new files, unchanged locally", () => {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C1));
  rig.vault.seedFile(X_MD, text(C2));
  const server = new ReconcileServer();
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  // Each offer is sent again with the same operation ID once its content is uploaded (FR-025).
  const distinct = new Map(server.offers.map((o) => [o.operationId, o]));
  assert.deepEqual(
    [...distinct.values()].map((o) => [o.path, o.fromQueuedOperation]),
    [
      [A_MD, false],
      [X_MD, false],
    ],
  );
  assert.equal(server.uploads.length, 2);
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.read(X_MD), C2);
  assert.equal(server.files.length, 2);
  const bound = rig.snapshot().bindings.map((b) => [b.path, b.needsCurrent]);
  assert.deepEqual(bound, [
    [A_MD, false],
    [X_MD, false],
  ]);
});

test("FR-066: a local file at an ancestor path is kept and the manifest file gets a blocked item", () => {
  const rig = new Rig();
  rig.vault.seedFile(path("notes"), text(C3));
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1)];
  server.decide = (offer) => ({
    operationId: offer.operationId,
    outcome: "path-collision",
    collidingPaths: [A_MD],
  });
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.read(path("notes")), C3, "the local file stays");
  const blocked = rig.snapshot().blocked.find((b) => b.fileId === fileId("F1"));
  assert.equal(blocked?.reason, "local-obstacle");
  assert.equal(
    rig.bindingOf(fileId("F1"))?.needsCurrent,
    true,
    "the marking outlives the reconcile",
  );
});

test("FR-066, FR-049: unrepresentable, excluded and oversized files get quarantine, exclusion and placeholder", () => {
  const rig = new Rig({
    capabilities: {
      unrepresentable: [path("notes/q.md")],
      maxFileSize: 20,
      rules: { excludedFolders: [path("skip")] },
    },
  });
  const server = new ReconcileServer();
  server.files = [
    served("FQ", "notes/q.md", C1),
    served("FS", "skip/s.md", C1),
    served("FB", "notes/big.md", "a file far larger than twenty bytes"),
  ];
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  const kinds = Object.fromEntries(rig.snapshot().exclusions.map((e) => [e.fileId, e.kind]));
  assert.deepEqual(kinds, { FQ: "quarantine", FS: "excluded", FB: "placeholder" });
  assert.equal(rig.transfers.length, 0);
});

test("SP-149, C3: a crash between manifest pages continues from the next unread page", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  threeFiles(server);
  server.pageSize = 2;
  rig.boot();
  // The first page is answered and recorded, and the device crashes before the second.
  server.drive(rig, () => server.requests.filter((r) => r.kind === "manifest").length === 1);
  const progress = rig.snapshot().state.coldStart;
  assert.equal(progress?.manifestPage, "2");
  assert.equal(rig.snapshot().bindings.length, 2);
  rig.crash();
  rig.boot();
  // Begin again with the same ID, which the server answers from its record (SP-125), then the
  // manifest from the page after the last one recorded.
  const again = rig.lastSent();
  assert.ok(again.kind === "cold-start-begin");
  assert.equal(again.coldStartId, progress?.coldStartId);
  rig.input({ kind: "response", response: server.respond(again) });
  const next = rig.lastSent();
  assert.ok(next.kind === "manifest");
  assert.equal(next.pageToken, "2");
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.read(Y_MD), C3);
});

test("SP-147, FR-075: a page under another epoch starts the reconcile again and keeps local files", () => {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C2));
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/x.md", C1)];
  rig.boot();
  server.drive(rig, () => rig.lastSent().kind === "manifest");
  const firstId = server.begins[0]?.coldStartId;
  server.epoch = E2;
  server.snapshot = pos(120, "c120", E2);
  server.head = server.snapshot;
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(server.begins.length, 2, "begin again");
  assert.notEqual(server.begins[1]?.coldStartId, firstId);
  assert.equal(rig.read(A_MD), C2, "every local file is kept");
  assert.equal(rig.snapshot().state.epoch?.epoch, E2);
});

test("FR-121: snapshot-expired reads the manifest again from its first page, keeping local files", () => {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C1));
  const server = new ReconcileServer();
  threeFiles(server);
  server.pageSize = 2;
  let expired = false;
  server.override = (request) => {
    if (request.kind !== "manifest" || request.pageToken === null || expired) return null;
    expired = true;
    return {
      kind: "snapshot-expired",
      version: 1,
      epoch: server.epoch,
      signedEpoch: null,
      requestCounter: request.nonce.counter,
    };
  };
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  const tokens = server.requests.flatMap((r) => (r.kind === "manifest" ? [r.pageToken] : []));
  assert.deepEqual(tokens, [null, "2", null, "2"]);
  assert.equal(server.begins.length, 1, "no new begin");
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.read(Y_MD), C3);
});

test("FR-071: a path that changes before a download is written is not overwritten and is offered", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1)];
  server.decide = (offer) => server.conflictCopy(offer, fileId("F1"));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  rig.input({ kind: "response", response: server.respond(rig.lastSent()) });
  // The manifest is answered, and the user writes the file just before the download is written.
  rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
  assert.equal(rig.run((e) => e.kind === "vault-apply")?.kind, "vault-apply");
  rig.vault.userSave(A_MD, text(C2));
  rig.run();
  server.drive(rig, () => rig.state.phase.kind === "running");
  const offered = server.offers.map((o) => o.content.hash);
  assert.ok(offered.includes(hashOf(C2)), "the user's content is offered");
  assert.equal(rig.read(A_MD), C1, "after its copy exists, the path takes the server's content");
});

/**
 * A server whose epoch changes at the first transfer of this kind: that transfer, and any other
 * naming the abandoned cold-start ID, is refused with `epoch-mismatch`, as Table R check 4 does
 * once the ID's record is gone (FR-095).
 */
function epochChangesAt(server: ReconcileServer, kind: TransferRequest["kind"]): string[] {
  const refused: string[] = [];
  const transfer = server.transfer.bind(server);
  let abandoned: ColdStartId | null = null;
  server.transfer = (request, rig) => {
    if (abandoned === null && request.kind === kind) {
      abandoned = request.coldStartId;
      server.epoch = E2;
      server.snapshot = pos(120, "c120", E2);
      server.head = server.snapshot;
    }
    if (abandoned !== null && request.coldStartId === abandoned) {
      refused.push(request.kind);
      return { ...rejection(null, "epoch-mismatch"), epoch: E2 };
    }
    return transfer(request, rig);
  };
  return refused;
}

test("FR-095, FR-075: an upload refused under another epoch starts the reconcile again rather than retrying for ever", () => {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C1));
  const server = new ReconcileServer();
  const refused = epochChangesAt(server, "upload-status");
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.deepEqual(refused, ["upload-status"], "the refused upload is not sent again");
  assert.equal(server.begins.length, 2, "begin again");
  assert.notEqual(server.begins[1]?.coldStartId, server.begins[0]?.coldStartId);
  assert.deepEqual(server.uploads, [hashOf(C1)], "the content is uploaded under the new ID");
  assert.equal(rig.read(A_MD), C1, "the local file is kept");
  assert.equal(rig.snapshot().state.epoch?.epoch, E2);
});

test("FR-095, FR-075: a download refused under another epoch starts the reconcile again rather than pausing for ever", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1)];
  const refused = epochChangesAt(server, "download");
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.deepEqual(refused, ["download"], "the refused download is not sent again");
  assert.equal(server.begins.length, 2, "begin again");
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.snapshot().state.epoch?.epoch, E2);
});

test("FR-095: a transfer refused with sync-unavailable pauses the reconcile in place, with no new begin", () => {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C1));
  const server = new ReconcileServer();
  const transfer = server.transfer.bind(server);
  let held = true;
  server.transfer = (request, r) =>
    held && request.kind === "upload-status"
      ? rejection(null, "sync-unavailable")
      : transfer(request, r);
  rig.boot();
  server.drive(rig);
  assert.equal(rig.state.phase.kind, "cold-start", "the reconcile waits");
  assert.ok(rig.timers.includes("retry"));
  held = false;
  rig.input({ kind: "timer", purpose: "retry" });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.state.phase.kind, "running");
  assert.equal(server.begins.length, 1, "no new begin");
  assert.deepEqual(server.uploads, [hashOf(C1)]);
});

/**
 * Seed 43 at 222 actions: during a reconcile the user saves a new `notes/a.md` and renames it to
 * `notes/b.md`; both events wait (section 5.6). The download of the server's F1 then finds
 * `notes/a.md` absent and writes it there. The waiting rename moved the user's own file, never F1,
 * so it is no move of F1: F1 stays bound at `notes/a.md` and the renamed file is a new file.
 */
test("FR-136, FR-071: a rename waiting from before a download is never a move of the downloaded file", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1)];
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  rig.input({ kind: "response", response: server.respond(rig.lastSent()) });
  // The manifest is answered. Just before the download's path is checked, the user saves a new
  // file there and renames it away.
  rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
  const check = rig.run((e) => e.kind === "vault-hash" && e.path === A_MD);
  assert.equal(check?.kind, "vault-hash");
  rig.vault.userSave(A_MD, text(C2));
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  server.drive(rig, () => rig.state.phase.kind === "running");
  rig.run();
  assert.equal(rig.read(A_MD), C1, "the server's file is downloaded where the path was empty");
  assert.equal(rig.read(B_MD), C2, "the user's renamed file stays where the user put it");
  assert.equal(rig.bindingOf(fileId("F1"))?.path, A_MD);
  assert.ok(
    rig.queue().every((q) => q.kind !== "move" && q.kind !== "folder-move"),
    `no move is queued: ${rig.queue().map((q) => q.kind)}`,
  );
});

/**
 * Seed 28 at 221 actions: the device queued a create of `notes/q.md` and the user deleted it; a
 * rejection starts a reconcile, which freezes the create's content as an offer (FR-068). During the
 * reconcile the user saves a new `notes/q.md` and renames it to `notes/r.md`. The server's F2 at
 * `notes/q.md` is then downloaded there. The frozen create holds no path, so the waiting rename is
 * still no move of F2.
 */
test("FR-136, FR-068: a create frozen by the reconcile does not keep a waiting rename on the downloaded file", () => {
  const Q_MD = path("notes/q.md");
  const R_MD = path("notes/r.md");
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1"), served("F2", "notes/q.md", C3)];
  server.decide = (offer) => server.conflictCopy(offer, fileId("F2"));
  rig.vault.userSave(Q_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(Q_MD);
  rig.deliverEvents();
  assert.ok(rig.queue().some((q) => q.kind === "create"));
  rig.respondTransfer = (request) => server.transfer(request, rig);
  rig.input(
    { kind: "response", response: rejection(rig.counter(), "epoch-mismatch") },
    (e) => e.kind === "vault-hash" && e.path === Q_MD,
  );
  for (let i = 0; i < 20 && rig.open?.kind !== "vault-hash"; i++) {
    const request = rig.lastSent();
    rig.input(
      { kind: "response", response: server.respond(request) },
      (e) => e.kind === "vault-hash" && e.path === Q_MD,
    );
  }
  assert.equal(rig.open?.kind, "vault-hash", "the download of F2 checks its path");
  rig.vault.userSave(Q_MD, text(C9));
  rig.vault.userRename(Q_MD, R_MD);
  rig.deliverEvents();
  server.drive(rig, () => rig.state.phase.kind === "running");
  rig.run();
  assert.equal(rig.read(Q_MD), C3, "the server's F2 is downloaded where the path was empty");
  assert.equal(rig.read(R_MD), C9, "the user's renamed file stays where the user put it");
  assert.equal(rig.bindingOf(fileId("F2"))?.path, Q_MD);
  assert.ok(
    rig.queue().every((q) => q.kind !== "move" && q.kind !== "folder-move"),
    `no move is queued: ${rig.queue().map((q) => q.kind)}`,
  );
});

/**
 * Seed 52 at 211 actions: during a reconcile the user renames `notes/a.md` to `notes/b.md` and
 * saves a new `notes/a.md`; the events wait. The reconcile offers the new file, the offer ends as a
 * conflict copy, and the server's F1 then replaces it at `notes/a.md` (FR-071). The waiting rename
 * moved the user's earlier file, never F1.
 */
test("FR-136, FR-071: a rename waiting from before a reconcile replaces a file is never a move of the server file", () => {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C2));
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1)];
  server.decide = (offer) => server.conflictCopy(offer, fileId("F1"));
  rig.respondTransfer = (request) => server.transfer(request, rig);
  const offerRead = (e: { kind: string; path?: unknown }): boolean =>
    e.kind === "vault-read" && e.path === A_MD;
  rig.boot(offerRead);
  for (let i = 0; i < 20 && !(rig.open !== null && offerRead(rig.open)); i++) {
    rig.input({ kind: "response", response: server.respond(rig.lastSent()) }, offerRead);
  }
  assert.ok(rig.open !== null && offerRead(rig.open), "the local file is read to be offered");
  rig.vault.userRename(A_MD, B_MD);
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents();
  server.drive(rig, () => rig.state.phase.kind === "running");
  rig.run();
  assert.equal(rig.read(A_MD), C1, "the server's F1 replaced the offered file");
  assert.equal(rig.read(B_MD), C2, "the user's renamed file stays where the user put it");
  assert.equal(rig.bindingOf(fileId("F1"))?.path, A_MD);
  assert.ok(
    rig.queue().every((q) => q.kind !== "move" && q.kind !== "folder-move"),
    `no move is queued: ${rig.queue().map((q) => q.kind)}`,
  );
});

/**
 * Seed 77 at 261 actions: during a reconcile the user renames `notes/a.md` to `notes/b.md` and
 * saves a new `notes/a.md`; the events wait. The reconcile reads the new file, offers it, and the
 * offer is committed as new file N1 bound at `notes/a.md`. The waiting rename moved the earlier
 * file, never N1.
 */
test("FR-136, FR-070: a rename waiting from before an offered file was read is never a move of it", () => {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C2));
  const server = new ReconcileServer();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  // Stop as the listed file is compared, before it is read to be offered.
  const compare = (e: { kind: string; path?: unknown }): boolean =>
    e.kind === "vault-hash" && e.path === A_MD;
  rig.boot(compare);
  for (let i = 0; i < 20 && !(rig.open !== null && compare(rig.open)); i++) {
    rig.input({ kind: "response", response: server.respond(rig.lastSent()) }, compare);
  }
  assert.ok(rig.open !== null && compare(rig.open), "the listed file is compared");
  rig.vault.userRename(A_MD, B_MD);
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents();
  server.drive(rig, () => rig.state.phase.kind === "running");
  rig.run();
  const atA = rig.snapshot().bindings.find((b) => b.path === A_MD);
  assert.ok(atA !== undefined, "the offered file is bound where it was read");
  assert.equal(rig.read(A_MD), C9);
  assert.equal(rig.read(B_MD), C2, "the user's renamed file stays where the user put it");
  assert.ok(
    rig.queue().every((q) => q.kind !== "move" && q.kind !== "folder-move"),
    `no move is queued: ${rig.queue().map((q) => q.kind)}`,
  );
});

/**
 * Seed 301 at 130 actions: the manifest lists the server's F1 at `notes/a.md`, where the user keeps
 * a file of their own. The reconcile offers the user's file, the server commits it as new file N1
 * and the device binds N1 there. The user then renames it to `notes/b.md`; the event waits. The
 * download of F1 finds `notes/a.md` empty and writes F1 there. The waiting rename moved N1, the
 * file that left the path, never F1, the file written there after the event.
 */
function offeredThenRenamed(): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1)];
  rig.vault.seedFile(A_MD, text(C2));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let renamed = false;
  const n1Bound = () => rig.bindingOf(fileId("N1"))?.path === A_MD;
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    // Just before the download's path is checked, the user renames the file away.
    const check = rig.run(
      (e) => !renamed && n1Bound() && e.kind === "vault-hash" && e.path === A_MD,
    );
    if (check !== null) {
      renamed = true;
      rig.vault.userRename(A_MD, B_MD);
      rig.deliverEvents();
    }
  }
  rig.run();
  assert.ok(renamed, "the offer was committed as N1 and bound at notes/a.md");
  return rig;
}

test("FR-136, FR-002: a rename waiting from before a download moved the bound file that left, not the downloaded file (seed 301)", () => {
  const rig = offeredThenRenamed();
  const moves = rig.queue().filter((q) => q.kind === "move");
  assert.equal(rig.read(B_MD), C2, "the user's file is where the user put it");
  assert.equal(rig.read(A_MD), C1, "the server's file is downloaded where the path was empty");
  assert.equal(rig.bindingOf(fileId("N1"))?.path, B_MD, "the user's file follows the rename");
  assert.equal(rig.bindingOf(fileId("F1"))?.path, A_MD, "the downloaded file stays bound there");
  assert.equal(moves.length, 1);
  const target = moves[0]?.target;
  assert.ok(target?.kind === "members");
  assert.deepEqual(
    target.members.map((m) => [m.target, m.toPath]),
    [[{ kind: "file", file: fileId("N1") }, B_MD]],
    "the queued move is of the user's file",
  );
  assert.ok(
    rig.queue().every((q) => q.kind === "move"),
    `nothing of the user's bytes is queued against F1: ${rig.queue().map((q) => q.kind)}`,
  );
});

test("near miss: a rename that arrives after the download is a move of the downloaded file", () => {
  const rig = offeredThenRenamed();
  rig.vault.userRename(A_MD, X_MD);
  rig.deliverEvents();
  assert.equal(rig.read(X_MD), C1);
  assert.equal(
    rig.bindingOf(fileId("F1"))?.path,
    X_MD,
    "the downloaded file follows its own rename",
  );
  assert.equal(rig.bindingOf(fileId("N1"))?.path, B_MD, "the user's file stays where it was put");
  const moved = rig
    .queue()
    .filter((q) => q.kind === "move")
    .map((q) => (q.target.kind === "members" ? q.target.members.map((m) => m.target) : []));
  assert.deepEqual(moved, [
    [{ kind: "file", file: fileId("N1") }],
    [{ kind: "file", file: fileId("F1") }],
  ]);
});

/**
 * Seed 630 at 182 actions, device B. Before the reconcile reads `notes/a.md` the user deletes the
 * file there and moves `notes/x.md` onto it; both events wait. The reconcile offers the file it
 * reads there and the server commits it as new file N1, bound at `notes/a.md`. With `duringReconcile`
 * the user then saves it and renames it to `notes/b.md` while the reconcile still runs. The delete
 * that waited from before the read was of the earlier file, never of N1.
 */
function offeredWhereAFileWasDeleted(
  duringReconcile: boolean,
  renamed = A_MD,
  rulesChange = false,
  until: (rig: Rig) => boolean = () => false,
): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/y.md", C1)];
  rig.vault.seedFile(A_MD, text(C3));
  rig.vault.seedFile(X_MD, text(C2));
  rig.respondTransfer = (request) => server.transfer(request, rig);
  const compare = (e: { kind: string; path?: unknown }): boolean =>
    e.kind === "vault-hash" && e.path === A_MD;
  rig.boot(compare);
  for (let i = 0; i < 20 && !(rig.open !== null && compare(rig.open)); i++) {
    rig.input({ kind: "response", response: server.respond(rig.lastSent()) }, compare);
  }
  assert.ok(rig.open !== null && compare(rig.open), "the listed file is compared");
  rig.vault.userDelete(A_MD);
  rig.vault.userRename(X_MD, A_MD);
  rig.deliverEvents(() => true);
  if (rulesChange) rig.step({ kind: "selective-sync-changed" });
  let done = !duringReconcile;
  const n1Bound = () => rig.bindingOf(fileId("N1"))?.path === A_MD;
  const stop = () => (!done && n1Bound()) || until(rig);
  rig.run(stop);
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (until(rig)) return rig;
    if (!done && n1Bound()) {
      done = true;
      rig.vault.userSave(renamed, text(C9));
      rig.vault.userRename(renamed, B_MD);
      rig.deliverEvents();
      continue;
    }
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    rig.run(stop);
  }
  if (until(rig)) return rig;
  rig.run();
  assert.equal(rig.state.phase.kind, "running");
  assert.ok(done, "the offer was committed as N1 and bound at notes/a.md");
  return rig;
}

test("FR-045, FR-136 (seed 630): a delete waiting from before an offered file was read never deletes it, and its rename during the reconcile is a move of it", () => {
  const rig = offeredWhereAFileWasDeleted(true);
  assert.equal(rig.read(B_MD), C9, "the user's file is where the user put it");
  assert.equal(rig.bindingOf(fileId("N1"))?.path, B_MD, "the offered file follows its rename");
  assert.notEqual(rig.bindingOf(fileId("N1"))?.tombstone, true);
  const kinds = rig.queue().map((q) => q.kind);
  assert.ok(!kinds.includes("delete"), `no delete the user never asked for: ${kinds}`);
  assert.ok(!kinds.includes("create"), `the renamed file is no new file: ${kinds}`);
  const moves = rig.queue().filter((q) => q.kind === "move");
  assert.equal(moves.length, 1);
  const target = moves[0]?.target;
  assert.ok(target?.kind === "members");
  assert.deepEqual(
    target.members.map((m) => [m.target, m.toPath]),
    [[{ kind: "file", file: fileId("N1") }, B_MD]],
    "the queued move is of the file the offer bound",
  );
  const edits = rig.queue().filter((q) => q.kind === "edit");
  assert.deepEqual(
    edits.map((q) => [q.target, q.contentHash]),
    [[{ kind: "file", file: fileId("N1") }, hashOf(C9)]],
    "the save made before the rename is an edit of that file",
  );
});

test("near miss: a rename that arrives after the reconcile is a move of the offered file", () => {
  const rig = offeredWhereAFileWasDeleted(false);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    [],
    "the waiting delete was of the earlier file",
  );
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  assert.equal(rig.bindingOf(fileId("N1"))?.path, B_MD);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move"],
  );
});

test("near miss: a delete of the offered file that arrives after it was read is still its delete", () => {
  const rig = offeredWhereAFileWasDeleted(false);
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const deletes = rig.queue().filter((q) => q.kind === "delete");
  assert.deepEqual(
    deletes.map((q) => q.target),
    [{ kind: "file", file: fileId("N1") }],
    "the user's own delete of the bound file is recorded (FR-045)",
  );
});

test("near miss: a rename of a different file during the reconcile never moves the offered file", () => {
  const rig = offeredWhereAFileWasDeleted(true, Y_MD);
  assert.equal(rig.bindingOf(fileId("N1"))?.path, A_MD, "the offered file stays where it is");
  assert.equal(rig.read(A_MD), C2);
  assert.equal(rig.read(B_MD), C9);
  const kinds = rig.queue().map((q) => q.kind);
  assert.ok(!kinds.includes("delete"), `nothing is deleted: ${kinds}`);
  for (const q of rig.queue()) {
    assert.notDeepEqual(q.target, { kind: "file", file: fileId("N1") });
    if (q.target.kind === "members")
      assert.ok(
        q.target.members.every((m) => m.target.kind !== "file" || m.target.file !== fileId("N1")),
      );
  }
});

/**
 * Seed 630 at 182 actions, second half. The reconcile bound the user's offered file as N1 at
 * `notes/x.md`. The user then moves it to `notes/y.md`, where the manifest lists the server's F1;
 * the event waits. The reconcile finds the moved bytes there, offers them, the server keeps them as
 * a conflict copy, and F1 is downloaded over them. The waiting rename brought to `notes/y.md` the
 * bytes the reconcile has since sent on and replaced: N1 is not at `notes/y.md`, and F1's bytes
 * there are never an edit of N1.
 */
function movedOntoADownloadPath(to = Y_MD): { rig: Rig; server: ReconcileServer } {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/y.md", C1)];
  server.decide = (offer) =>
    offer.path === Y_MD ? server.conflictCopy(offer, fileId("F1")) : server.commit(offer);
  rig.vault.seedFile(X_MD, text(C2));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let renamed = false;
  const n1Bound = () => rig.bindingOf(fileId("N1"))?.path === X_MD;
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    // Just before the download is written, the user moves the offered file onto its path.
    const write = rig.run(
      (e) => !renamed && n1Bound() && e.kind === "vault-apply" && e.intent.path === Y_MD,
    );
    if (write !== null) {
      renamed = true;
      rig.vault.userRename(X_MD, to);
      rig.deliverEvents();
    }
  }
  rig.run();
  assert.ok(renamed, "the offer was committed as N1 and bound at notes/x.md");
  assert.equal(rig.state.phase.kind, "running");
  return { rig, server };
}

test("FR-136, FR-071 (seed 630): a rename waiting from before a reconcile replaced its target never makes the server file's bytes an edit of the renamed file", () => {
  const { rig, server } = movedOntoADownloadPath();
  assert.deepEqual(
    [server.offers.at(-1)?.path, server.offers.at(-1)?.content.hash],
    [Y_MD, hashOf(C2)],
    "the moved bytes were offered where the reconcile found them",
  );
  assert.equal(rig.read(Y_MD), C1, "the server's file is downloaded over the offered bytes");
  assert.equal(rig.bindingOf(fileId("F1"))?.path, Y_MD);
  const n1 = { kind: "file", file: fileId("N1") };
  for (const q of rig.queue()) {
    assert.notDeepEqual(q.target, n1, `nothing is queued against N1: ${q.kind}`);
    if (q.target.kind === "members")
      assert.ok(
        q.target.members.every((m) => JSON.stringify(m.target) !== JSON.stringify(n1)),
        "N1 is no member of a move onto the server file's path",
      );
  }
  assert.equal(rig.bindingOf(fileId("N1"))?.path, X_MD, "N1 stays bound where it was");
  assert.ok(
    rig.snapshot().missing.some((m) => m.fileId === fileId("N1")),
    "its local file is gone, which the user is told (FR-119)",
  );
});

test("near miss: a rename to another path, waiting while the reconcile downloads, is still a move of the renamed file", () => {
  const { rig } = movedOntoADownloadPath(B_MD);
  assert.equal(rig.read(Y_MD), C1);
  assert.equal(rig.read(B_MD), C2);
  assert.equal(rig.bindingOf(fileId("N1"))?.path, B_MD, "the offered file follows its rename");
  const moves = rig.queue().filter((q) => q.kind === "move");
  assert.equal(moves.length, 1);
  const target = moves[0]?.target;
  assert.ok(target?.kind === "members");
  assert.deepEqual(
    target.members.map((m) => [m.target, m.toPath]),
    [[{ kind: "file", file: fileId("N1") }, B_MD]],
  );
  assert.ok(!rig.snapshot().missing.some((m) => m.fileId === fileId("N1")));
});

test("data-model 3.10: a waiting delete marked as not the offered file's is still an event received before a rules change", () => {
  const marked = (rig: Rig): boolean =>
    rig.state.events.some((e) => e.kind === "delete" && e.spares !== undefined);
  const rig = offeredWhereAFileWasDeleted(false, A_MD, true, marked);
  assert.ok(marked(rig), "the waiting delete is marked once the offered file is bound");
  const received = rig.state.capabilities.receivedBefore ?? [];
  assert.equal(rig.state.capabilities.stale, true, "the rules were not read again yet");
  assert.ok(
    rig.state.events.every((event) => received.includes(event)),
    "every waiting event was received before the change and is recorded under the old rules",
  );
});
