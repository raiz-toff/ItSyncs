/**
 * Owner decision BE for a file whose create is still queued (FR-045; seeds 712 and 979). The user
 * renames it inside a folder the device's own rule excludes. The device queues nothing, marks the
 * create absent and still sends it, so the file the create binds, or its conflict copy, is missing
 * on the device. That rename explains the missing item, and the local file at its new path is from
 * the mark on a new file of the user's.
 *
 * Still reported: a rename with no rule over the source, a rule begun later, a rename into the
 * synced set, a rename before the create was queued, another file's rename, another device's rule,
 * a create not marked absent, and a later choice to download the file again.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  file,
  op,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const N = path("daily/n.md");
const RENAMED = path("daily/m.md");
const SYNCED = path("keep/m.md");
const COPY = path("daily/n-copy.md");
const G = file("G");

function exclude(w: World, device: typeof A | typeof B = A): void {
  w.ledger.recordSelectiveSyncRule({ device, pathRule: "daily/" });
}

function save(w: World, at: VaultPath): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: C1,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function queueCreate(w: World, at: VaultPath = N): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C1 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C1,
    target: { path: at },
  });
}

function rename(w: World, from: VaultPath = N, to: VaultPath = RENAMED): void {
  w.ledger.recordUserMove({
    device: A,
    fromPath: from,
    toPath: to,
    leavesSyncedSet: to !== SYNCED,
    localHash: C1,
  });
}

function logicalAt(w: World, at: VaultPath): string | null {
  return w.ledger.identity.occupant(A, at)?.logical ?? null;
}

/** `OC` ends as the file G at `at`, which A binds with no local file and reports missing. */
function acknowledged(w: World, at: VaultPath = N, marked = true): void {
  if (marked) w.ledger.noteCreateAbsent(A, op("OC"), true);
  w.commit({ op: "OC", rev: "RC", kind: "create", hash: C1, file: G, path: at });
  w.acknowledge(A, "OC", at === N ? "committed" : "conflict-copy", rev("RC"), C1);
  if (marked) {
    w.ledger.noteAbsentCreateBound(A, op("OC"), [G]);
    w.ledger.noteCreateAbsent(A, op("OC"), false);
  }
  const a = w.dev(A);
  a.bindings.push({ file: G, path: at, baseHash: C1 });
  a.items.push({ kind: "missing", path: at, file: G, contentHash: null });
  const b = w.dev(B);
  b.bindings.push({ file: G, path: at, baseHash: C1 });
  b.files.push({ path: at, contentHash: C1 });
}

function reported(w: World): void {
  assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:local-absent", /file G /);
}

describe("INV-1: an absent-marked create whose file was renamed under the rule (decision BE)", () => {
  test("accepted: committed, and bound missing at the create's path", () => {
    const w = new World();
    save(w, N);
    queueCreate(w);
    exclude(w);
    rename(w);
    acknowledged(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("accepted: conflict-copy, bound missing at the copy's path (seed 979)", () => {
    const w = new World();
    save(w, N);
    queueCreate(w);
    exclude(w);
    rename(w);
    acknowledged(w, COPY);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("still reported: a rename with no rule over the source", () => {
    const w = new World();
    save(w, N);
    queueCreate(w);
    rename(w);
    acknowledged(w, COPY);
    reported(w);
  });

  test("still reported: a rule that began only after the rename", () => {
    const w = new World();
    save(w, N);
    queueCreate(w);
    rename(w);
    exclude(w);
    acknowledged(w, COPY);
    reported(w);
  });

  test("still reported: another device's rule", () => {
    const w = new World();
    save(w, N);
    queueCreate(w);
    exclude(w, B);
    rename(w);
    acknowledged(w, COPY);
    reported(w);
  });

  test("still reported: a rename into the synced set", () => {
    const w = new World();
    save(w, N);
    queueCreate(w);
    exclude(w);
    rename(w, N, SYNCED);
    acknowledged(w, COPY);
    reported(w);
  });

  test("still reported: a rename under the rule made before the create was queued", () => {
    const w = new World();
    save(w, RENAMED);
    exclude(w);
    rename(w, RENAMED, N);
    queueCreate(w);
    acknowledged(w, COPY);
    reported(w);
  });

  test("still reported: another file renamed under the rule", () => {
    const w = new World();
    save(w, N);
    queueCreate(w);
    save(w, path("daily/other.md"));
    exclude(w);
    rename(w, path("daily/other.md"), RENAMED);
    acknowledged(w, COPY);
    reported(w);
  });

  test("still reported: a create the device did not mark absent", () => {
    const w = new World();
    save(w, N);
    queueCreate(w);
    exclude(w);
    rename(w);
    acknowledged(w, COPY, false);
    reported(w);
  });

  test("still reported: the user asked to download the file again and it is not there", () => {
    const w = new World();
    save(w, N);
    queueCreate(w);
    exclude(w);
    rename(w);
    acknowledged(w, COPY);
    w.ledger.recordDownloadAgainChoice({ device: A, file: G });
    reported(w);
  });
});

/** The device reads `at` before the user removes the file, and records the create after. */
function queueAfter(w: World, removal: () => void, at: VaultPath = N): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C1 });
  removal();
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C1,
    target: { path: at },
  });
}

