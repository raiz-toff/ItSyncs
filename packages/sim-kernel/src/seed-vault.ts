/**
 * Seeding many created files on the server in one write, for a scenario whose claim is about the
 * size of the vault (SP-059, SP-149, SP-248).
 *
 * Each seeded file is the same three steps a seeded create takes on its own: its content is stored,
 * its create is committed, and its plain file is written. Run through the store one at a time those
 * steps cost time that grows with the square of the vault, because the store copies every table a
 * write touches. Here the rows they would leave are put into one copy of each table instead: the
 * blob, the vault's head, the entry, the revision, the file with its revision applied, the position,
 * the operation record, and the plain-file change marked applied. A test seeds the same files both
 * ways and finds the tables, counters, plain files, ledger and every finding identical.
 *
 * Only a well-formed create of a new file at a free path is accepted, chained from the head before
 * it, so nothing the store would refuse, wait for or displace can be seeded this way.
 */
import { type ContentHash, sha256ContentHash, type VaultPath } from "@obsidockd/protocol";
import type { CommitTransaction, PendingPlainChange } from "@obsidockd/server-core";
import type { ServerStoreDisk } from "@obsidockd/server-core/testing";

type Tables = ServerStoreDisk["tables"];

/** One seeded create: its bytes, and the commit the store would be given for it. */
export interface SeededCreate {
  readonly bytes: Uint8Array;
  readonly transaction: CommitTransaction;
}

/** Thrown when a seeded create is not one this path can place exactly as the store would. */
export class SeededCreateError extends Error {
  override readonly name = "SeededCreateError";
}

/** The store's table key: its parts joined by NUL. */
const key = (...parts: readonly (string | bigint | number)[]): string => parts.join("\u0000");

function pendingKey(change: PendingPlainChange): string {
  return key(change.vaultId, change.seq, change.fileId, change.ordinal);
}

/** The one plain-file write a seeded create carries, checked against its revision. */
function onlyWrite(create: SeededCreate, index: number): PendingPlainChange {
  const { transaction } = create;
  const fail = (why: string): never => {
    throw new SeededCreateError(`seeded create ${index + 1} ${why}`);
  };
  const { entry, revisions = [], files = [], pendingPlain = [], position, operation } = transaction;
  if (entry === undefined || entry.kind !== "create") return fail("carries no create entry");
  if (revisions.length !== 1 || files.length !== 1 || pendingPlain.length !== 1) {
    return fail("must carry one revision, one file and one plain-file change");
  }
  if (position === undefined || operation === undefined || transaction.vaultUpdate === undefined) {
    return fail("must carry its position, operation record and vault update");
  }
  const revision = revisions[0] as (typeof revisions)[number];
  const file = files[0] as (typeof files)[number];
  const change = pendingPlain[0] as PendingPlainChange;
  const keys = Object.keys(transaction).filter(
    (name) =>
      ![
        "vault",
        "expect",
        "vaultUpdate",
        "entry",
        "revisions",
        "files",
        "position",
        "operation",
        "pendingPlain",
      ].includes(name),
  );
  if (keys.length > 0) return fail(`carries more than a create: ${keys.join(", ")}`);
  if (
    change.action !== "write" ||
    change.state !== "pending" ||
    change.fromPath !== null ||
    change.toPath !== revision.path ||
    change.contentHash !== revision.contentHash ||
    change.fileId !== revision.fileId ||
    change.seq !== entry.seq ||
    change.preservedDiskHashes.length > 0
  ) {
    return fail("must write the revision's content at its path");
  }
  if (
    revision.state !== "live" ||
    revision.seq !== entry.seq ||
    file.fileId !== revision.fileId ||
    file.latestRevision !== revision.revisionId ||
    position.seq !== entry.seq ||
    transaction.vaultUpdate.head !== entry.seq ||
    operation.operationId !== entry.operationId
  ) {
    return fail("is not one create at one sequence");
  }
  if (revision.contentHash !== sha256ContentHash(create.bytes)) {
    return fail("carries bytes that do not match its content hash");
  }
  return change;
}

