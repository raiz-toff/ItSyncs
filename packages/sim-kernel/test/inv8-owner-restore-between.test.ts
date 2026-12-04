/**
 * INV-8 and an owner's restore running beside a rejected request (seed 556 at 91 actions; 406, 28).
 * A whole-vault restore runs in the write lane one file at a time, each file its own commit, and a
 * device's request can be served between two of them. The file steps are no input the harness
 * sees, so the records the rejected job is judged by, read once the lane is idle, also hold the
 * restore's later commits, and the rejection was reported as having changed the journal.
 *
 * The journal entry and the revisions of a commit made since the job's records were read are left
 * out when no device sent it and its every revision is of restore origin and explained by an owner
 * action the harness issued (G7, G9).
 *
 * Still reported: a commit of device origin in that window, a restore revision no owner action
 * explains, the same owner action used for a second commit of the same file, a commit made before
 * the job's records were read, a changed row beside the restore's own, and a changed operation or
 * device record.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  ContentHash,
  EpochId,
  FileId,
  OperationId,
  RevisionId,
  RevisionOrigin,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import { ScriptedMergePolicy } from "@obsidockd/protocol/testing";
import { GhostLedger, type PlainValue, type ServerRecordsView } from "#src/ghost/ledger.js";
import { checkInv8 } from "#src/invariants/journal.js";
import type { InvariantFinding, TrueState } from "#src/invariants/types.js";
import { LedgerObserver, withoutOwnerRestore } from "#src/observe.js";
import { newDeviceDisk, newServerDisk } from "#src/truth.js";

const E1 = "epoch-1" as EpochId;
const F = "F" as FileId;
const P = "notes/a.md" as VaultPath;
const C1 = "sha256:one" as ContentHash;
const C2 = "sha256:two" as ContentHash;
const A = "A";

interface Row {
  readonly seq: bigint;
  readonly rev: string;
  readonly hash: ContentHash;
  readonly origin: RevisionOrigin;
}

/** A ledger and the server's journal and revision rows, written commit by commit. */
class Server {
  readonly ledger = new GhostLedger();
  readonly rows: Row[] = [];
  operations: PlainValue = [];
  deviceRecords: ServerRecordsView["deviceRecords"] = [];

  commit(name: string, hash: ContentHash, origin: RevisionOrigin, seed = false): void {
    const seq = BigInt(this.rows.length + 1);
    const operationId = `O-${name}` as OperationId;
    if (seed) this.ledger.identity.seedOperation(operationId);
    this.ledger.recordCommit({
      epoch: E1,
      seq: seq as Seq,
      check: `c-${name}` as never,
      kind: origin === "restore" ? "restore" : "edit",
      operationId,
      revisions: [
        {
          revisionId: name as RevisionId,
          file: F,
          ordinal: this.rows.length + 1,
          contentHash: hash,
          path: P,
          state: "live",
          origin,
          role: "current",
          conflictCopyOf: null,
        },
      ],
      plainChangePaths: [],
    });
    this.rows.push({ seq, rev: name, hash, origin });
  }

  records(): ServerRecordsView {
    return {
      journal: this.rows.map((row) => ({ seq: row.seq, operationId: `O-${row.rev}` })),
      revisions: [...this.rows]
        .sort((a, b) => (a.rev < b.rev ? -1 : 1))
        .map((row) => ({ revisionId: row.rev, contentHash: row.hash, origin: row.origin })),
      operations: this.operations,
      deviceRecords: this.deviceRecords,
    };
  }

  commits(): number {
    return this.ledger.log.commits.length;
  }
}

/** F holds C1 at R1 and C2 at R2. The owner then asks for R1 to be restored. */
function started(ownerAsked = true): Server {
  const server = new Server();
  server.commit("R1", C1, "device", true);
  server.commit("R2", C2, "device", true);
  if (ownerAsked) server.ledger.recordOwnerAction({ action: "restore-file", target: "R1" });
  return server;
}

/** What INV-8 finds for a job that found `before` and left the server's records as they are now. */
function judged(server: Server, before: ServerRecordsView, since: number): InvariantFinding[] {
  server.ledger.recordRejection({
    device: A,
    code: "nonce-regressed",
    before,
    after: withoutOwnerRestore(server.ledger, server.records(), since),
  });
  return checkInv8({} as TrueState, server.ledger);
}

describe("INV-8: an owner's restore committed beside a rejected job is not the job's change", () => {
  test("the restore's commit after the job's records were read is left out (seed 556)", () => {
    const server = started();
    const before = server.records();
    const since = server.commits();
    server.commit("R9", C1, "restore");
    assert.equal(server.ledger.identity.explanationOf("R9" as RevisionId), "owner-action");
    assert.deepEqual(judged(server, before, since), []);
  });

  test("with no such commit the records are judged as they are", () => {
    const server = started();
    const records = server.records();
    assert.equal(withoutOwnerRestore(server.ledger, records, server.commits()), records);
  });
});

