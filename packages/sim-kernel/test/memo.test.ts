/**
 * The kernel's checkpoint memo changes how much is read and checked, never what is found.
 *
 * True state read with the memo equals a fresh read after every kind of table change. And the
 * invariants run with the memo find, at each checkpoint, exactly the findings a full run finds that
 * no earlier checkpoint found, in the same order, and nothing a full run does not find. That is all
 * the checkpoint records, because it keeps each finding once.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, EpochId, RevisionId, Seq } from "@obsidockd/protocol";
import { sha256ContentHash, utf8Encode } from "@obsidockd/protocol";
import { InMemoryServerStore, type ServerStoreDisk } from "@obsidockd/server-core/testing";
import { GhostLedger, type UserSave } from "#src/ghost/ledger.js";
import {
  checkInv5,
  checkRunInvariants,
  type InvariantFinding,
  type TrueState,
} from "#src/invariants/index.js";
import { acknowledgedAfter, acknowledgementsByRoot } from "#src/invariants/shared.js";
import { CheckpointMemo, NO_MEMO } from "#src/memo.js";
import { newServerDisk, readTrueServer, SCRIPTED_VAULT, serverRecords } from "#src/truth.js";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  E1,
  E2,
  F,
  file,
  op,
  P,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
const OTHER_EPOCH = "22222222-2222-4222-8222-222222222222" as EpochId;
const V = SCRIPTED_VAULT;
const hash = (text: string): ContentHash => sha256ContentHash(utf8Encode(text));
const G = file("G");

type Tables = ServerStoreDisk["tables"];
type TableName = Exclude<keyof Tables, "meta">;

/** Writes the way the store does: the table is replaced, never changed in place. */
function put(disk: ServerStoreDisk, table: TableName, key: string, value: unknown): void {
  const next = new Map(disk.tables[table] as Map<unknown, unknown>);
  next.set(key, value);
  disk.tables = { ...disk.tables, [table]: next };
}

function remove(disk: ServerStoreDisk, table: TableName, key: string): void {
  const next = new Map(disk.tables[table] as Map<unknown, unknown>);
  next.delete(key);
  disk.tables = { ...disk.tables, [table]: next };
}

function revision(id: string, fileId: typeof F, ordinal: number, seq: bigint, text: string) {
  return {
    revisionId: id as RevisionId,
    fileId,
    fileOrdinal: ordinal,
    contentHash: hash(text),
    path: P,
    state: "live",
    origin: "device",
    role: "current",
    seq: seq as Seq,
    operationId: `op-${id}`,
  };
}

