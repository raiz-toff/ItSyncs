import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import {
  checkInv7,
  checkInv11,
  checkInv12,
  compareTwinRuns,
  type TwinRunView,
} from "#src/invariants/device.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  C3,
  C4,
  E2,
  F,
  file,
  hold,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const HELD = path("held.md");

/** The local files a destroyed store left behind, all at the one test path. */
const atP = (hashes: readonly ContentHash[]) =>
  hashes.map((contentHash) => ({ path: P, contentHash }));

/** Records a user save of `hash` on a device, derived from `from`. */
function save(w: World, device: string, hash: ContentHash, from: ContentHash | null = C1): void {
  w.ledger.recordUserSave({
    device,
    path: P,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

/** A read returned the bytes and the device recorded them, so the duty to keep them has begun. */
function recorded(w: World, device: string, hash: ContentHash): void {
  w.ledger.recordVaultRead({ device, path: P, contentHash: hash });
  w.recordEdit(device, hash);
}

function setLocal(w: World, device: string, hash: ContentHash): void {
  w.dev(device).files = [{ path: P, contentHash: hash }];
}

function setQueue(w: World, device: string, hash: ContentHash): void {
  const target = w.dev(device);
  target.queue.push({
    operationId: op(`Q-${hash}`),
    kind: "edit",
    file: F,
    path: null,
    contentHash: hash,
    deviceVersionHash: null,
  });
  target.staged.push({ contentHash: hash, readable: true, bytesHash: hash });
  const held = w.saveOf(device, hash);
  if (held !== null) {
    w.ledger.identity.queued(device, op(`Q-${hash}`), {
      logical: held.logical,
      version: held.version,
    });
  }
}

/** Mid-run, so that only the clauses that hold at every step apply. */
function midRun(): World {
  const w = new World();
  w.state.quiescent = false;
  return w;
}

describe("INV-7 unacknowledged edits", () => {
  test("passes while the edit is in the local file", () => {
    const w = midRun();
    save(w, A, C2);
    setLocal(w, A, C2);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("passes while the edit is in the queue with matching staged bytes", () => {
    const w = midRun();
    save(w, A, C2);
    save(w, A, C3, C2);
    setLocal(w, A, C3);
    setQueue(w, A, C2);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("passes when a merge keeps the device's version in the queue", () => {
    const w = midRun();
    save(w, A, C2);
    save(w, A, C3, C2);
    setLocal(w, A, C3);
    w.dev(A).queue.push({
      operationId: op("M"),
      kind: "merge",
      file: F,
      path: null,
      contentHash: C4,
      deviceVersionHash: C2,
    });
    w.dev(A).staged.push(
      { contentHash: C2, readable: true, bytesHash: C2 },
      { contentHash: C4, readable: true, bytesHash: C4 },
    );
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("passes once the edit is acknowledged", () => {
    const w = midRun();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.syncDevices();
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("a save that changed nothing is not an edit", () => {
    const w = midRun();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C4,
      derivedFromHash: C4,
      priorLocalHash: C4,
    });
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("fails when the edit is in neither the local file nor the queue", () => {
    const w = midRun();
    save(w, A, C2);
    assertFinding(
      checkInv7(w.state, w.ledger),
      "INV-7",
      "unacknowledged-lost",
      /device A.*sha256:c2/,
    );
  });

  test("near miss: an acknowledgement on another device does not cover this device", () => {
    const w = midRun();
    save(w, A, C2);
    w.acknowledge(B, "O2", "committed", rev("R2"), C2);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: an acknowledgement from before the save does not cover it", () => {
    const w = midRun();
    w.acknowledge(A, "O2", "committed", rev("R2"), C2);
    save(w, A, C2);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: a result naming a revision with other content is no acknowledgement", () => {
    const w = midRun();
    save(w, A, C2);
    w.acknowledge(A, "O2", "committed", rev("R2"), C2, { revisionHash: C3 });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: a result carrying another epoch is no acknowledgement", () => {
    const w = midRun();
    save(w, A, C2);
    w.acknowledge(A, "O2", "committed", rev("R2"), C2, { heldEpoch: E2 });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: a stale outcome is no acknowledgement", () => {
    const w = midRun();
    save(w, A, C2);
    w.acknowledge(A, "O2", "stale", rev("R2"), C2);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: the queue names the hash but its staged bytes are damaged", () => {
    const w = midRun();
    save(w, A, C2);
    w.dev(A).queue.push({
      operationId: op("Q"),
      kind: "edit",
      file: F,
      path: null,
      contentHash: C2,
      deviceVersionHash: null,
    });
    w.dev(A).staged.push({ contentHash: C2, readable: true, bytesHash: C3 });
    const findings = checkInv7(w.state, w.ledger);
    assertFinding(findings, "INV-7", "unacknowledged-lost", /sha256:c2/);
    assertFinding(findings, "INV-7", "staged-bytes", /hash to sha256:c3/);
  });
});

describe("INV-7 staged bytes", () => {
  test("fails when staged bytes do not match their hash", () => {
    const w = midRun();
    w.dev(A).staged.push({ contentHash: C2, readable: true, bytesHash: C3 });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "staged-bytes", /hash to sha256:c3/);
  });

  test("fails when staged bytes cannot be read", () => {
    const w = midRun();
    w.dev(A).staged.push({ contentHash: C2, readable: false, bytesHash: null });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "staged-bytes", /cannot be read/);
  });

  test("fails when a queue item names content with no staged bytes", () => {
    const w = midRun();
    w.dev(A).queue.push({
      operationId: op("Q"),
      kind: "edit",
      file: F,
      path: null,
      contentHash: C2,
      deviceVersionHash: null,
    });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "staged-bytes", /no staged bytes/);
  });
});

describe("INV-7 store destruction exemption", () => {
  /** C2 was unsent in A's store. The user saved C3 from it, and the store was then destroyed. */
  const superseded = (
    overrides: Partial<{
      local: ContentHash[];
      store: ContentHash[];
      server: ContentHash[];
    }> = {},
  ): World => {
    const w = midRun();
    save(w, A, C2);
    recorded(w, A, C2);
    save(w, A, C3, C2);
    setLocal(w, A, C3);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP(overrides.local ?? [C3]),
      storeHashes: overrides.store ?? [C2],
      serverDurableHashes: overrides.server ?? [],
    });
    return w;
  };

  test("applies to a version superseded by a later save derived from it", () => {
    const w = superseded();
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("applies to a version whose file the user explicitly deleted on that device", () => {
    const w = midRun();
    save(w, A, C2);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    w.dev(A).files = [];
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("near miss: a claimed server copy the ledger never saw committed discharges nothing", () => {
    // Since 2026-11-22 (seed 626) such bytes are no server copy either, so with C2 in the destroyed
    // store the destruction exemption applies; with it not there, nothing may discharge it.
    const w = superseded({ server: [C2], store: [] });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: the version was not in the destroyed store", () => {
    const w = superseded({ store: [] });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: the store was not the only device copy", () => {
    const w = superseded({ local: [C2, C3] });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: a later save on another device does not supersede it (SP-338)", () => {
    const w = midRun();
    save(w, A, C2);
    save(w, B, C3, C2);
    w.dev(A).files = [];
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  // FR-042 (2026-11-22, seed 776): for a version the server never committed, any later save of
  // other bytes to the file on the device supersedes it. Before that day only a derived save did.
  test("applies to a version the server never committed, saved over with unrelated bytes", () => {
    const w = midRun();
    save(w, A, C2);
    recorded(w, A, C2);
    save(w, A, C3, C1);
    setLocal(w, A, C3);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([C3]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("near miss: an unrelated later save does not supersede bytes the server committed", () => {
    const w = midRun();
    save(w, A, C2);
    recorded(w, A, C2);
    w.commit({
      op: "O9",
      rev: "R9",
      kind: "create",
      hash: C2,
      file: file("G"),
      path: path("x.md"),
    });
    save(w, A, C3, C1);
    setLocal(w, A, C3);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([C3]),
      storeHashes: [C2],
      serverDurableHashes: [C2],
    });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: a derived save of a different file does not supersede it", () => {
    const w = midRun();
    save(w, A, C2);
    w.ledger.recordUserSave({
      device: A,
      path: path("other.md"),
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: null,
    });
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([C3]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    w.dev(A).files = [{ path: path("other.md"), contentHash: C3 }];
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  // Decision R (2026-11-23) changed this test: until then a superseding save after the restart
  // kept the finding. The loss wiped out what the device had read, and the user replaced the file
  // before the device read it again, so the version owes nothing.
  test("decision R: the superseding save came after the store was destroyed, before the device read the file again", () => {
    const w = midRun();
    save(w, A, C2);
    recorded(w, A, C2);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([C2]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    w.ledger.recordDeviceRestart(A);
    save(w, A, C3, C2);
    setLocal(w, A, C3);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("near miss: a read after the store was destroyed returned the version before the superseding save", () => {
    const w = midRun();
    save(w, A, C2);
    recorded(w, A, C2);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([C2]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    w.ledger.recordDeviceRestart(A);
    recorded(w, A, C2);
    save(w, A, C3, C2);
    setLocal(w, A, C3);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: no save or delete followed the destroyed store, and the device dropped the version", () => {
    const w = midRun();
    save(w, A, C2);
    recorded(w, A, C2);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([C2]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    w.ledger.recordDeviceRestart(A);
    setLocal(w, A, C1);
    w.state.quiescent = true;
    const findings = checkInv7(w.state, w.ledger);
    assertFinding(findings, "INV-7", "unacknowledged-lost", /sha256:c2/);
    assertFinding(findings, "INV-7", "latest-at-quiescence", /sha256:c2/);
  });

  test("near miss: the user deleted the file on another device", () => {
    const w = midRun();
    save(w, A, C2);
    w.ledger.recordUserDelete({ device: B, path: P, localHash: C2 });
    w.dev(A).files = [];
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  // Decision R (2026-11-23) changed this test too: the delete came before any read after the loss.
  test("decision R: the user deleted the file after the store was destroyed, before the device read it again", () => {
    const w = midRun();
    save(w, A, C2);
    recorded(w, A, C2);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([C2]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    w.ledger.recordDeviceRestart(A);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    w.dev(A).files = [];
    assert.deepEqual(
      checkInv7(w.state, w.ledger).filter((f) => f.clause === "unacknowledged-lost"),
      [],
    );
  });

  test("near miss: a read after the store was destroyed returned the version before the user deleted the file", () => {
    const w = midRun();
    save(w, A, C2);
    recorded(w, A, C2);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([C2]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    w.ledger.recordDeviceRestart(A);
    recorded(w, A, C2);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    w.dev(A).files = [];
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: destroying another device's store exempts nothing here", () => {
    const w = midRun();
    save(w, A, C2);
    recorded(w, A, C2);
    save(w, A, C3, C2);
    setLocal(w, A, C3);
    w.ledger.recordStoreDestroyed({
      device: B,
      localFiles: atP([C3]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });
});

describe("INV-7 the latest version is never exempt", () => {
  test("fails when the latest version was only in the destroyed store (SP-330)", () => {
    const w = midRun();
    save(w, A, C2);
    w.dev(A).files = [];
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    const findings = checkInv7(w.state, w.ledger);
    assertFinding(findings, "INV-7", "latest-at-destruction", /latest version sha256:c2/);
    assertFinding(findings, "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("passes when the latest version was in the local file at destruction", () => {
    const w = midRun();
    save(w, A, C2);
    setLocal(w, A, C2);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([C2]),
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("passes when the latest version had already been acknowledged", () => {
    const w = midRun();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.syncDevices();
    setLocal(w, A, C1);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: atP([C1]),
      storeHashes: [],
      serverDurableHashes: [C2],
    });
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("the latest version is tracked per device", () => {
    const w = midRun();
    save(w, A, C2);
    save(w, B, C3, C1);
    setLocal(w, A, C2);
    w.dev(B).files = [];
    w.ledger.recordStoreDestroyed({
      device: B,
      localFiles: atP([]),
      storeHashes: [C3],
      serverDurableHashes: [],
    });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "latest-at-destruction", /device B/);
  });

  describe("at quiescence", () => {
    test("passes when the latest version is reachable on the server", () => {
      const w = new World();
      w.edit(A, "O2", "R2", C2, R1, C1);
      w.syncDevices();
      assertClean(checkInv7(w.state, w.ledger));
    });

    test("fails when the device kept it but never had it reach the server", () => {
      const w = new World();
      save(w, A, C2);
      setLocal(w, A, C2);
      assertFinding(
        checkInv7(w.state, w.ledger),
        "INV-7",
        "latest-at-quiescence",
        /not reachable on the server/,
      );
    });

    test("is not judged before quiescence", () => {
      const w = midRun();
      save(w, A, C2);
      setLocal(w, A, C2);
      assertClean(checkInv7(w.state, w.ledger));
    });

    test("passes when it is a held item the ledger recorded", () => {
      const w = new World();
      save(w, A, C2);
      w.heldItem(A, "O2", P, C2);
      setLocal(w, A, C2);
      assertClean(checkInv7(w.state, w.ledger));
    });

    test("passes when it is a blocked item the ledger recorded", () => {
      const w = new World();
      save(w, A, C2);
      setLocal(w, A, C2);
      w.decide(A, "O2", "create", "path-rejected", { hash: C2 });
      assertClean(checkInv7(w.state, w.ledger));
    });

    test("passes when a selective-sync rule keeps it local", () => {
      const w = new World();
      save(w, A, C2);
      setLocal(w, A, C2);
      w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
      assertClean(checkInv7(w.state, w.ledger));
    });

    test("near miss: the device reports it held, with no recorded cause", () => {
      const w = new World();
      save(w, A, C2);
      setLocal(w, A, C2);
      w.dev(A).items.push({ kind: "held", path: P, file: null, contentHash: C2 });
      assertFinding(
        checkInv7(w.state, w.ledger),
        "INV-7",
        "latest-at-quiescence",
        /recorded cause/,
      );
    });

    test("near miss: the recorded cause has ended", () => {
      const w = new World();
      save(w, A, C2);
      setLocal(w, A, C2);
      w.ledger.endCause(w.ledger.recordLocalObstacle({ device: A, path: P, file: F }));
      assertFinding(
        checkInv7(w.state, w.ledger),
        "INV-7",
        "latest-at-quiescence",
        /recorded cause/,
      );
    });

    test("exempt: the user deleted the file on that device", () => {
      const w = new World();
      save(w, A, C2);
      w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
      w.ledger.recordStoreDestroyed({
        device: A,
        localFiles: atP([]),
        storeHashes: [C2],
        serverDurableHashes: [],
      });
      w.dev(A).files = [];
      assertClean(checkInv7(w.state, w.ledger));
    });
  });
});

describe("INV-7 crash discarding a recording", () => {
  /** A read returned C2 before the delete, so the duty to keep it had begun. */
  const deleted = (): World => {
    const w = midRun();
    save(w, A, C2);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    w.dev(A).files = [];
    return w;
  };

  test("applies when the user deleted the file before a crash discarded the recording", () => {
    const w = deleted();
    w.ledger.recordDeviceCrash({ device: A });
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("near miss: no crash happened", () => {
    const w = deleted();
    w.state.quiescent = true;
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: another device crashed", () => {
    const w = deleted();
    w.state.quiescent = true;
    w.ledger.recordDeviceCrash({ device: B });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("applies when the crash came before the user deleted the file", () => {
    const w = midRun();
    save(w, A, C2);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    w.dev(A).files = [];
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("near miss: the recording had committed before the user deleted the file", () => {
    const w = midRun();
    save(w, A, C2);
    recorded(w, A, C2);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    w.dev(A).files = [];
    w.ledger.recordDeviceCrash({ device: A });
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: the user deleted the file on another device", () => {
    const w = midRun();
    save(w, A, C2);
    w.ledger.recordUserDelete({ device: B, path: P, localHash: C2 });
    w.dev(A).files = [];
    w.ledger.recordDeviceCrash({ device: A });
    // The device restarts: a loss while it is down is judged then (seed 104, 2026-11-22).
    w.ledger.recordDeviceRestart(A);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("near miss: the user deleted a different file", () => {
    const w = midRun();
    save(w, A, C2);
    w.ledger.recordUserDelete({ device: A, path: HELD, localHash: C2 });
    w.dev(A).files = [];
    w.ledger.recordDeviceCrash({ device: A });
    // The device restarts: a loss while it is down is judged then (seed 104, 2026-11-22).
    w.ledger.recordDeviceRestart(A);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });
});

describe("INV-7 held items", () => {
  const held = (): World => {
    const w = midRun();
    w.heldItem(A, "O2", HELD, C2);
    return w;
  };

  test("passes while the held file stays in place", () => {
    const w = held();
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("exemption: a removal after a recorded confirmation is not a lost edit", () => {
    const w = midRun();
    w.ledger.recordUserSave({
      device: A,
      path: HELD,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.heldItem(A, "O2", HELD, C2);
    w.confirmRemoval(A, HELD, C2);
    w.removal(A, HELD, C2);
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== HELD);
    assertClean(checkInv7(w.state, w.ledger));
  });

  test("fails when a held item is removed with no confirmation", () => {
    const w = held();
    w.ledger.recordRemoveLocalCopyChoice({ device: A, path: HELD, contentHash: C2 });
    w.removal(A, HELD, C2);
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== HELD);
    assertFinding(
      checkInv7(w.state, w.ledger),
      "INV-7",
      "held-removed",
      /held\.md.*no confirmation/,
    );
  });

  test("fails when a held item is removed with no choice at all", () => {
    const w = held();
    w.removal(A, HELD, C2);
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== HELD);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "held-removed", /no remove-local-copy/);
  });

  test("seed 3910: the user moved the held file away, and the device later removed a server file with the same bytes there", () => {
    const w = held();
    w.ledger.recordUserMove({
      device: A,
      fromPath: HELD,
      toPath: "elsewhere/held.md" as VaultPath,
      leavesSyncedSet: true,
      localHash: C2,
    });
    w.removal(A, HELD, C2);
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== HELD);
    assert.deepEqual(
      checkInv7(w.state, w.ledger).filter((f) => f.clause === "held-removed"),
      [],
    );
  });

  test("near miss: a move by another device, or one made after the removal, leaves the removal a violation", () => {
    const other = held();
    other.ledger.recordUserMove({
      device: B,
      fromPath: HELD,
      toPath: "elsewhere/held.md" as VaultPath,
      leavesSyncedSet: false,
      localHash: C2,
    });
    other.removal(A, HELD, C2);
    other.dev(A).files = other.dev(A).files.filter((f) => f.path !== HELD);
    assertFinding(
      checkInv7(other.state, other.ledger),
      "INV-7",
      "held-removed",
      /no remove-local-copy/,
    );
    const late = held();
    late.removal(A, HELD, C2);
    late.dev(A).files = late.dev(A).files.filter((f) => f.path !== HELD);
    late.ledger.recordUserMove({
      device: A,
      fromPath: HELD,
      toPath: "elsewhere/held.md" as VaultPath,
      leavesSyncedSet: false,
      localHash: C2,
    });
    assertFinding(
      checkInv7(late.state, late.ledger),
      "INV-7",
      "held-removed",
      /no remove-local-copy/,
    );
  });

  test("near miss: a confirmation from an earlier epoch is a violation", () => {
    const w = held();
    w.confirmRemoval(A, HELD, C2);
    w.ledger.recordEpoch(E2);
    w.state.server.currentEpoch = E2;
    w.removal(A, HELD, C2);
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== HELD);
    assertFinding(
      checkInv7(w.state, w.ledger),
      "INV-7",
      "held-removed",
      /not in the current epoch/,
    );
  });

  test("fails when a held file vanishes with no recorded removal", () => {
    const w = held();
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== HELD);
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "held-vanished", /held\.md/);
  });

  test("fails when a held file is overwritten by the machine", () => {
    const w = held();
    const local = w.dev(A).files.find((f) => f.path === HELD);
    assert.ok(local);
    local.contentHash = C3;
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "held-vanished", /held\.md/);
  });

  test("the user may change a held file, which ends the hold", () => {
    const w = held();
    w.ledger.recordUserSave({
      device: A,
      path: HELD,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    const local = w.dev(A).files.find((f) => f.path === HELD);
    assert.ok(local);
    local.contentHash = C3;
    assertClean(checkInv7(w.state, w.ledger));
  });
});

describe("INV-9 twin runs", () => {
  const run = (): TwinRunView => ({
    journal: [
      { seq: 101n, kind: "create", file: "F" },
      { seq: 102n, kind: "edit", file: "F" },
    ],
    outcomes: [
      { op: "O1", outcome: "committed" },
      { op: "O2", outcome: "committed" },
    ],
    finalState: { files: [{ path: "notes/a.md", hash: "c2" }], head: 102n },
  });

  test("passes for identical runs", () => {
    assertClean(compareTwinRuns(run(), run()));
  });

  test("the order of keys in a record does not matter", () => {
    const twin: TwinRunView = {
      ...run(),
      finalState: { head: 102n, files: [{ hash: "c2", path: "notes/a.md" }] },
    };
    assertClean(compareTwinRuns(run(), twin));
  });

  test("fails when the journal differs", () => {
    const twin: TwinRunView = {
      ...run(),
      journal: [
        { seq: 101n, kind: "create", file: "F" },
        { seq: 102n, kind: "move", file: "F" },
      ],
    };
    assertFinding(compareTwinRuns(run(), twin), "INV-9", "journal", /journal at \$\[1\]\.kind/);
  });

  test("fails when two entries swap places (SP-268)", () => {
    const first = run();
    const twin: TwinRunView = { ...first, journal: [...first.journal].reverse() };
    assertFinding(compareTwinRuns(first, twin), "INV-9", "journal", /journal at \$\[0\]/);
  });

  test("fails when the twin has an extra entry", () => {
    const first = run();
    const twin: TwinRunView = { ...first, journal: [...first.journal, { seq: 103n }] };
    assertFinding(compareTwinRuns(first, twin), "INV-9", "journal", /\$\.length/);
  });

  test("fails when an outcome differs", () => {
    const twin: TwinRunView = {
      ...run(),
      outcomes: [
        { op: "O1", outcome: "committed" },
        { op: "O2", outcome: "stale" },
      ],
    };
    assertFinding(compareTwinRuns(run(), twin), "INV-9", "outcomes", /\$\[1\]\.outcome/);
  });

  test("fails when the final state differs", () => {
    const twin: TwinRunView = {
      ...run(),
      finalState: { files: [{ path: "notes/a.md", hash: "c3" }], head: 102n },
    };
    assertFinding(compareTwinRuns(run(), twin), "INV-9", "final-state", /files\[0\]\.hash/);
  });

  test("a sequence is not the same value as its decimal string", () => {
    const twin: TwinRunView = { ...run(), finalState: { files: [], head: "102" } };
    const first: TwinRunView = { ...run(), finalState: { files: [], head: 102n } };
    assertFinding(compareTwinRuns(first, twin), "INV-9", "final-state", /\$\.head/);
  });

  test("fails when a key is present in only one run", () => {
    const twin: TwinRunView = { ...run(), finalState: { files: [], head: 102n, extra: null } };
    const first: TwinRunView = { ...run(), finalState: { files: [], head: 102n } };
    assertFinding(compareTwinRuns(first, twin), "INV-9", "final-state", /\$\.extra/);
  });

  test("reports each part that differs", () => {
    const twin: TwinRunView = { journal: [], outcomes: [], finalState: null };
    const clauses = compareTwinRuns(run(), twin).map((f) => f.clause);
    assert.deepEqual(clauses, ["journal", "outcomes", "final-state"]);
  });
});

describe("INV-11 no blind overwrite", () => {
  test("passes for an edit based on the content it was derived from", () => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("passes for a delete of the content the user saw", () => {
    const w = new World();
    w.delete(A, "O2", "R2", R1);
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("passes for a merge against the server content it read (SP-287)", () => {
    const w = new World();
    w.edit(B, "O2", "R2", C3, R1, C1);
    w.ledger.recordMergeInput({ operationId: op("O3"), serverHash: C3, deviceHash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "merge", hash: C2, role: "device-version" });
    w.commit({ op: "O3b", rev: "R4", kind: "merge", hash: C4, role: "merged" });
    w.decide(A, "O3", "merge", "merged", {
      base: rev("R2"),
      hash: C4,
      revisions: [rev("R3"), rev("R4")],
    });
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("passes when a revision with the same content lies between", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "move", hash: C1, path: path("notes/b.md") });
    w.edit(A, "O3", "R3", C2, R1, C1);
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("a revived edit may have changes after its base (SP-281)", () => {
    const w = new World();
    w.edit(B, "O2", "R2", C3, R1, C1);
    w.delete(B, "O3", "R3", rev("R2"), C3);
    w.userEdit(A, "O4", C2, R1, C1);
    w.commit({ op: "O4", rev: "R4", kind: "revival", hash: C2 });
    w.decide(A, "O4", "edit", "revived", { base: R1, hash: C2, revisions: [rev("R4")] });
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("creates and conflict copies are outside the invariant (SP-288)", () => {
    const w = new World();
    w.decide(A, "O2", "create", "committed", { hash: C2 });
    w.decide(A, "O3", "conflict-copy", "committed", { hash: C2 });
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("server-origin edits are outside the invariant", () => {
    const w = new World();
    w.decide(null, "O2", "edit", "committed", { hash: C2, base: R1 });
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("outcomes that decide nothing are not judged", () => {
    const w = new World();
    w.decide(A, "O2", "edit", "stale", { hash: C2, base: R1 });
    assertClean(checkInv11(w.state, w.ledger));
  });

  test("fails when the named base holds other content than the change came from", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C3 });
    w.userEdit(A, "O3", C2, rev("R2"), C1);
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C2 });
    w.decide(A, "O3", "edit", "committed", { base: rev("R2"), hash: C2, revisions: [rev("R3")] });
    assertFinding(
      checkInv11(w.state, w.ledger),
      "INV-11",
      "base-content",
      /derived from sha256:c1/,
    );
  });

  test("near miss: revived does not excuse a base holding other content (SP-289)", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C3 });
    w.userEdit(A, "O3", C2, rev("R2"), C1);
    w.commit({ op: "O3", rev: "R3", kind: "revival", hash: C2 });
    w.decide(A, "O3", "edit", "revived", { base: rev("R2"), hash: C2, revisions: [rev("R3")] });
    assertFinding(
      checkInv11(w.state, w.ledger),
      "INV-11",
      "base-content",
      /derived from sha256:c1/,
    );
  });

  test("fails when a revision with different content lies between base and commit", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C3 });
    w.edit(A, "O3", "R3", C2, R1, C1);
    assertFinding(checkInv11(w.state, w.ledger), "INV-11", "differing-revision", /R2.*between/);
  });

  test("fails for a delete over a change it never saw", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C3 });
    w.delete(A, "O3", "R3", R1);
    assertFinding(checkInv11(w.state, w.ledger), "INV-11", "differing-revision", /R2/);
  });

  test("fails when the merge's base is not what it merged against", () => {
    const w = new World();
    w.ledger.recordMergeInput({ operationId: op("O3"), serverHash: C3, deviceHash: C2 });
    w.commit({ op: "O3", rev: "R2", kind: "merge", hash: C4, role: "merged" });
    w.decide(A, "O3", "merge", "merged", { base: R1, hash: C4, revisions: [rev("R2")] });
    assertFinding(
      checkInv11(w.state, w.ledger),
      "INV-11",
      "base-content",
      /derived from sha256:c3/,
    );
  });

  test("fails when a merge has no recorded input", () => {
    const w = new World();
    w.commit({ op: "O3", rev: "R2", kind: "merge", hash: C4, role: "merged" });
    w.decide(A, "O3", "merge", "merged", { base: R1, hash: C4, revisions: [rev("R2")] });
    assertFinding(checkInv11(w.state, w.ledger), "INV-11", "unknown-derivation", /no merge input/);
  });

  test("fails when no user ever saved the pushed content", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "O2", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
    assertFinding(checkInv11(w.state, w.ledger), "INV-11", "unknown-derivation", /no user save/);
  });

  test("near miss: a save of that content on another device does not count", () => {
    const w = new World();
    save(w, B, C2);
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "O2", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
    assertFinding(checkInv11(w.state, w.ledger), "INV-11", "unknown-derivation", /no user save/);
  });

  test("fails when the save records nothing it was derived from", () => {
    const w = new World();
    save(w, A, C2, null);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "edit",
      file: F,
      path: null,
      base: R1,
      contentHash: C2,
    });
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "O2", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
    assertFinding(
      checkInv11(w.state, w.ledger),
      "INV-11",
      "unknown-derivation",
      /records no content/,
    );
  });

  test("fails for a delete no user made", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    w.decide(A, "O2", "delete", "committed", { base: R1, revisions: [rev("R2")] });
    assertFinding(checkInv11(w.state, w.ledger), "INV-11", "unknown-derivation", /no user delete/);
  });

  test("fails when the decision names no base", () => {
    const w = new World();
    w.decide(A, "O2", "edit", "committed", { hash: C2 });
    assertFinding(checkInv11(w.state, w.ledger), "INV-11", "no-base", /names no base/);
  });

  test("fails when the base is unknown", () => {
    const w = new World();
    w.decide(A, "O2", "edit", "committed", { hash: C2, base: rev("NOPE") });
    assertFinding(checkInv11(w.state, w.ledger), "INV-11", "unknown-base", /NOPE/);
  });

  test("fails when the decision committed no revision", () => {
    const w = new World();
    w.userEdit(A, "O2", C2, R1, C1);
    w.decide(A, "O2", "edit", "committed", { hash: C2, base: R1 });
    assertFinding(checkInv11(w.state, w.ledger), "INV-11", "no-revision", /committed no revision/);
  });

  test("fails when the base belongs to another file's line", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "G1", kind: "create", hash: C1, file: "G" as typeof F });
    w.userEdit(A, "O3", C2, rev("G1"), C1);
    w.commit({ op: "O3", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "O3", "edit", "committed", { base: rev("G1"), hash: C2, revisions: [rev("R2")] });
    assertFinding(
      checkInv11(w.state, w.ledger),
      "INV-11",
      "base-off-line",
      /outside the file's line/,
    );
  });
});

describe("INV-12 no stale delete over an acknowledged edit", () => {
  test("passes when the delete names the latest revision", () => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.delete(B, "O3", "R3", rev("R2"), C2);
    assertClean(checkInv12(w.state, w.ledger));
  });

  test("passes when only a move lies between the base and the delete", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "move", hash: C1, path: path("notes/b.md") });
    w.delete(B, "O3", "R3", R1);
    assertClean(checkInv12(w.state, w.ledger));
  });

  test("fails when an acknowledged edit lies after the named base", () => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.delete(B, "O3", "R3", R1);
    assertFinding(
      checkInv12(w.state, w.ledger),
      "INV-12",
      "acknowledged-edit",
      /R2.*named base R1/,
    );
  });

  test("fails when a merge lies after the named base", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "merge", hash: C2, role: "merged" });
    w.decide(A, "O2", "merge", "merged", { base: R1, hash: C2, revisions: [rev("R2")] });
    w.delete(B, "O3", "R3", R1);
    assertFinding(checkInv12(w.state, w.ledger), "INV-12", "acknowledged-edit", /R2/);
  });

  test("fails when a revival lies after the named base", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "revival", hash: C2 });
    w.decide(A, "O2", "edit", "revived", { base: R1, hash: C2, revisions: [rev("R2")] });
    w.delete(B, "O3", "R3", R1);
    assertFinding(checkInv12(w.state, w.ledger), "INV-12", "acknowledged-edit", /R2/);
  });

  test("fails for an edit with no recorded decision, because it is committed", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.delete(B, "O3", "R3", R1);
    assertFinding(checkInv12(w.state, w.ledger), "INV-12", "acknowledged-edit", /R2/);
  });

  test("an owner's Accept over an acknowledged edit is caught (SP-303)", () => {
    const w = new World();
    w.userDelete(B, "O2", R1);
    w.decide(B, "O2", "delete", "delete-held", { base: R1, holdId: hold("H1") });
    w.edit(A, "O3", "R2", C2, R1, C1);
    w.ledger.recordOwnerAccept({ holdId: hold("H1"), operationId: op("O4"), observedRevision: R1 });
    w.commit({ op: "O4", rev: "R3", kind: "delete", hash: C1, state: "deleted" });
    assertFinding(checkInv12(w.state, w.ledger), "INV-12", "acknowledged-edit", /R2/);
  });

  test("passes for a web delete naming the revision the owner observed", () => {
    const w = new World();
    w.ledger.recordServerOriginDelete({ origin: "web", file: F, observedRevision: R1 });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", origin: "web" });
    w.decide(null, "O2", "delete", "committed", { base: R1, revisions: [rev("R2")] });
    assertClean(checkInv12(w.state, w.ledger));
  });

  test("fails when a server-origin delete names another revision than the owner observed", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "move", hash: C1, path: path("notes/b.md") });
    w.ledger.recordServerOriginDelete({ origin: "api", file: F, observedRevision: R1 });
    w.commit({ op: "O3", rev: "R3", kind: "delete", hash: C1, state: "deleted", origin: "api" });
    w.decide(null, "O3", "delete", "committed", { base: rev("R2"), revisions: [rev("R3")] });
    assertFinding(checkInv12(w.state, w.ledger), "INV-12", "observed-base", /owner observed R1/);
  });

  // Seed 705 at full length (crash-heavy): two API deletes of one file were issued while the server
  // was down or just before it crashed, and committed nothing. The file was moved, and a third API
  // delete, issued on the new revision, committed naming it.
  test("passes for a server-origin delete issued after earlier ones the server never took in", () => {
    const w = new World();
    w.ledger.recordServerOriginDelete({ origin: "api", file: F, observedRevision: R1 });
    w.commit({ op: "O2", rev: "R2", kind: "move", hash: C1, path: path("notes/b.md") });
    w.ledger.recordServerOriginDelete({ origin: "api", file: F, observedRevision: rev("R2") });
    w.commit({ op: "O3", rev: "R3", kind: "delete", hash: C1, state: "deleted", origin: "api" });
    w.decide(null, "O3", "delete", "committed", { base: rev("R2"), revisions: [rev("R3")] });
    assertClean(checkInv12(w.state, w.ledger));
  });

  test("near miss: a delete naming a revision no issued action observed is reported against the earliest", () => {
    const w = new World();
    w.ledger.recordServerOriginDelete({ origin: "api", file: F, observedRevision: R1 });
    w.commit({ op: "O2", rev: "R2", kind: "move", hash: C1, path: path("notes/b.md") });
    w.commit({ op: "O3", rev: "R3", kind: "move", hash: C1, path: path("notes/c.md") });
    w.ledger.recordServerOriginDelete({ origin: "api", file: F, observedRevision: rev("R3") });
    w.commit({ op: "O4", rev: "R4", kind: "delete", hash: C1, state: "deleted", origin: "api" });
    w.decide(null, "O4", "delete", "committed", { base: rev("R2"), revisions: [rev("R4")] });
    assertFinding(checkInv12(w.state, w.ledger), "INV-12", "observed-base", /owner observed R1/);
  });

  test("near miss: a delete naming the stale revision an earlier issued action observed, over an acknowledged edit, is caught", () => {
    const w = new World();
    w.ledger.recordServerOriginDelete({ origin: "api", file: F, observedRevision: R1 });
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.ledger.recordServerOriginDelete({ origin: "api", file: F, observedRevision: rev("R2") });
    w.commit({ op: "O3", rev: "R3", kind: "delete", hash: C2, state: "deleted", origin: "api" });
    w.decide(null, "O3", "delete", "committed", { base: R1, revisions: [rev("R3")] });
    assertFinding(checkInv12(w.state, w.ledger), "INV-12", "acknowledged-edit", /R2/);
  });

  test("near miss: one issued delete explains one commit, so a second commit naming the same revision is reported", () => {
    const w = new World();
    w.ledger.recordServerOriginDelete({ origin: "api", file: F, observedRevision: R1 });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", origin: "api" });
    w.decide(null, "O2", "delete", "committed", { base: R1, revisions: [rev("R2")] });
    w.commit({ op: "O3", rev: "R3", kind: "delete", hash: C1, state: "deleted", origin: "api" });
    w.decide(null, "O3", "delete", "committed", { base: R1, revisions: [rev("R3")] });
    assertFinding(
      checkInv12(w.state, w.ledger),
      "INV-12",
      "no-observation",
      /no owner observation/,
    );
  });

  test("fails when a server-origin delete has no recorded observation", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", origin: "web" });
    w.decide(null, "O2", "delete", "committed", { base: R1, revisions: [rev("R2")] });
    assertFinding(
      checkInv12(w.state, w.ledger),
      "INV-12",
      "no-observation",
      /no owner observation/,
    );
  });

  test("fails when an owner's Accept names another revision than the owner observed", () => {
    const w = new World();
    w.userDelete(B, "O2", R1);
    w.decide(B, "O2", "delete", "delete-held", { base: R1, holdId: hold("H1") });
    w.ledger.recordOwnerAccept({
      holdId: hold("H1"),
      operationId: op("O3"),
      observedRevision: rev("R9"),
    });
    w.commit({ op: "O3", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    assertFinding(checkInv12(w.state, w.ledger), "INV-12", "observed-base", /owner observed R9/);
  });

  test("fails when the delete names no base", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", origin: "web" });
    w.ledger.recordServerOriginDelete({ origin: "web", file: F, observedRevision: R1 });
    assertFinding(checkInv12(w.state, w.ledger), "INV-12", "no-base", /names no base/);
  });

  test("fails when the named base is not in the file's line", () => {
    const w = new World();
    w.delete(A, "O2", "R2", rev("ELSEWHERE"));
    assertFinding(checkInv12(w.state, w.ledger), "INV-12", "base-off-line", /ELSEWHERE/);
  });
});
