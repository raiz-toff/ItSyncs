/** A vault of 200,000 files is read as exactly as a small one: no table is spread into call arguments. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  ContentHash,
  EpochId,
  FileId,
  RevisionId,
  Seq,
  VaultId,
  VaultPath,
} from "@obsidockd/protocol";
import { InMemoryServerStore } from "@obsidockd/server-core/testing";
import { GhostLedger } from "#src/ghost/ledger.js";
import { newServerDisk, readTrueServer, SCRIPTED_VAULT } from "#src/truth.js";

const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
const V: VaultId = SCRIPTED_VAULT;
const FILES = 200_000;

describe("reading the true server at the size of the 200,000-file scenario (SP-059)", () => {
  test("positions and revisions of 200,000 files are read, not spread as arguments", () => {
    const disk = newServerDisk(EPOCH);
    for (let n = 1; n <= FILES; n++) {
      const seq = BigInt(n) as Seq;
      disk.tables.positions.set(`${V}\u0000${n}`, {
        vaultId: V,
        seq,
        check: `check-${n}`,
      } as never);
      disk.tables.revisions.set(`R${n}`, {
        revisionId: `R${n}` as RevisionId,
        fileId: `F${n}` as FileId,
        fileOrdinal: 1,
        contentHash: "h" as ContentHash,
        path: `notes/${n}.md` as VaultPath,
        state: "live",
        origin: "device",
        role: "current",
        seq,
        operationId: `op-${n}`,
      } as never);
    }
    const server = readTrueServer(disk, new InMemoryServerStore({}, disk), new GhostLedger());
    assert.equal(server.revisions.length, FILES);
    assert.equal(server.revisions.at(-1)?.seq, BigInt(FILES));
  });
});
