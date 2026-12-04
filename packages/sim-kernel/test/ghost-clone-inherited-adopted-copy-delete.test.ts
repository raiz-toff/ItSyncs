/**
 * Decisions AP and G: two more deletes a `device-clone` inherits in its source's queue.
 *
 * Seed 3626: the source had adopted a conflict copy G and its user deleted that adopted copy, so the
 * source queued a delete of G. The clone sends the copied item.
 * Seed 3036: the source's user saved a file and deleted it while its create was queued, so the delete
 * item named the queued create. The clone sends the create, which ends as conflict copy G, and the
 * delete follows it there.
 *
 * Both trace to the user's delete on the source. Still reported: no user delete, one after the clone,
 * a delete of another file, another operation than the copied one, a copied delete of another queued
 * create, a user delete of other content, and a second delete for one user delete.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, FileId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";
const G = file("G");
const COPY = path("notes/a-copy.md");
const Z = path("daily/z.md");
const RG1 = rev("RG1");

function sendDelete(w: World, device: DeviceId, id: string, target: FileId): void {
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "delete",
    file: target,
    path: target === G ? COPY : P,
    base: target === G ? RG1 : R1,
    contentHash: null,
  });
}

function committed(w: World, id = "OD"): string[] {
  w.commit({
    op: id,
    rev: "RG2",
    kind: "delete",
    hash: C2,
    file: G,
    path: COPY,
    state: "deleted",
  });
  w.decide(D, id, "delete", "committed", {
    base: RG1,
    file: G,
    path: COPY,
    revisions: [rev("RG2")],
  });
  return [
    ...checkInv3(w.state, w.ledger).map((f) => f.clause),
    ...checkInv11(w.state, w.ledger)
      .filter((f) => f.message.includes(id))
      .map((f) => f.clause),
  ];
}

const deletes = (w: World) =>
  w.ledger.identity.findings.map((f) => f.clause).filter((c) => c === "G4:unrequested-delete");

interface Adopted {
  readonly ask?: "copy" | "original" | "after-clone" | "none";
  readonly operation?: string;
  readonly sent?: FileId;
}

/** A's edit C2 of F ends as copy G, which A adopts; the user deletes it; D is cloned from A. */
function adopted(options: Adopted = {}): World {
  const { ask = "copy", operation = "OD", sent = G } = options;
  const w = new World();
  const userDelete = () => w.ledger.recordUserDelete({ device: A, path: COPY, localHash: C2 });
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.sendConflictCopy(A, "O3", C2, R1);
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: COPY, contentHash: C2 });
  if (ask === "original") {
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  }
  if (ask === "copy") userDelete();
  w.ledger.recordClonedStore(D, []);
  w.ledger.recordClonedQueue(A, D, [
    { operationId: op("OD"), kind: "delete", target: { kind: "file", file: G } },
  ]);
  if (ask === "after-clone") userDelete();
  sendDelete(w, D, operation, sent);
  return w;
}

describe("decision AP: a clone's inherited delete of the copy its source had adopted (seed 3626)", () => {
  test("it traces to the user's delete of the adopted copy on the source", () => {
    const w = adopted();
    assert.deepEqual(deletes(w), []);
    assert.deepEqual(committed(w), []);
  });

  for (const [name, options] of [
    ["the user never deleted it", { ask: "none" }],
    ["the user deleted the original's local file", { ask: "original" }],
    ["the user deleted it on the source only after the clone", { ask: "after-clone" }],
    ["the delete is another operation than the copied one", { operation: "OE" }],
    ["the clone deletes another file than the copied delete named", { sent: F }],
  ] as [string, Adopted][]) {
    test(`still reported: ${name}`, () => {
      assert.deepEqual(deletes(adopted(options)), ["G4:unrequested-delete"]);
    });
  }
});

interface Created {
  readonly ask?: "created" | "other" | "after-clone" | "none";
  /** The queued create the copied delete item named. */
  readonly behind?: string;
  readonly operation?: string;
}

/** A queues its save over F as a create at P, the user deletes the file; D, cloned from A, sends both; G is the copy. */
function created(options: Created = {}): World {
  const { ask = "created", behind = "OC", operation = "OD" } = options;
  const w = new World();
  const saved = (at: typeof P, hash: typeof C1, from: typeof C1 | null) =>
    w.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash: hash,
      derivedFromHash: from,
      priorLocalHash: from,
    });
  const userDelete = (at: typeof P, hash: typeof C1) =>
    w.ledger.recordUserDelete({ device: A, path: at, localHash: hash });
  saved(P, C2, C1);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: P },
  });
  if (ask === "created") userDelete(P, C2);
  if (ask === "other") {
    saved(Z, C3, null);
    userDelete(Z, C3);
  }
  w.ledger.recordClonedStore(D, []);
  w.ledger.recordClonedQueue(A, D, [
    { operationId: op("OC"), kind: "create", target: { kind: "path", path: P } as never },
    {
      operationId: op("OD"),
      kind: "delete",
      target: { kind: "queued", operationId: op(behind) },
    },
    {
      operationId: op("OF"),
      kind: "delete",
      target: { kind: "queued", operationId: op(behind) },
    },
  ]);
  if (ask === "after-clone") userDelete(P, C2);
  w.ledger.recordOperationSent({
    device: D,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
  });
  w.commit({
    op: "OC",
    rev: "RG1",
    kind: "conflict-copy",
    hash: C2,
    file: G,
    path: COPY,
    conflictCopyOf: F,
  });
  w.decide(D, "OC", "create", "conflict-copy", { hash: C2, revisions: [RG1] });
  w.acknowledge(D, "OC", "conflict-copy", RG1, C2);
  sendDelete(w, D, operation, G);
  return w;
}

describe("decisions AP and G: a clone's inherited delete behind an inherited create (seed 3036)", () => {
  test("it follows the create to its conflict copy and traces to the user's delete on the source", () => {
    const w = created();
    assert.deepEqual(deletes(w), []);
    assert.deepEqual(committed(w), []);
  });

  for (const [name, options] of [
    ["the user never deleted it", { ask: "none" }],
    ["the user deleted another file", { ask: "other" }],
    ["the user deleted it on the source only after the clone", { ask: "after-clone" }],
    ["the copied delete named another queued create", { behind: "OZ" }],
    ["the delete is another operation than the copied one", { operation: "OE" }],
  ] as [string, Created][]) {
    test(`still reported: ${name}`, () => {
      assert.deepEqual(deletes(created(options)), ["G4:unrequested-delete"]);
    });
  }

  test("still reported: one user delete explains one delete only", () => {
    const w = created();
    sendDelete(w, D, "OF", G);
    assert.deepEqual(deletes(w), ["G4:unrequested-delete"]);
  });
});
