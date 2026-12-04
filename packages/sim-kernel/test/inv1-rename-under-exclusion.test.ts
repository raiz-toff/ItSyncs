/**
 * INV-1 and a user rename inside a folder the device's own selective-sync rule excludes (owner
 * decision BE, FR-045). The rename records no move and no delete, so a file with queued work stays
 * bound where it was with no local file and the device reports it missing. INV-1 accepts that item
 * for exactly that: the user's move of that file, on that device, from exactly that path, to a path
 * outside the synced set, made while a rule of that device excluded the path. Seed 738
 * (high-sequence) showed it.
 *
 * Still reported: a move with no rule over the path then, a rule begun later or ended before, a
 * rule over another folder, another device's rule or move, a move into the synced set, a move of
 * another file, a move from another path, a later save or move onto the path, a later choice to
 * download the file again, and no missing item.
 */
import { describe, test } from "node:test";
import type { DeviceId, VaultPath } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  F,
  P,
  path,
  World,
} from "./invariant-fixtures.js";

const RENAMED = path("notes/c.md");
const OTHER = path("notes/other.md");
const SYNCED = path("keep/c.md");

/** Device A keeps F's binding at P with no local file there, and reports it missing. */
function missingOnA(w: World): void {
  const a = w.dev(A);
  a.files = a.files.filter((f) => f.path !== P);
  a.items.push({ kind: "missing", path: P, file: F, contentHash: null });
}

function excludeNotes(w: World, device: DeviceId = A) {
  return w.ledger.recordSelectiveSyncRule({ device, pathRule: "notes/" });
}

function rename(w: World, over: { from?: VaultPath; to?: VaultPath; device?: DeviceId } = {}) {
  const toPath = over.to ?? RENAMED;
  w.ledger.recordUserMove({
    device: over.device ?? A,
    fromPath: over.from ?? P,
    toPath,
    leavesSyncedSet: toPath !== SYNCED,
    localHash: C1,
  });
}

function save(w: World, at: VaultPath): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function reported(w: World): void {
  assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:local-absent", /notes\/a\.md/);
}

describe("INV-1: a file the user renamed under the device's own exclusion (decision BE)", () => {
  test("accepted: the missing item of a file renamed away from a path the device's rule excluded", () => {
    const w = new World();
    excludeNotes(w);
    rename(w);
    missingOnA(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("accepted: the item still stands after the rule ends, until the user decides", () => {
    const w = new World();
    const rule = excludeNotes(w);
    rename(w);
    w.ledger.endCause(rule);
    missingOnA(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("still reported: no rule over the path at the move, though the target left the synced set", () => {
    const w = new World();
    rename(w);
    missingOnA(w);
    reported(w);
  });

  test("still reported: a rule over another folder", () => {
    const w = new World();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
    rename(w);
    missingOnA(w);
    reported(w);
  });

  test("still reported: a rule that began only after the move", () => {
    const w = new World();
    rename(w);
    excludeNotes(w);
    missingOnA(w);
    reported(w);
  });

  test("still reported: a rule that had ended before the move", () => {
    const w = new World();
    w.ledger.endCause(excludeNotes(w));
    rename(w);
    missingOnA(w);
    reported(w);
  });

  test("still reported: another device's rule", () => {
    const w = new World();
    excludeNotes(w, B);
    rename(w);
    missingOnA(w);
    reported(w);
  });

  test("still reported: another device's move", () => {
    const w = new World();
    excludeNotes(w);
    excludeNotes(w, B);
    rename(w, { device: B });
    missingOnA(w);
    reported(w);
  });

  test("still reported: a move out to a synced path is a move the device owes", () => {
    const w = new World();
    excludeNotes(w);
    rename(w, { to: SYNCED });
    missingOnA(w);
    reported(w);
  });

  test("still reported: a move of another file under the rule", () => {
    const w = new World();
    excludeNotes(w);
    save(w, OTHER);
    rename(w, { from: OTHER });
    missingOnA(w);
    reported(w);
  });

  test("still reported: the rule's move was from another path than the item's", () => {
    const w = new World();
    rename(w, { to: SYNCED });
    excludeNotes(w);
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "keep/" });
    rename(w, { from: SYNCED });
    missingOnA(w);
    reported(w);
  });

  test("still reported: the user saved a file at the path later", () => {
    const w = new World();
    excludeNotes(w);
    rename(w);
    save(w, P);
    missingOnA(w);
    reported(w);
  });

  test("still reported: the user moved a file onto the path later", () => {
    const w = new World();
    excludeNotes(w);
    rename(w);
    rename(w, { from: RENAMED, to: P });
    missingOnA(w);
    reported(w);
  });

  test("still reported: the user asked to download the file again and it is not there", () => {
    const w = new World();
    excludeNotes(w);
    rename(w);
    w.ledger.recordDownloadAgainChoice({ device: A, file: F });
    missingOnA(w);
    reported(w);
  });

  test("still reported: the file gone with no missing item", () => {
    const w = new World();
    excludeNotes(w);
    rename(w);
    const a = w.dev(A);
    a.files = a.files.filter((f) => f.path !== P);
    reported(w);
  });
});