describe("true state read with the memo", () => {
  const disk = newServerDisk(EPOCH);
  const store = new InMemoryServerStore({}, disk);
  const ledger = new GhostLedger();
  const memo = new CheckpointMemo();

  const same = (label: string): void => {
    assert.deepEqual(
      readTrueServer(disk, store, ledger, memo),
      readTrueServer(disk, store, ledger),
      label,
    );
    assert.deepEqual(serverRecords(disk, memo), serverRecords(disk), label);
  };
  const entry = (seq: bigint, kind = "edit", operation = `op-${seq}`) => {
    put(disk, "entries", `${V}\u0000${seq}`, { vaultId: V, seq, kind, operationId: operation });
    put(disk, "positions", `${V}\u0000${seq}`, { vaultId: V, seq, check: `check-${seq}` });
  };
  const commit = (seq: bigint, id: string, epoch = EPOCH) =>
    ledger.recordCommit({
      epoch,
      seq: seq as Seq,
      check: `check-${seq}` as never,
      kind: "edit",
      operationId: op(`op-${id}`),
      revisions: [
        {
          revisionId: rev(id),
          file: F,
          ordinal: 1,
          contentHash: hash(id),
          path: P,
          state: "live",
          origin: "device",
          role: "current",
        },
      ],
      plainChangePaths: [],
    });
  const addRevision = (r: ReturnType<typeof revision>) => put(disk, "revisions", r.revisionId, r);
  const record = (id: string, outcome = "committed") =>
    put(disk, "operations", `${V}\u0000${id}`, {
      vaultId: V,
      operationId: id,
      outcome,
      result: {},
    });
  const pending = (seq: bigint, ordinal: number, vault: string = V) =>
    put(disk, "pending", `${vault}\u0000${seq}\u0000${ordinal}`, {
      vaultId: vault,
      seq,
      fileId: F,
      ordinal,
      action: "write",
      fromPath: null,
      toPath: P,
      contentHash: hash("p"),
      state: "pending",
      preservedDiskHashes: [],
    });

  test("every change to the tables or the ledger reads as a fresh read does", () => {
    same("empty");
    entry(1n, "create");
    entry(2n);
    commit(1n, "R1");
    commit(2n, "R2");
    addRevision(revision("R1", F, 1, 1n, "a"));
    addRevision(revision("R2", F, 2, 2n, "b"));
    record("op-b");
    record("op-a");
    pending(2n, 0);
    pending(1n, 0);
    pending(1n, 1, "another-vault");
    same("first rows");
    same("nothing changed");
    entry(3n);
    commit(3n, "R3");
    addRevision(revision("R3", F, 3, 3n, "c"));
    record("op-c");
    pending(3n, 0);
    same("rows added at the end");
    addRevision(revision("R0", G, 1, 2n, "g"));
    same("a revision that sorts before the last");
    addRevision(revision("R5", G, 2, 5n, "g2"));
    same("a revision past the last row");
    entry(4n);
    same("an entry for a sequence a revision already has");
    put(disk, "positions", `${V}\u0000${2n}`, { vaultId: V, seq: 2n, check: "other" });
    same("a position rewritten");
    put(disk, "positions", `${V}\u0000x${1n}`, { vaultId: V, seq: 1n, check: "again" });
    same("a new position for an old sequence");
    commit(2n, "R2b", OTHER_EPOCH);
    same("a commit at an old sequence");
    commit(9n, "R1");
    same("a commit naming a revision already read");
    entry(0n, "create");
    same("an entry before the first");
    entry(10n);
    commit(10n, "R10");
    addRevision(revision("R7", G, 3, 7n, "g3"));
    same("a revision after the last one but at or below the highest row");
    remove(disk, "entries", `${V}\u0000${1n}`);
    same("an entry removed");
    record("op-a", "merged");
    same("a record rewritten");
    put(disk, "operations", `${V}\u0000dup`, {
      vaultId: V,
      operationId: "op-c",
      outcome: "committed",
      result: {},
    });
    same("a second record of one operation, after the first in order");
    pending(1n, 2);
    same("a plain change between two others");
    disk.tables = { ...disk.tables, meta: { ...disk.tables.meta, currentEpoch: OTHER_EPOCH } };
    same("a new epoch");
    ledger.recordRollback({
      removedRevisions: [rev("R3")],
      removedHashes: [],
      removedUndoPoints: [],
    });
    same("a rollback");
  });

  test("without the memo every read is a fresh one", () => {
    const local = newServerDisk(EPOCH);
    local.tables.entries.set("1", { seq: 1n, kind: "create", operationId: "o" } as never);
    const localStore = new InMemoryServerStore({}, local);
    assert.equal(readTrueServer(local, localStore, ledger, NO_MEMO).journal.length, 1);
    local.tables.entries.set("2", { seq: 2n, kind: "edit", operationId: "p" } as never);
    assert.equal(readTrueServer(local, localStore, ledger, NO_MEMO).journal.length, 2);
  });
});

