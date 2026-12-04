/**
 * FR-125 (data-model 3.6, `awaitingCopy`): a pulled write that tears leaves a prefix of the new
 * bytes at the path, and at restart the device pushes that prefix as a conflict copy of the file
 * being written. For a file the device already held, the prefix is a version of that file. For a
 * file the device did not hold yet, the ledger ties the prefix to the delivered file too, but only
 * when the vault double recorded it as torn there and a confirmed response delivered the bytes
 * being written for that path. Anything else a conflict copy carries is still reported.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { B, C2, C3, file, h, op, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/new.md");
const RG = rev("RG");
const PREFIX = h("c2-prefix");
const OTHER = h("other");

interface Options {
  /** Whether the vault double recorded the prefix as a torn write. */
  readonly torn?: boolean;
  /** The bytes the torn write was writing. */
  readonly intended?: ContentHash;
  /** The bytes the machine left at the path. */
  readonly left?: ContentHash;
  /** The bytes B's conflict copy carries. */
  readonly pushed?: ContentHash;
}

/** A creates G at Q holding C2; B pulls it and the write tears; B pushes a conflict copy of G. */
function tornCreate(options: Options = {}): World {
  const { torn = true, intended = C2, left = PREFIX, pushed = left } = options;
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  w.ledger.recordDelivery({ device: B, file: G, revision: RG, path: Q });
  w.ledger.recordLocalWrite({ device: B, path: Q, contentHash: left });
  if (torn) w.ledger.recordTornWriteOf({ device: B, path: Q, contentHash: left }, intended);
  w.ledger.recordVaultRead({ device: B, path: Q, contentHash: pushed });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("OC"),
    kind: "conflict-copy",
    file: G,
    path: null,
    base: RG,
    contentHash: pushed,
  });
  return w;
}

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => `${finding.invariant} ${finding.clause}`);
}

test("a torn prefix of a file the device did not hold belongs to the file being written", () => {
  const w = tornCreate();
  const held = w.ledger.identity.occupant(B, Q);
  assert.ok(held !== null);
  assert.equal(held.logical, w.ledger.identity.linkOf(G));
  assert.deepEqual(clauses(w), []);
});

test("the torn rule leaves alone machine bytes the vault double never recorded as torn", () => {
  const w = tornCreate({ torn: false });
  assert.notEqual(w.ledger.identity.occupant(B, Q)?.logical, w.ledger.identity.linkOf(G));
  assert.equal(clauses(w).length, 1);
  assert.match(clauses(w)[0] ?? "", /^INV-7 G[34]:/);
});

test("a torn prefix of bytes no confirmed response delivered for the path is still the machine's", () => {
  const w = tornCreate({ intended: C3 });
  assert.notEqual(w.ledger.identity.occupant(B, Q)?.logical, w.ledger.identity.linkOf(G));
  assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
});

test("a conflict copy carrying anything but the torn prefix is still reported", () => {
  const w = tornCreate({ pushed: OTHER });
  assert.equal(w.ledger.identity.occupant(B, Q)?.logical, w.ledger.identity.linkOf(G));
  assert.equal(clauses(w).length, 1);
  assert.match(clauses(w)[0] ?? "", /^INV-7 G4:/);
});

test("a torn record for other bytes than the machine left there moves nothing", () => {
  const w = tornCreate({ left: OTHER, pushed: OTHER, torn: false });
  w.ledger.recordTornWriteOf({ device: B, path: Q, contentHash: PREFIX }, C2);
  assert.notEqual(w.ledger.identity.occupant(B, Q)?.logical, w.ledger.identity.linkOf(G));
});
