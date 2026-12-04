/** Journal commits written straight to the store, through the real revision and chain code. */
import assert from "node:assert/strict";
import { type FileId, toByteSize, toSafeCount, toSeq } from "@obsidockd/protocol";
import { nextCheck } from "#src/journal/chain.js";
import { buildEntry, buildRevision, newRevisionId, presentable } from "#src/journal/revisions.js";
import type { CommitTransaction, File, Revision, Vault } from "#src/ports/index.js";
import type { Harness } from "./harness.js";
import { E1, opId, VAULT } from "./requests.js";

let nextId = 1;

/** An edit of `file` by another writer, as one well-formed transaction. Its content is held. */
export function editTransaction(h: Harness, file: FileId, bytes: Uint8Array): CommitTransaction {
  const hash = h.hold(bytes);
  const query = { vault: VAULT, operationId: opId(77), paths: [], canonicalKeys: [], hashes: [] };
  const facts = h.store.readOpFacts({ ...query, file, revisions: [] });
  const known = facts.file as File;
  const latest = h.store.readOpFacts({ ...query, file: null, revisions: [known.latestRevision] })
    .revisions[0] as Revision;
  const vault = facts.vault as Vault;
  const seq = toSeq(vault.nextSeq);
  const id = nextId++;
  const built = buildRevision({
    vault: VAULT,
    before: known,
    latest,
    revisionId: newRevisionId(() => {
      const out = new Uint8Array(16).fill(77);
      out[15] = id;
      return out;
    }),
    fileId: file,
    path: known.path,
    canonicalKey: known.canonicalKey,
    contentHash: hash,
    size: toByteSize(bytes.length),
    state: "live",
    changes: ["content"],
    origin: "web",
    operationId: opId(200 + (id % 50)),
    seq,
    base: latest.revisionId,
  });
  const entry = buildEntry({
    vault: VAULT,
    seq,
    kind: "edit",
    operationId: built.revision.operationId,
    revisions: [built.revision],
  });
  const check = nextCheck(vault.headCheck, presentable(entry, [built.revision], E1));
  return {
    vault: VAULT,
    expect: { head: vault.head, files: [{ file, latestRevision: known.latestRevision }] },
    vaultUpdate: {
      nextSeq: toSeq(seq + 1n),
      head: seq,
      headCheck: check,
      entryCount: toSafeCount(vault.entryCount + 1),
    },
    entry,
    revisions: [built.revision],
    files: [built.file],
    position: { vaultId: VAULT, seq, check },
  };
}

/** Commits that edit, as an overlapping writer would. */
export function landEdit(h: Harness, file: FileId, bytes: Uint8Array): void {
  const result = h.store.commit(editTransaction(h, file, bytes));
  assert.equal(typeof result, "object");
}