describe("true state read with the memo, row by row", () => {
  const setUp = () => {
    const disk = newServerDisk(EPOCH);
    const store = new InMemoryServerStore({}, disk);
    const ledger = new GhostLedger();
    const memo = new CheckpointMemo();
    const read = () => readTrueServer(disk, store, ledger, memo);
    const fresh = () => readTrueServer(disk, store, ledger);
    const entry = (seq: bigint, kind = "edit", key = `${seq}`) => {
      put(disk, "entries", key, { vaultId: V, seq, kind, operationId: `op-${seq}` });
      put(disk, "positions", key, { vaultId: V, seq, check: `check-${key}` });
    };
    const commit = (seq: bigint, id: string, epoch = EPOCH) =>
      ledger.recordCommit({
        epoch,
        seq: seq as Seq,
        check: `check-${seq}` as never,
        kind: "edit",
        operationId: op(`op-${id}`),
        revisions: [],
        plainChangePaths: [],
      });
    return { disk, store, ledger, read, fresh, entry, commit };
  };

  test("rows kept are the same objects, and a list with nothing new is the same list", () => {
    const { disk, read, fresh, entry } = setUp();
    entry(1n);
    put(disk, "revisions", "R1", revision("R1", F, 1, 1n, "a"));
    const first = read();
    const again = read();
    assert.equal(again.journal, first.journal);
    assert.equal(again.revisions, first.revisions);
    assert.equal(again.operationRecords, first.operationRecords);
    assert.equal(again.plainChanges, first.plainChanges);
    entry(2n);
    const grown = read();
    assert.equal(grown.journal[0], first.journal[0], "the first row was kept");
    assert.equal(grown.revisions, first.revisions, "no revision was added");
    assert.deepEqual(grown, fresh());
  });

  test("anything new at the highest sequence read so far reads every row again", () => {
    const changes: [string, (s: ReturnType<typeof setUp>) => void][] = [
      ["a commit in another epoch", (s) => s.commit(3n, "late", OTHER_EPOCH)],
      [
        "a position under a new key",
        (s) => put(s.disk, "positions", "x", { vaultId: V, seq: 3n, check: "x" }),
      ],
      [
        "an entry under a new key",
        (s) =>
          put(s.disk, "entries", "y", { vaultId: V, seq: 3n, kind: "merge", operationId: "op-y" }),
      ],
    ];
    for (const [label, change] of changes) {
      const s = setUp();
      s.entry(3n, "edit");
      s.commit(3n, "R3");
      put(s.disk, "revisions", "R3", revision("R3", F, 1, 3n, "c"));
      s.read();
      change(s);
      assert.deepEqual(s.read(), s.fresh(), label);
    }
  });

  test("operation records and plain changes keep the store's order, and only this vault's", () => {
    const { disk, read } = setUp();
    read();
    put(disk, "operations", "1", {
      vaultId: V,
      operationId: "op-b",
      outcome: "committed",
      result: {},
    });
    put(disk, "operations", "2", {
      vaultId: V,
      operationId: "op-a",
      outcome: "committed",
      result: {},
    });
    read();
    put(disk, "operations", "3", {
      vaultId: V,
      operationId: "op-b",
      outcome: "merged",
      result: {},
    });
    const change = (seq: bigint, ordinal: number, fileId: string, vaultId = V) => ({
      vaultId,
      seq,
      fileId,
      ordinal,
      action: "write",
      fromPath: null,
      toPath: P,
      contentHash: hash(fileId),
      state: "pending",
      preservedDiskHashes: [],
    });
    put(disk, "pending", "1", change(2n, 0, "G"));
    put(disk, "pending", "2", change(1n, 1, "F"));
    put(disk, "pending", "3", change(1n, 0, "H"));
    put(disk, "pending", "4", change(1n, 0, "F", "another-vault"));
    put(disk, "pending", "5", change(1n, 1, "E"));
    const server = read();
    assert.deepEqual(
      server.operationRecords.map((r) => `${r.operationId}=${r.outcome}`),
      ["op-a=committed", "op-b=committed", "op-b=merged"],
    );
    assert.deepEqual(
      server.plainChanges.map(
        (c) => `${c.seq}/${c.ordinal}/${String(c.contentHash === hash("E"))}`,
      ),
      ["1/0/false", "1/1/true", "1/1/false", "2/0/false"],
    );
  });

  test("plain files are read again when the storage changed, and every time without one", () => {
    const owned = setUp();
    owned.store.userWrite(V, P, utf8Encode("one"));
    assert.deepEqual(owned.read().plainFiles, [
      { path: P, kind: "file", contentHash: hash("one") },
    ]);
    owned.store.userWrite(V, P, utf8Encode("two"));
    assert.deepEqual(owned.read().plainFiles, [
      { path: P, kind: "file", contentHash: hash("two") },
    ]);

    const io = owned.disk.ownedStorage as NonNullable<ServerStoreDisk["ownedStorage"]>;
    const disk = { ...newServerDisk(EPOCH), ownedStorage: null };
    const store = new InMemoryServerStore({ io }, disk);
    const memo = new CheckpointMemo();
    const plainHash = () =>
      readTrueServer(disk, store, owned.ledger, memo).plainFiles.map((plain) =>
        plain.kind === "file" ? plain.contentHash : null,
      );
    store.userWrite(V, P, utf8Encode("three"));
    assert.deepEqual(plainHash(), [hash("three")]);
    store.userWrite(V, P, utf8Encode("four"));
    assert.deepEqual(plainHash(), [hash("four")]);
  });
});

/** The state as the kernel hands it over: every list new, every row the one it was. */
function snapshot(state: TrueState): TrueState {
  const copy = (value: unknown): unknown =>
    Array.isArray(value)
      ? [...value]
      : value !== null && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]),
          )
        : value;
  return {
    ...state,
    server: copy(state.server) as TrueState["server"],
    devices: state.devices.map((device) => copy(device) as TrueState["devices"][number]),
  };
}

