/** True state is read from the doubles' durable layers exactly, and compared exactly. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, EpochId, FileId, RevisionId, Seq, VaultPath } from "@obsidockd/protocol";
import { sha256ContentHash, utf8Encode } from "@obsidockd/protocol";
import { InMemoryServerStore } from "@obsidockd/server-core/testing";
import { GhostLedger } from "#src/ghost/ledger.js";
import { latestRevisions } from "#src/invariants/shared.js";
import {
  blobBytes,
  liveRevisionsAt,
  localHash,
  newDeviceDisk,
  newServerDisk,
  newVaultDisk,
  readTrueDevice,
  readTrueServer,
  retainedRevisionFacts,
  revisionHash,
  SCRIPTED_VAULT,
  serverHead,
  serverRecords,
  snapshotTables,
  trueBlob,
} from "#src/truth.js";

const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
const V = SCRIPTED_VAULT;
const hash = (text: string): ContentHash => sha256ContentHash(utf8Encode(text));
const F = "F" as FileId;
const G = "G" as FileId;
const P = "notes/a.md" as VaultPath;

function revision(
  id: string,
  file: FileId,
  ordinal: number,
  seq: bigint,
  text: string,
  extra: Record<string, unknown> = {},
) {
  return {
    revisionId: id as RevisionId,
    fileId: file,
    fileOrdinal: ordinal,
    contentHash: hash(text),
    path: P,
    state: "live",
    origin: "device",
    role: "current",
    seq: seq as Seq,
    operationId: `op-${id}`,
    ...extra,
  };
}

function diskWith(revisions: ReturnType<typeof revision>[]) {
  const disk = newServerDisk(EPOCH);
  for (const r of revisions) disk.tables.revisions.set(r.revisionId, r as never);
  return disk;
}

describe("the server's records, as INV-8 compares them", () => {
  const withDevice = (fields: Record<string, unknown>) => {
    const disk = newServerDisk(EPOCH);
    disk.tables.devices.set("A", {
      deviceId: "A",
      lastContactAt: null,
      lastRejection: null,
      currentLineage: null,
      lastCounter: 1n,
      lastRequestDigest: null,
      lastDeclaredCursor: null,
      cursorAdvancedAt: null,
      ...fields,
    } as never);
    return serverRecords(disk).deviceRecords[0];
  };

  test("every value is kept, and a missing field differs from a null one only by absence", () => {
    const view = withDevice({ flags: ["x"], reconcileOpen: false, digest: new Uint8Array([1, 2]) });
    assert.deepEqual(view?.other, { digest: "0102", flags: ["x"], reconcileOpen: false });
    assert.deepEqual(view?.nonce, {
      currentLineage: null,
      lastCounter: 1n,
      lastRequestDigest: null,
    });
    assert.deepEqual(withDevice({ gone: undefined })?.other, {});
    assert.deepEqual(withDevice({ nested: { a: null, b: 2 } })?.other, {
      nested: { a: null, b: 2 },
    });
  });

  test("records are listed in a fixed order", () => {
    const disk = diskWith([revision("R2", F, 2, 2n, "b"), revision("R1", F, 1, 1n, "a")]);
    const records = serverRecords(disk).revisions as { revisionId: string }[];
    assert.deepEqual(
      records.map((r) => r.revisionId),
      ["R1", "R2"],
    );
  });
});

describe("what retention may see of the store", () => {
  test("each fact is read from the store at this moment", () => {
    const disk = diskWith([
      revision("R1", F, 1, 1n, "same"),
      revision("R2", F, 2, 5n, "other"),
      revision("R3", G, 1, 3n, "same"),
    ]);
    disk.retentionFloors.set(V, 3n as Seq);
    disk.tables.files.set(G, { fileId: G, conflictCopyOf: { fileId: F } } as never);
    disk.tables.holds.set("H1", { fileId: F, state: "pending" } as never);
    disk.tables.holds.set("H2", { fileId: G, state: "accepted" } as never);
    disk.tables.pins.set("p", hash("same") as never);
    disk.tables.undoPoints.set("U1", {
      vaultId: V,
      position: { seq: 1n },
    } as never);
    disk.tables.undoPoints.set("U2", {
      vaultId: "another-vault",
      position: { seq: 3n },
    } as never);
    const facts = retainedRevisionFacts(disk, V, hash("same"));
    assert.deepEqual(facts, [
      {
        revisionId: "R1",
        file: F,
        path: P,
        belowFloor: true,
        current: false,
        conflictCopy: false,
        heldDelete: true,
        pinned: true,
        undoPoint: true,
      },
      {
        revisionId: "R3",
        file: G,
        path: P,
        belowFloor: false,
        current: true,
        conflictCopy: true,
        heldDelete: false,
        pinned: true,
        undoPoint: false,
      },
    ]);
  });

  test("a revision exactly at the floor is not below it", () => {
    const disk = diskWith([revision("R1", F, 1, 3n, "same")]);
    disk.retentionFloors.set(V, 3n as Seq);
    assert.equal(retainedRevisionFacts(disk, V, hash("same"))[0]?.belowFloor, false);
  });

  test("the newest revision is the highest ordinal, whatever order the store lists them in", () => {
    const disk = diskWith([revision("R2", F, 2, 2n, "same"), revision("R1", F, 1, 1n, "same")]);
    const facts = retainedRevisionFacts(disk, V, hash("same"));
    assert.deepEqual(
      facts.map((f) => [f.revisionId, f.current]),
      [
        ["R1", false],
        ["R2", true],
      ],
    );
  });

  test("the files live at a position, and the head", () => {
    const disk = diskWith([
      revision("R1", F, 1, 1n, "a"),
      revision("R2", F, 2, 3n, "b"),
      revision("G1", G, 1, 2n, "c", { state: "deleted" }),
    ]);
    assert.deepEqual(liveRevisionsAt(disk, 2n as Seq), ["R1"]);
    assert.deepEqual(liveRevisionsAt(disk, 3n as Seq), ["R2"]);
    const reversed = diskWith([revision("R2", F, 2, 3n, "b"), revision("R1", F, 1, 1n, "a")]);
    assert.deepEqual(liveRevisionsAt(reversed, 3n as Seq), ["R2"]);
    assert.equal(serverHead(disk), 0n);
    disk.tables.vaults.set(V, { head: 7n } as never);
    assert.equal(serverHead(disk), 7n);
    assert.equal(revisionHash(disk, "R2" as RevisionId), hash("b"));
    assert.equal(revisionHash(disk, "R9" as RevisionId), null);
  });

  test("bytes are found by their hash only", () => {
    const disk = newServerDisk(EPOCH);
    disk.tables.blobs.set(`${V}\u0000${hash("a")}`, utf8Encode("a"));
    assert.deepEqual(trueBlob(disk, hash("a")), {
      contentHash: hash("a"),
      readable: true,
      bytesHash: hash("a"),
    });
    assert.equal(trueBlob(disk, hash("b")), null);
    assert.deepEqual(blobBytes(disk, hash("a")), utf8Encode("a"));
    assert.equal(blobBytes(disk, hash("b")), null);
  });

  test("a copy of the tables is not changed by later writes", () => {
    const disk = newServerDisk(EPOCH);
    const copy = snapshotTables(disk);
    disk.tables.revisions.set("R1", revision("R1", F, 1, 1n, "a") as never);
    disk.tables.diskChanged.add("x");
    assert.equal(copy.revisions.size, 0);
    assert.equal(copy.diskChanged.size, 0);
    assert.equal(copy.meta, disk.tables.meta);
  });
});

describe("the true server", () => {
  test("revisions are ordered by sequence, then ordinal, then ID, with their epoch", () => {
    const disk = diskWith([
      revision("Rb", G, 1, 2n, "x"),
      revision("Ra", F, 2, 2n, "y"),
      revision("Rc", F, 1, 2n, "z"),
      revision("Rd", G, 2, 1n, "w"),
    ]);
    const ledger = new GhostLedger();
    const server = readTrueServer(disk, new InMemoryServerStore({}, disk), ledger);
    assert.deepEqual(
      server.revisions.map((r) => r.revisionId),
      ["Rd", "Rb", "Rc", "Ra"],
    );
    assert.ok(server.revisions.every((r) => r.epoch === EPOCH && r.entryKind === "edit"));
  });

  test("an entry's epoch comes from commits of this history only", () => {
    const disk = diskWith([revision("R1", F, 1, 1n, "x")]);
    disk.tables.entries.set("1", { seq: 1n, kind: "create", operationId: "op-R1" } as never);
    const ledger = new GhostLedger();
    ledger.identity.seedOperation("op-R1" as never);
    ledger.recordCommit({
      epoch: "old-epoch" as EpochId,
      seq: 1n as Seq,
      check: "c" as never,
      kind: "create",
      operationId: "op-R1" as never,
      revisions: [],
      plainChangePaths: [],
    });
    const store = new InMemoryServerStore({}, disk);
    assert.equal(readTrueServer(disk, store, ledger).journal[0]?.epoch, "old-epoch");
    ledger.recordRollback({ removedRevisions: [], removedHashes: [], removedUndoPoints: [] });
    assert.equal(readTrueServer(disk, store, ledger).journal[0]?.epoch, EPOCH);
    assert.equal(readTrueServer(disk, store, ledger).revisions[0]?.entryKind, "create");
  });
});

describe("the true device", () => {
  test("items, queue and files are listed in a fixed order", () => {
    const store = newDeviceDisk();
    store.tables.held.set("h" as never, { path: P, fileId: null, contentHash: hash("a") } as never);
    store.tables.blocked.set("b" as never, { path: P, fileId: F, contentHash: hash("a") } as never);
    store.tables.missing.set("m" as never, { path: "a.md", fileId: G } as never);
    const item = (id: string, position: number, target: unknown) => ({
      operationId: id,
      position,
      kind: "edit",
      target,
      contentHash: null,
      deviceVersionHash: null,
    });
    store.tables.queue.set(
      "q2" as never,
      item("q2", 2, { kind: "queued", operationId: "q1" }) as never,
    );
    store.tables.queue.set("q1" as never, item("q1", 1, { kind: "path", path: P }) as never);
    store.tables.queue.set("q0" as never, item("q0", 2, { kind: "file", file: F }) as never);
    store.tables.queue.set(
      "q3" as never,
      item("q3", 3, { kind: "queued", operationId: "gone" }) as never,
    );
    store.tables.queue.set(
      "q4" as never,
      item("q4", 4, { kind: "queued", operationId: "q4" }) as never,
    );
    const vault = newVaultDisk();
    vault.files.set("z.md" as VaultPath, { bytes: utf8Encode("z") } as never);
    vault.files.set(P, { bytes: utf8Encode("a") } as never);
    const device = readTrueDevice("A", store, vault, []);
    assert.deepEqual(
      device.items.map((i) => `${i.path}/${i.kind}`),
      ["a.md/missing", `${P}/blocked`, `${P}/held`],
    );
    assert.deepEqual(
      device.queue.map((q) => [q.operationId, q.file, q.path]),
      [
        ["q1", null, P],
        ["q0", F, null],
        ["q2", null, P],
        ["q3", null, null],
        ["q4", null, null],
      ],
    );
    assert.deepEqual(
      device.files.map((f) => f.path),
      [P, "z.md"],
    );
    assert.equal(localHash(vault, P), hash("a"));
    assert.equal(localHash(vault, "none.md" as VaultPath), null);
  });
});

describe("a file's newest revision when a faulty store repeats an ordinal", () => {
  const facts = (revisions: ReturnType<typeof revision>[]) =>
    retainedRevisionFacts(diskWith(revisions), V, hash("same"))
      .filter((fact) => fact.current)
      .map((fact) => fact.revisionId);

  test("the later sequence wins, whatever the order the store lists them in", () => {
    const early = revision("R1", F, 1, 1n, "same");
    const late = revision("R2", F, 1, 2n, "same");
    assert.deepEqual(facts([early, late]), ["R2"]);
    assert.deepEqual(facts([late, early]), ["R2"]);
    assert.deepEqual(liveRevisionsAt(diskWith([early, late]), 5n as Seq), ["R2"]);
    assert.deepEqual(liveRevisionsAt(diskWith([late, early]), 5n as Seq), ["R2"]);
  });

  test("at one sequence the higher ID wins, whatever the order", () => {
    const low = revision("R1", F, 1, 1n, "same");
    const high = revision("R2", F, 1, 1n, "same");
    assert.deepEqual(facts([low, high]), ["R2"]);
    assert.deepEqual(facts([high, low]), ["R2"]);
    assert.deepEqual(liveRevisionsAt(diskWith([high, low]), 5n as Seq), ["R2"]);
    assert.deepEqual(liveRevisionsAt(diskWith([low, high]), 5n as Seq), ["R2"]);
  });

  test("a higher ordinal still wins over a later sequence", () => {
    const first = revision("R1", F, 2, 1n, "same");
    const second = revision("R2", F, 1, 2n, "same");
    assert.deepEqual(facts([first, second]), ["R1"]);
    assert.deepEqual(liveRevisionsAt(diskWith([first, second]), 5n as Seq), ["R1"]);
  });
});

describe("the checkers' view of a file's current revision", () => {
  const trueRevision = (id: string, ordinal: number, seq: bigint) =>
    ({
      revisionId: id,
      file: F,
      ordinal,
      contentHash: hash(id),
      path: P,
      state: "live",
      origin: "device",
      role: "current",
      entryKind: "edit",
      seq,
      epoch: EPOCH,
      operationId: `op-${id}`,
    }) as never;
  const current = (...revisions: never[]) =>
    latestRevisions({ revisions } as never).get(F)?.revisionId;

  test("the higher ordinal, then the later sequence, then the higher ID", () => {
    assert.equal(current(trueRevision("R1", 2, 1n), trueRevision("R2", 1, 2n)), "R1");
    assert.equal(current(trueRevision("R1", 1, 1n), trueRevision("R2", 2, 1n)), "R2");
    assert.equal(current(trueRevision("R1", 1, 1n), trueRevision("R2", 1, 2n)), "R2");
    assert.equal(current(trueRevision("R2", 1, 2n), trueRevision("R1", 1, 1n)), "R2");
    assert.equal(current(trueRevision("R1", 1, 1n), trueRevision("R2", 1, 1n)), "R2");
    assert.equal(current(trueRevision("R2", 1, 1n), trueRevision("R1", 1, 1n)), "R2");
  });
});
