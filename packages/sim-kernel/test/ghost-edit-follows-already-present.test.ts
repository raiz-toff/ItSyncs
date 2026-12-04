/**
 * FR-143 with Table K (seed 4697, restore, device A), the edits behind what seed 1797 says of moves: a
 * rollback removed the server file K device A's create had made, the server's disk check found its
 * bytes still on disk and began a new file H, which continues K, and A's create, sent again, was
 * answered `already-present` naming H. A binds its local file to H, and the saves the user made in it
 * since are sent as H's edits. Still reported: the answer never reached A, the save is in another local
 * file, H does not continue K, the edit names another server file, and the save was made on another
 * device.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceId, FileId, Seq } from "@obsidockd/protocol";
import { A, B, C2, C3, C4, check, E1, file, op, path, rev, World } from "./invariant-fixtures.js";

const K = file("K");
const H = file("H");
const G = file("G");
const X = path("daily/a.md");
const Y = path("archive/c.md");
const RH = rev("RH");

interface Options {
  readonly answered?: boolean;
  readonly inOtherFile?: boolean;
  readonly continues?: boolean;
  readonly of?: FileId;
  readonly by?: DeviceId;
}

function save(w: World, device: DeviceId, at: typeof X, hash: typeof C2): void {
  w.ledger.recordUserSave({
    device,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device, path: at, contentHash: hash });
}

function creates(w: World, device: DeviceId, id: string, at: typeof X, hash: typeof C2): void {
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
}

function run({
  answered = true,
  inOtherFile = false,
  continues = true,
  of = H,
  by = A,
}: Options = {}): string[] {
  const w = new World();
  save(w, B, Y, C4);
  creates(w, B, "OG", Y, C4);
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C4, file: G, path: Y });
  save(w, A, X, C2);
  creates(w, A, "OC", X, C2);
  w.commit({ op: "OC", rev: "RK", kind: "create", hash: C2, file: K, path: X });
  // The rollback left K's bytes on disk; the server's own check commits them as H.
  w.ledger.recordDiskMutation({
    path: X,
    disk: { kind: "file", contentHash: C2 },
    ...(continues ? { continues: K } : {}),
  });
  w.ledger.recordCommit({
    epoch: E1,
    seq: 900n as Seq,
    check: check("check-900"),
    kind: "server-disk",
    operationId: op("OD"),
    revisions: [
      {
        revisionId: RH,
        file: H,
        ordinal: 1,
        contentHash: C2,
        path: X,
        state: "live",
        origin: "server-disk",
        role: "current",
        conflictCopyOf: null,
      },
    ],
    plainChangePaths: [X],
  });
  if (answered) w.acknowledge(A, "OC", "already-present", RH, C2);
  const at = inOtherFile ? path("todo.md") : X;
  save(w, by, at, C3);
  w.ledger.recordOperationSent({
    device: by,
    operationId: op("OE"),
    kind: "edit",
    file: of,
    path: null,
    base: RH,
    contentHash: C3,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("seed 4697: a save behind a create answered already-present is the named file's edit", () => {
  assert.deepEqual(run(), []);
});

for (const [name, options] of [
  ["the answer never reached the device", { answered: false }],
  ["the save is in another local file", { inOtherFile: true }],
  ["the named file does not continue the removed one", { continues: false }],
  ["the edit names another server file", { of: G }],
  ["the save was made on another device", { by: B }],
] as [string, Options][]) {
  test(`still reported: ${name}`, () => {
    assert.deepEqual(run(options), ["G3:conflicting-link"]);
  });
}