const keyOf = (f: InvariantFinding): string => `${f.invariant}|${f.clause}|${f.message}`;

/** Checks one checkpoint, both ways, and returns what the memo found. */
function judge(w: World, memo: CheckpointMemo, seen: Set<string>): string[] {
  const state = snapshot(w.state as TrueState);
  const full = checkRunInvariants(state, w.ledger).map(keyOf);
  const found = checkRunInvariants(state, w.ledger, memo).map(keyOf);
  for (const key of found) assert.ok(full.includes(key), `the memo found more: ${key}`);
  const fresh = full.filter((key) => !seen.has(key));
  assert.deepEqual(
    found.filter((key) => !seen.has(key)),
    fresh,
  );
  for (const key of full) seen.add(key);
  return fresh;
}

describe("invariants run with the memo", () => {
  test("find what a full run newly finds, at every checkpoint, in its order", () => {
    const w = new World();
    const memo = new CheckpointMemo();
    const seen = new Set<string>();
    const step = (change: () => void): string[] => {
      change();
      return judge(w, memo, seen);
    };

    step(() => w.commit({ op: "O1", rev: "R1", kind: "create", hash: C1 }));
    step(() => {});
    step(() => w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 }));
    // The same operation again, and a sequence issued twice with one check.
    assert.ok(
      step(() =>
        w.commit({ op: "O2", rev: "R3", kind: "edit", hash: C3, seq: 2n, check: "check-2-R2" }),
      ).length > 0,
    );
    // Decisions: two outcomes for one operation, and a record that differs, added later.
    step(() => {
      w.decide(A, "O4", "edit", "committed");
      w.decide(A, "O4", "edit", "stale");
      w.decide(A, "O5", "edit", "stale");
      w.decide(A, "O6", "edit", "content-missing");
      w.decide(A, "O7", "edit", "committed", { epoch: E2 });
    });
    step(() => {
      w.state.server.operationRecords.push({ operationId: op("O5"), outcome: "committed" });
    });
    step(() => {
      w.state.server.operationRecords.push({ operationId: op("O3"), outcome: "committed" });
    });
    step(() => {
      const records = w.state.server.operationRecords;
      records.splice(0, records.length, { operationId: op("O4"), outcome: "merged" });
    });
    step(() => {
      w.state.server.operationRecords.push({ operationId: op("O4"), outcome: "stale" });
    });
    step(() => {
      w.state.server.operationRecords.push({ operationId: op("O9"), outcome: "retry-later" });
    });
    // A send after its commit, and a revision the ledger never saw.
    step(() => {
      w.ledger.recordOperationSent({
        device: A,
        operationId: op("O1"),
        kind: "create",
        file: null,
        path: P,
        base: null,
        contentHash: C1,
      } as never);
    });
    step(() => {
      w.state.server.revisions.push({
        ...w.state.server.revisions[0],
        revisionId: rev("GHOST"),
      } as never);
    });
    // The journal: an operation twice, out of order, and an entry that left.
    step(() => {
      const first = w.state.server.journal[0] as TrueState["server"]["journal"][number];
      w.state.server.journal.push({ ...first, seq: 1n as Seq });
    });
    step(() => {
      w.state.server.journal.splice(0, 1);
    });
    step(() => w.ledger.recordJournalCompaction({ seq: 9n as Seq, operationId: op("O9") }));
    // Applies out of order on each device, and a reconcile that resets them.
    step(() => {
      w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 5n as Seq });
      w.ledger.recordEntryApplied({ device: B, epoch: E1, seq: 5n as Seq });
      w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 4n as Seq });
    });
    step(() => w.ledger.recordEntryApplied({ device: B, epoch: E1, seq: 3n as Seq }));
    step(() => w.ledger.recordReconcileFinished(A));
    step(() => w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 2n as Seq }));
    // A hold that stops sequences, then a commit after it.
    step(() => w.ledger.recordSyncHold("sequence-exhausted"));
    step(() => w.commit({ op: "O8", rev: "R8", kind: "edit", hash: C2 }));
    // A delete with no user delete behind it, and a rollback.
    step(() => w.commit({ op: "O10", rev: "R10", kind: "delete", hash: C1, state: "deleted" }));
    step(() =>
      w.ledger.recordRollback({
        removedRevisions: [rev("R8")],
        removedHashes: [],
        removedUndoPoints: [],
      }),
    );
    step(() => w.decide(B, "O11", "edit", "committed"));
    step(() => w.commit({ op: "O12", rev: "R12", kind: "edit", hash: C3 }));
    assert.ok(seen.size > 5, "the steps found something to compare");
  });
});

