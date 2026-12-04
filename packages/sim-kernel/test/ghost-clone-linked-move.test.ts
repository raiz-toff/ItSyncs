/**
 * Decision AW (2026-11-26) keeps a clone's copy of a file its own logical file and links only the
 * duty: the copy shares its source's version's duty root. So when the clone's own offer of its
 * copy starts a server file, that server file is linked to the clone's logical file, and the
 * source device, holding the same file, may bind its own local file there. A user move of that
 * file on the source is recorded under the source's logical file. The move the source then sends
 * for the server file is the user's (seed 516 at 55 actions, `G4:no-provenance`).
 *
 * Still reported: the same move when the second device holds the same bytes without a clone
 * record (no shared duty root), when the clone was seeded with other bytes, and a move to another
 * path than the user's.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, C2, C3, file, op, path, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";
const G = file("G");
const Q = path("notes/b.md");
const X = path("archive/c.md");
const Y = path("archive/d.md");

interface Options {
  /** Whether D is recorded as a clone of A. */
  readonly clone?: boolean;
  /** The bytes the harness puts in D's vault at Q. */
  readonly seeded?: ContentHash;
  /** Where A's sent move puts the file. */
  readonly moveTo?: VaultPath;
}

/**
 * The user saves C2 at Q on A. D is copied from A and seeded with Q; D offers its file where it
 * lies and the server makes G. A binds its own file at Q to G, the user moves it to X on A, and
 * A sends the move of G.
 */
function world(options: Options = {}): World {
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
  if (options.clone ?? true) {
    w.ledger.recordClonedStore(D, []);
    w.ledger.recordClonedQueue(A, D, []);
  }
  const seeded = options.seeded ?? C2;
  w.ledger.recordSeedFile({ device: D, path: Q, contentHash: seeded });
  w.ledger.recordVaultRead({ device: D, path: Q, contentHash: seeded });
  w.ledger.recordOperationSent({
    device: D,
    operationId: op("OD"),
    kind: "reconcile-offer",
    file: null,
    path: Q,
    base: null,
    contentHash: seeded,
  });
  w.commit({ op: "OD", rev: "RG1", kind: "create", hash: seeded, file: G, path: Q });
  w.decide(D, "OD", "reconcile-offer", "committed", {
    hash: seeded,
    revisions: [rev("RG1")],
    file: G,
    path: Q,
  });
  w.acknowledge(D, "OD", "committed", rev("RG1"), seeded);
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: X, leavesSyncedSet: false });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: G,
    path: options.moveTo ?? X,
    base: rev("RG1"),
    contentHash: null,
  });
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("decision AW: a move of the server file a clone's copy started traces to the source's user move", () => {
  test("the source's move of the server file its clone's offer made is the user's", () => {
    assert.deepEqual(clauses(world()), []);
  });

  test("near miss: the same bytes on a device with no clone record share no duty root", () => {
    assert.deepEqual(clauses(world({ clone: false })), ["G4:no-provenance"]);
  });

  test("near miss: a clone seeded with other bytes inherits nothing", () => {
    assert.deepEqual(clauses(world({ seeded: C3 })), ["G4:no-provenance"]);
  });

  test("near miss: a move to another path than the user's stays reported", () => {
    assert.deepEqual(clauses(world({ moveTo: Y })), ["G4:no-provenance"]);
  });
});
