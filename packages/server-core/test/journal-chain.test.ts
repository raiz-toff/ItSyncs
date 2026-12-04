import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  base64UrlDecode,
  type ContentHash,
  type EpochId,
  type FileId,
  type HistoryCheck,
  type JournalEntry,
  type OperationId,
  type RevisionId,
  toByteSize,
  toSeq,
  type VaultPath,
} from "@obsidockd/protocol";
import { CHAIN_LABEL, chainCheck, entryDigest, genesis, nextCheck } from "#src/journal/chain.js";

const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
const OTHER_EPOCH = "22222222-2222-4222-8222-222222222222" as EpochId;

function id(byte: number): string {
  return Buffer.alloc(16, byte).toString("base64url");
}

const ENTRY: JournalEntry = {
  epoch: EPOCH,
  seq: toSeq(1n),
  kind: "create",
  file: null,
  revisions: [
    {
      revisionId: id(2) as RevisionId,
      file: id(1) as FileId,
      parents: [],
      contentHash: `sha256:${"ab".repeat(32)}` as ContentHash,
      size: toByteSize(5),
      path: "notes/a.md" as VaultPath,
      state: "live",
      changes: ["content", "path"],
      origin: "device",
      role: "current",
    },
  ],
  members: [],
  operationId: id(3) as OperationId,
  autoMerged: false,
  holdId: null,
  envelope: null,
};

/** Independent of the code under test: node:crypto and hand-built bytes. */
function lengthPrefixed(text: string): Buffer {
  const bytes = Buffer.from(text, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function referenceChain(previous: string, seq: bigint, digest: Uint8Array): string {
  const u64 = Buffer.alloc(8);
  u64.writeBigUInt64BE(seq);
  return createHash("sha256")
    .update(
      Buffer.concat([
        lengthPrefixed("obsidockd/v1/chain"),
        Buffer.from(previous, "base64url"),
        u64,
        digest,
      ]),
    )
    .digest("base64url");
}

/** Fixed vectors: a change to the chain's formula or the entry encoding fails here. */
const GENESIS_VAULT_1 = "s5-XHYtufsbLw30YQOxqiG4uZ8_D80xpULLOAMOrUl4";
const DIGEST_OF_ENTRY = "EEbmMVdaGB2G8tkP9OE8dmA3qPmUBvJwZzXBZKC2I-g";
const CHECK_1 = "j67L5QaotCIwSllIbkOkPA7_SFOI-Ib3DSshhNqA5ZU";

test("FR-010: check(0) is SHA-256 of the genesis label and the vault", () => {
  const expected = createHash("sha256")
    .update(Buffer.concat([lengthPrefixed("obsidockd/v1/genesis"), lengthPrefixed("vault-1")]))
    .digest("base64url");
  assert.equal(genesis("vault-1"), expected);
  assert.equal(genesis("vault-1"), GENESIS_VAULT_1);
  assert.notEqual(genesis("vault-2"), genesis("vault-1"));
});

test("FR-010: check(n) chains the label, check(n-1), u64be(seq) and the entry digest", () => {
  const digest = entryDigest(ENTRY);
  assert.equal(Buffer.from(digest).toString("base64url"), DIGEST_OF_ENTRY);
  const check = nextCheck(genesis("vault-1"), ENTRY);
  assert.equal(check, referenceChain(GENESIS_VAULT_1, 1n, digest));
  assert.equal(check, CHECK_1);
  assert.equal(CHAIN_LABEL, "obsidockd/v1/chain");
});

test("FR-010: the digest ignores the epoch and the sequence, so a restore keeps it", () => {
  const moved = { ...ENTRY, epoch: OTHER_EPOCH, seq: toSeq(1n << 40n) };
  assert.deepEqual(entryDigest(moved), entryDigest(ENTRY));
  assert.notEqual(nextCheck(genesis("vault-1"), moved), CHECK_1, "the chain adds the sequence");
});

test("FR-010: two histories that differ anywhere up to a sequence differ at it", () => {
  const variants: JournalEntry[] = [
    { ...ENTRY, kind: "edit" },
    { ...ENTRY, operationId: id(4) as OperationId },
    { ...ENTRY, autoMerged: true },
    {
      ...ENTRY,
      revisions: [{ ...(ENTRY.revisions[0] as JournalEntry["revisions"][0]), size: toByteSize(6) }],
    },
    {
      ...ENTRY,
      revisions: [
        { ...(ENTRY.revisions[0] as JournalEntry["revisions"][0]), path: "b.md" as VaultPath },
      ],
    },
    {
      ...ENTRY,
      revisions: [{ ...(ENTRY.revisions[0] as JournalEntry["revisions"][0]), origin: "web" }],
    },
  ];
  const checks = new Set(variants.map((entry) => nextCheck(genesis("vault-1"), entry)));
  assert.equal(checks.size, variants.length);
  assert.equal(checks.has(CHECK_1 as HistoryCheck), false);
  const second = { ...ENTRY, seq: toSeq(2n) };
  const viaA = nextCheck(nextCheck(genesis("vault-1"), ENTRY), second);
  const viaB = nextCheck(nextCheck(genesis("vault-1"), variants[0] as JournalEntry), second);
  assert.notEqual(viaA, viaB, "an earlier difference carries forward");
});

test("FR-010: a history check is 32 bytes and a malformed one is refused", () => {
  assert.equal(base64UrlDecode(CHECK_1)?.length, 32);
  assert.throws(
    () => chainCheck("short" as string as HistoryCheck, toSeq(1n), new Uint8Array(32)),
    RangeError,
  );
  assert.throws(
    () => chainCheck(CHECK_1 as string as HistoryCheck, toSeq(1n), new Uint8Array(31)),
    RangeError,
  );
});