const clauses = (findings: readonly InvariantFinding[]): string[] =>
  findings.map((f) => `${f.clause}: ${f.message}`);

describe("INV-5 with the memo", () => {
  test("judges each decision once, and again only when its operation gains a record", () => {
    const w = new World();
    const memo = new CheckpointMemo();
    const check = () => clauses(checkInv5(snapshot(w.state as TrueState), w.ledger, memo));
    const records = w.state.server.operationRecords;

    w.decide(A, "O4", "edit", "committed");
    w.decide(A, "O4", "edit", "stale");
    assert.deepEqual(check(), ["two-outcomes: operation O4 was decided committed and then stale"]);
    assert.deepEqual(check(), [], "nothing changed");

    records.push({ operationId: op("O9"), outcome: "committed" });
    assert.deepEqual(check(), [], "a record for an operation no decision named");

    records.push({ operationId: op("O4"), outcome: "merged" });
    assert.deepEqual(check(), [
      "record-differs: operation O4 was decided committed but its record holds merged",
      "record-differs: operation O4 was decided stale but its record holds merged",
    ]);
    assert.deepEqual(check(), []);

    w.decide(A, "O9", "edit", "stale");
    assert.deepEqual(check(), [
      "record-differs: operation O9 was decided stale but its record holds committed",
    ]);

    const first = records.findIndex((record) => record.operationId === op("O9"));
    records.splice(first, 1, { operationId: op("O9"), outcome: "stale" });
    assert.deepEqual(
      check(),
      [
        "record-differs: operation O4 was decided committed but its record holds merged",
        "two-outcomes: operation O4 was decided committed and then stale",
        "record-differs: operation O4 was decided stale but its record holds merged",
      ],
      "a record that changed judges every decision again",
    );
    assert.deepEqual(check(), []);

    w.ledger.recordRollback({ removedRevisions: [], removedHashes: [], removedUndoPoints: [] });
    assert.ok(
      check().includes("two-outcomes: operation O4 was decided committed and then stale"),
      "a new generation judges every decision again",
    );
  });
});

describe("acknowledgements by duty root", () => {
  test("an acknowledgement of an earlier version with the same bytes does not discharge a later one", () => {
    const w = new World();
    w.commit({ op: "O1", rev: "R1", kind: "create", hash: C1 });
    w.userEdit(A, "O2", C2, R1, C1);
    const save = (hash: ContentHash) =>
      w.ledger.recordUserSave({
        device: A,
        path: P,
        contentHash: hash,
        derivedFromHash: null,
        priorLocalHash: null,
      });
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "O2", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
    // The server moves on, so it no longer holds these bytes as F's current revision.
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C4 });
    save(C3);
    const later = save(C2);
    w.acknowledge(A, "O2", "committed", rev("R2"), C2);
    const indexed = acknowledgementsByRoot(w.ledger);
    assert.equal(acknowledgedAfter(w.ledger, later), false);
    assert.equal(acknowledgedAfter(w.ledger, later, Number.POSITIVE_INFINITY, indexed), false);
    const first = w.ledger.log.saves.find((s) => s.contentHash === C2) as UserSave;
    assert.equal(acknowledgedAfter(w.ledger, first), true);
    assert.equal(acknowledgedAfter(w.ledger, first, Number.POSITIVE_INFINITY, indexed), true);
  });
});

describe("tracing deletes", () => {
  test("a commit that keeps one file and deletes another still has its delete traced", () => {
    const w = new World();
    const revision = (id: string, of: typeof F, state: "live" | "deleted") => ({
      revisionId: rev(id),
      file: of,
      ordinal: 1,
      contentHash: C1,
      path: P,
      state,
      origin: "device" as const,
      role: "current" as const,
    });
    w.ledger.recordCommit({
      epoch: E1,
      seq: 7n as Seq,
      check: "check-7" as never,
      kind: "move",
      operationId: op("O7"),
      revisions: [revision("RG", G, "live"), revision("RF", F, "deleted")],
      plainChangePaths: [],
    });
    assert.ok(
      checkRunInvariants(w.state as TrueState, w.ledger).some(
        (f) => f.invariant === "INV-3" && f.message.includes("delete revision RF"),
      ),
    );
  });
});

void G;