export interface PlacedCreates {
  readonly tables: Tables;
  /** Each plain file to write, in order. */
  readonly plainFiles: readonly { readonly path: VaultPath; readonly bytes: Uint8Array }[];
  readonly counted: number;
}

/**
 * The tables after every create, as the store would leave them had each one been stored, committed
 * and applied in order. `occupied` says whether a plain file is already at a path.
 */
export function placeSeededCreates(
  tables: Tables,
  creates: readonly SeededCreate[],
  occupied: (path: VaultPath) => boolean,
): PlacedCreates {
  if (creates.length === 0) return { tables, plainFiles: [], counted: 0 };
  const vaults = new Map(tables.vaults);
  const blobs = new Map(tables.blobs);
  const entries = new Map(tables.entries);
  const revisions = new Map(tables.revisions);
  const files = new Map(tables.files);
  const positions = new Map(tables.positions);
  const operations = new Map(tables.operations);
  const pending = new Map(tables.pending);
  const plainFiles: { path: VaultPath; bytes: Uint8Array }[] = [];
  const placedPaths = new Set<VaultPath>();
  for (const other of pending.values()) {
    // An unapplied change could make a seeded write wait or displace a file, as the store would.
    if (other.state !== "applied") {
      throw new SeededCreateError(
        "seeded creates land only while every plain-file change is applied",
      );
    }
  }

  for (const [index, create] of creates.entries()) {
    const change = onlyWrite(create, index);
    const { transaction } = create;
    const vaultId = transaction.vault;
    const known = vaults.get(vaultId);
    const fail = (why: string): never => {
      throw new SeededCreateError(`seeded create ${index + 1} ${why}`);
    };
    if (known === undefined) return fail("names a vault the server does not hold");
    if (transaction.expect.head !== known.head) return fail("does not follow the head before it");
    const revision = (transaction.revisions ?? [])[0] as NonNullable<
      CommitTransaction["revisions"]
    >[number];
    const file = (transaction.files ?? [])[0] as NonNullable<CommitTransaction["files"]>[number];
    const expected = transaction.expect.files;
    if (
      expected.length !== 1 ||
      expected[0]?.file !== file.fileId ||
      expected[0].latestRevision !== "absent"
    ) {
      return fail("must expect its file to be absent");
    }
    const fileKey = key(vaultId, file.fileId);
    const path = change.toPath as VaultPath;
    if (files.has(fileKey)) return fail("names a file the vault already holds");
    if (revisions.has(key(vaultId, revision.revisionId))) return fail("repeats a revision");
    if (occupied(path) || placedPaths.has(path)) return fail(`writes ${path}, which is taken`);
    placedPaths.add(path);

    // storeContent.
    blobs.set(key(vaultId, revision.contentHash as ContentHash), Uint8Array.from(create.bytes));
    // commit.
    vaults.set(vaultId, { ...known, ...transaction.vaultUpdate });
    const entry = transaction.entry as NonNullable<CommitTransaction["entry"]>;
    entries.set(key(vaultId, entry.seq), structuredClone(entry));
    revisions.set(key(vaultId, revision.revisionId), structuredClone(revision));
    const position = transaction.position as NonNullable<CommitTransaction["position"]>;
    positions.set(key(vaultId, position.seq), structuredClone(position));
    const operation = transaction.operation as NonNullable<CommitTransaction["operation"]>;
    operations.set(key(vaultId, operation.operationId), structuredClone(operation));
    // applyPlainFile: the change is applied and the file's applied revision is its create.
    pending.set(pendingKey(change), { ...structuredClone(change), state: "applied" });
    files.set(fileKey, {
      ...structuredClone({ ...file, lastAppliedRevision: file.lastAppliedRevision }),
      lastAppliedRevision: revision.revisionId,
    });
    plainFiles.push({ path, bytes: create.bytes });
  }

  return {
    tables: { ...tables, vaults, blobs, entries, revisions, files, positions, operations, pending },
    plainFiles,
    counted: creates.length,
  };
}