describe("INV-8 near misses: what a rejected job wrote is still reported", () => {
  const journal = (found: readonly InvariantFinding[]): void => {
    assert.ok(
      found.some((f) => f.invariant === "INV-8" && f.clause === "journal"),
      JSON.stringify(found),
    );
  };

  test("a commit of device origin in that window", () => {
    const server = started();
    const before = server.records();
    const since = server.commits();
    server.commit("R9", C1, "device");
    journal(judged(server, before, since));
  });

  test("a restore revision no owner action explains", () => {
    const server = started(false);
    const before = server.records();
    const since = server.commits();
    server.commit("R9", C1, "restore");
    journal(judged(server, before, since));
  });

  test("a restore revision holding other content than the owner asked for", () => {
    const server = started();
    const before = server.records();
    const since = server.commits();
    server.commit("R9", "sha256:other" as ContentHash, "restore");
    journal(judged(server, before, since));
  });

  test("one owner action explains one commit of the file, so a second is reported", () => {
    const server = started();
    const before = server.records();
    const since = server.commits();
    server.commit("R9", C1, "restore");
    server.commit("R10", C1, "restore");
    journal(judged(server, before, since));
  });

  test("the restore's commit beside a write of the job's own", () => {
    const server = started();
    const before = server.records();
    const since = server.commits();
    server.commit("R9", C1, "restore");
    server.commit("R10", C2, "device");
    journal(judged(server, before, since));
  });

  test("a restore committed before the job's records were read hides nothing after them", () => {
    const server = started();
    server.commit("R9", C1, "restore");
    const before = server.records();
    const since = server.commits();
    server.commit("R10", C2, "device");
    journal(judged(server, before, since));
  });

  test("a row changed beside the restore's own", () => {
    const server = started();
    const before = server.records();
    const since = server.commits();
    server.commit("R9", C1, "restore");
    server.rows[1] = { ...(server.rows[1] as Row), hash: C1 };
    const found = judged(server, before, since);
    assert.ok(
      found.some((f) => f.clause === "revisions"),
      JSON.stringify(found),
    );
  });

  test("an operation record written in that window", () => {
    const server = started();
    const before = server.records();
    const since = server.commits();
    server.commit("R9", C1, "restore");
    server.operations = [{ operationId: "O-X" }];
    const found = judged(server, before, since);
    assert.ok(
      found.some((f) => f.clause === "operations"),
      JSON.stringify(found),
    );
  });

  test("a nonce record written in that window", () => {
    const server = started();
    const record = (counter: bigint) => ({
      device: A,
      nonce: { lastCounter: counter },
      cursor: null,
      other: null,
      contact: null,
    });
    server.deviceRecords = [record(1n)];
    const before = server.records();
    const since = server.commits();
    server.commit("R9", C1, "restore");
    server.deviceRecords = [record(2n)];
    const found = judged(server, before, since);
    assert.ok(
      found.some((f) => f.clause === "nonce"),
      JSON.stringify(found),
    );
  });
});

/** The observer beside a server store, with each commit written to both. */
function observed(ownerAsked: boolean) {
  const ledger = new GhostLedger();
  const serverDisk = newServerDisk(E1);
  const deviceDisk = newDeviceDisk();
  const observer = new LedgerObserver({
    ledger,
    serverDisk,
    deviceDisk: () => deviceDisk,
    deviceOfConnection: () => A,
    changed: () => {},
    oracle: new ScriptedMergePolicy(),
  });
  let seq = 0n;
  const commit = (name: string, hash: ContentHash, origin: RevisionOrigin, seed = false): void => {
    seq += 1n;
    const operationId = `O-${name}` as OperationId;
    if (seed) ledger.identity.seedOperation(operationId);
    const entry = { seq: seq as Seq, kind: origin === "restore" ? "restore" : "edit", operationId };
    const revision = {
      revisionId: name as RevisionId,
      fileId: F,
      fileOrdinal: Number(seq),
      contentHash: hash,
      path: P,
      state: "live",
      origin,
      role: "current",
      seq,
      operationId,
    };
    serverDisk.tables.entries.set(String(seq), entry as never);
    serverDisk.tables.revisions.set(name, revision as never);
    observer.serverCommitted({
      entry,
      position: { check: `c-${name}` },
      revisions: [revision],
    } as never);
  };
  commit("R1", C1, "device", true);
  commit("R2", C2, "device", true);
  if (ownerAsked) ledger.recordOwnerAction({ action: "restore-file", target: "R1" });
  return { ledger, observer, commit };
}

describe("INV-8 at the observer: a rejection answered between an owner restore's commits", () => {
  const rejection = { kind: "rejection", code: "nonce-regressed" } as never;

  test("the restore's commit after the answer is not the rejected job's change (seed 556)", () => {
    const { ledger, observer, commit } = observed(true);
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    observer.responseSent("c1" as never, rejection);
    commit("R9", C1, "restore");
    observer.writeLaneIdle();
    assert.equal(ledger.log.rejections.length, 1);
    assert.deepEqual(checkInv8({} as TrueState, ledger), []);
  });

  test("the restore's commit while the job waited is not its change either", () => {
    const { ledger, observer, commit } = observed(true);
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    commit("R9", C1, "restore");
    observer.responseSent("c1" as never, rejection);
    observer.writeLaneIdle();
    assert.deepEqual(checkInv8({} as TrueState, ledger), []);
  });

  test("near miss: a restore commit no owner action explains is reported", () => {
    const { ledger, observer, commit } = observed(false);
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    observer.responseSent("c1" as never, rejection);
    commit("R9", C1, "restore");
    observer.writeLaneIdle();
    const found = checkInv8({} as TrueState, ledger);
    assert.ok(
      found.some((f) => f.clause === "journal"),
      JSON.stringify(found),
    );
  });

  test("near miss: a device-origin commit after the answer is reported", () => {
    const { ledger, observer, commit } = observed(true);
    observer.requestArrived("c1" as never, null, { kind: "pull" });
    observer.responseSent("c1" as never, rejection);
    commit("R9", C1, "device");
    observer.writeLaneIdle();
    const found = checkInv8({} as TrueState, ledger);
    assert.ok(
      found.some((f) => f.clause === "journal"),
      JSON.stringify(found),
    );
  });
});