function remove(w: World, at: VaultPath = N): void {
  w.ledger.recordUserDelete({ device: A, path: at, localHash: C1 });
}

describe("INV-1: an absent-marked create whose file left while the device recorded it (seed 4172)", () => {
  test("accepted: renamed under the rule between the read and the recording", () => {
    const w = new World();
    save(w, N);
    exclude(w);
    queueAfter(w, () => rename(w));
    acknowledged(w, COPY);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("still reported: the same with no rule", () => {
    const w = new World();
    save(w, N);
    queueAfter(w, () => rename(w));
    acknowledged(w, COPY);
    reported(w);
  });

  test("still reported: the user put a file at the path again before the recording", () => {
    const w = new World();
    save(w, N);
    exclude(w);
    queueAfter(w, () => {
      rename(w);
      save(w, N);
    });
    acknowledged(w, COPY);
    reported(w);
  });

  test("still reported: a rename from another path than the create's", () => {
    const w = new World();
    save(w, RENAMED);
    exclude(w);
    queueAfter(w, () => rename(w, RENAMED, N));
    acknowledged(w, COPY);
    reported(w);
  });
});

describe("INV-1: an absent-marked create whose file the user deleted under the rule (decision AC, seed 4339)", () => {
  test("accepted: conflict-copy, also when the user put another file at the path since", () => {
    for (const again of [false, true]) {
      const w = new World();
      save(w, N);
      queueCreate(w);
      exclude(w);
      remove(w);
      if (again) save(w, N);
      acknowledged(w, COPY);
      const found = checkInv1(w.state, w.ledger).filter((f) => f.clause === "device:local-absent");
      assert.deepEqual(found, []);
    }
  });

  test("still reported: deleted before the rule began, or under another device's rule", () => {
    for (const rule of ["later", "other"]) {
      const w = new World();
      save(w, N);
      queueCreate(w);
      if (rule === "other") exclude(w, B);
      remove(w);
      if (rule === "later") exclude(w);
      acknowledged(w, COPY);
      reported(w);
    }
  });

  test("still reported: another file deleted under the rule", () => {
    const w = new World();
    save(w, N);
    queueCreate(w);
    save(w, RENAMED);
    exclude(w);
    remove(w, RENAMED);
    acknowledged(w, COPY);
    reported(w);
  });
});

describe("G3: the local file of an absent-marked create renamed under the rule (decision BE, seed 712)", () => {
  test("is a new file of the user's from the mark on", () => {
    const w = new World();
    save(w, N);
    queueCreate(w);
    const created = logicalAt(w, N);
    exclude(w);
    rename(w);
    assert.equal(logicalAt(w, RENAMED), created, "until the device marks the create");
    w.ledger.noteCreateAbsent(A, op("OC"), true);
    assert.notEqual(logicalAt(w, RENAMED), created);
    w.ledger.recordUserSave({
      device: A,
      path: RENAMED,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    assert.notEqual(logicalAt(w, RENAMED), created);
  });

  test("near miss: a rename with no rule over the source, or into the synced set, keeps the file", () => {
    for (const ruled of [false, true]) {
      const w = new World();
      save(w, N);
      queueCreate(w);
      const created = logicalAt(w, N);
      if (ruled) exclude(w);
      const to = ruled ? SYNCED : RENAMED;
      rename(w, N, to);
      w.ledger.noteCreateAbsent(A, op("OC"), true);
      assert.equal(logicalAt(w, to), created);
    }
  });

  test("is one too when the user took it back into the synced set before the device marked the create", () => {
    const w = new World();
    save(w, N);
    queueCreate(w);
    const created = logicalAt(w, N);
    exclude(w);
    rename(w);
    rename(w, RENAMED, SYNCED);
    w.ledger.noteCreateAbsent(A, op("OC"), true);
    assert.notEqual(logicalAt(w, SYNCED), created);
  });
});
