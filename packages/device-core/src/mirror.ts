/**
 * The machine's copy of durable state.
 *
 * The device reads its store once, through `load-durable` (rule M4). After that the machine keeps
 * a mirror and applies each `device-commit` to it when the commit's result returns, so the mirror
 * always equals what the store holds. A crash discards the mirror with the rest of the machine
 * state, and the next start loads the store again (rules M5 and M6).
 */
import {
  type Binding,
  type BlockedKey,
  blockedKey,
  type ContentHash,
  type DeviceStoreSnapshot,
  type DeviceSyncState,
  type DeviceTransaction,
  type ExcludedCopy,
  type FileId,
  type KeptCopy,
  type OperationId,
  type QueueItem,
  type SafeCount,
  toSafeCount,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import { indexed, patched, rowOf, rowsBy, rowsThat, type TableSpec } from "./row-index.js";
import { BINDINGS, BLOCKED, EXCLUSIONS, HELD, INTENTS, MISSING, QUEUE, STAGED } from "./tables.js";

/**
 * A binding's `localPathOnly` mark (decision AR) means a never-held file whose path is not the
 * server's. Once the file is held, or no longer waiting to be fetched, the mark ends (the shape
 * tested is `neverHeld` in core.ts).
 */
function withoutStaleMark(binding: Binding): Binding {
  if (binding.localPathOnly === undefined) return binding;
  const neverHeld =
    binding.needsCurrent && binding.lastAck === null && binding.heldContentSeq === 0n;
  if (neverHeld && binding.tombstone !== true) return binding;
  const { localPathOnly: _local, ...rest } = binding;
  return rest;
}

/**
 * A binding's local write order (`localOrder`) says the local file at its path holds this file's
 * content. It ends when the binding is put at another path with the same value, which no step that
 * establishes the file there did (`putHolder` sets a new value), and when the binding stops
 * holding content: a tombstone, or a file to be fetched of which the device holds nothing.
 */
function withoutStaleOrder(binding: Binding, prior: Binding | null): Binding {
  if (binding.localOrder === undefined) return binding;
  const holdsNothing = binding.needsCurrent && binding.heldContentSeq === 0n;
  const carried =
    prior !== null && prior.localOrder === binding.localOrder && prior.path !== binding.path;
  if (binding.tombstone !== true && !holdsNothing && !carried) return binding;
  const { localOrder: _order, ...rest } = binding;
  return rest;
}

/**
 * A binding's `deleteSeenAt` mark belongs to a write that waits (`pending`). It ends with the write,
 * with the binding's tombstone, and when the binding's path changes.
 */
function withoutStaleDeleteMark(binding: Binding, prior: Binding | null): Binding {
  if (binding.deleteSeenAt === undefined) return binding;
  const moved = prior !== null && prior.path !== binding.path;
  if (binding.pending !== null && binding.tombstone !== true && !moved) return binding;
  const { deleteSeenAt: _seen, ...rest } = binding;
  return rest;
}

function changesOf<Id extends string | number, Row>(
  spec: TableSpec<Row>,
  puts: readonly Row[] | undefined,
  removes: readonly Id[] | undefined,
): ReadonlyMap<Id, Row | null> {
  const changes = new Map<Id, Row | null>();
  for (const id of removes ?? []) changes.set(id, null);
  for (const row of puts ?? []) changes.set(spec.id(row) as Id, row);
  return changes;
}

/** A table as a transaction leaves it. A key is either put or removed, never both. */
function after<Id extends string | number, Row>(
  rows: readonly Row[],
  spec: TableSpec<Row>,
  puts: readonly Row[] | undefined,
  removes: readonly Id[] | undefined,
): readonly Row[] {
  return puts === undefined && removes === undefined
    ? rows
    : patched(rows, spec, changesOf(spec, puts, removes));
}

/** The queue as the transaction leaves it, in record order. */
export function queueAfter(
  snapshot: Pick<DeviceStoreSnapshot, "queue">,
  tx: DeviceTransaction,
): readonly QueueItem[] {
  return after(snapshot.queue, QUEUE, tx.putQueue, tx.removeQueue);
}

/** A loaded snapshot, its tables with their indexes. */
export function withIndexes(snapshot: DeviceStoreSnapshot): DeviceStoreSnapshot {
  indexed(snapshot.bindings, BINDINGS);
  indexed(snapshot.queue, QUEUE);
  indexed(snapshot.staged, STAGED);
  indexed(snapshot.blocked, BLOCKED);
  indexed(snapshot.held, HELD);
  indexed(snapshot.missing, MISSING);
  indexed(snapshot.exclusions, EXCLUSIONS);
  indexed(snapshot.intents, INTENTS);
  return snapshot;
}

/** Applies a transaction exactly as an atomic `DeviceStore.commit` would. */
export function applyTransaction(
  snapshot: DeviceStoreSnapshot,
  tx: DeviceTransaction,
): DeviceStoreSnapshot {
  return {
    state: tx.state ?? snapshot.state,
    bindings: after(snapshot.bindings, BINDINGS, tx.putBindings, tx.removeBindings),
    queue: queueAfter(snapshot, tx),
    staged: after(snapshot.staged, STAGED, undefined, tx.dropStaged),
    blocked: after(snapshot.blocked, BLOCKED, tx.putBlocked, tx.removeBlocked),
    held: after(snapshot.held, HELD, tx.putHeld, tx.removeHeld),
    missing: after(snapshot.missing, MISSING, tx.putMissing, tx.removeMissing),
    exclusions: after(snapshot.exclusions, EXCLUSIONS, tx.putExclusions, tx.removeExclusions),
    intents: after(snapshot.intents, INTENTS, tx.putIntents, tx.removeIntents),
  };
}

/** Records staged by `stage-content` outside a transaction, so the mirror knows the bytes exist. */
export function noteStaged(snapshot: DeviceStoreSnapshot, hash: ContentHash): DeviceStoreSnapshot {
  if (isStaged(snapshot, hash)) return snapshot;
  const staged = new Map([[hash, { contentHash: hash, bytesRef: hash }]]);
  return { ...snapshot, staged: patched(snapshot.staged, STAGED, staged) };
}

/** The device holds the bytes staged under this hash. */
export function isStaged(
  snapshot: Pick<DeviceStoreSnapshot, "staged">,
  hash: ContentHash,
): boolean {
  return rowOf(snapshot.staged, STAGED, hash) !== null;
}

/** The changes one step makes to one table. `rows` is the table with them, with its index. */
class TableDraft<Id extends string | number, Row> {
  readonly #base: readonly Row[];
  readonly #spec: TableSpec<Row>;
  readonly changes = new Map<Id, Row | null>();
  #rows: readonly Row[];
  /** The changes not in `#rows` yet. */
  #due = new Map<Id, Row | null>();

  constructor(base: readonly Row[], spec: TableSpec<Row>) {
    this.#base = base;
    this.#spec = spec;
    this.#rows = base;
  }

  rows(): readonly Row[] {
    if (this.#due.size > 0) {
      this.#rows = patched(this.#rows, this.#spec, this.#due);
      this.#due = new Map();
    }
    return this.#rows;
  }

  get(id: Id): Row | null {
    const own = this.changes.get(id);
    return own !== undefined ? own : rowOf(this.#base, this.#spec, id);
  }

  set(id: Id, row: Row | null): void {
    if (row !== null && this.changes.get(id) === null) {
      // A row removed and put again stands where it stood, so the table is made from the start.
      this.#rows = this.#base;
      this.#due = new Map(this.changes);
    }
    this.changes.set(id, row);
    this.#due.set(id, row);
  }
}

/**
 * The changes one step makes, built against the mirror. Reads see the changes made so far, and
 * `transaction()` turns them into one atomic `device-commit`. It lives only inside one step.
 */
export class Draft {
  readonly base: DeviceStoreSnapshot;
  state: DeviceSyncState;
  readonly #bindings: TableDraft<FileId, Binding>;
  readonly #queue: TableDraft<OperationId, QueueItem>;
  readonly #dropStaged = new Set<ContentHash>();
  readonly #blocked: TableDraft<BlockedKey, DeviceStoreSnapshot["blocked"][number]>;
  readonly #held: TableDraft<VaultPath, DeviceStoreSnapshot["held"][number]>;
  readonly #missing: TableDraft<FileId, DeviceStoreSnapshot["missing"][number]>;
  readonly #exclusions: TableDraft<FileId, DeviceStoreSnapshot["exclusions"][number]>;
  readonly #intents: TableDraft<SafeCount, VaultIntent>;
  #stateChanged = false;

  constructor(base: DeviceStoreSnapshot) {
    this.base = base;
    this.state = base.state;
    this.#bindings = new TableDraft(base.bindings, BINDINGS);
    this.#queue = new TableDraft(base.queue, QUEUE);
    this.#blocked = new TableDraft(base.blocked, BLOCKED);
    this.#held = new TableDraft(base.held, HELD);
    this.#missing = new TableDraft(base.missing, MISSING);
    this.#exclusions = new TableDraft(base.exclusions, EXCLUSIONS);
    this.#intents = new TableDraft(base.intents, INTENTS);
  }

  setState(state: DeviceSyncState): void {
    this.state = state;
    this.#stateChanged = true;
  }

  // Bindings.
  bindings(): readonly Binding[] {
    return this.#bindings.rows();
  }
  binding(file: FileId): Binding | null {
    return this.#bindings.get(file);
  }
  putBinding(binding: Binding): void {
    const prior = this.binding(binding.fileId);
    this.#bindings.set(
      binding.fileId,
      withoutStaleDeleteMark(withoutStaleOrder(withoutStaleMark(binding), prior), prior),
    );
  }
  /**
   * Puts a binding the device has just established as the file whose content the local file at
   * its path holds: it wrote or moved the content there, bound the file it read there, or recorded
   * the user's move of the file onto the path. When another live binding names that path, the
   * binding takes the next local write order, greater than every one stored, so it holds the path
   * before the other where no other fact separates them (`holdsBefore`). The value comes from the
   * bindings themselves, so it survives a restart with them and needs no counter of its own.
   */
  putHolder(binding: Binding): void {
    const there = rowsBy(this.bindings(), BINDINGS, "path", binding.path);
    const shared = there.some((b) => b.fileId !== binding.fileId && b.tombstone !== true);
    if (!shared || binding.pending !== null) {
      this.putBinding(binding);
      return;
    }
    let newest = 0;
    for (const b of rowsThat(this.bindings(), BINDINGS, "ordered")) {
      newest = Math.max(newest, b.localOrder ?? 0);
    }
    this.putBinding({ ...binding, localOrder: toSafeCount(newest + 1) });
  }
  removeBinding(file: FileId): void {
    this.#bindings.set(file, null);
  }

  // Queue.
  queue(): readonly QueueItem[] {
    return this.#queue.rows();
  }
  item(id: OperationId): QueueItem | null {
    return this.#queue.get(id);
  }
  putItem(item: QueueItem): void {
    this.#queue.set(item.operationId, item);
  }
  removeItem(id: OperationId): void {
    this.#queue.set(id, null);
  }

  /** Drops staged bytes no remaining queue item or intent names (data-model 3.4 and 3.6). */
  dropStagedIfUnused(hash: ContentHash | null): void {
    if (hash === null) return;
    const named =
      rowsBy(this.queue(), QUEUE, "content", hash).length > 0 ||
      this.intents().some((i) => i.contentHash === hash);
    if (!named && isStaged(this.base, hash)) this.#dropStaged.add(hash);
  }

  // Local items.
  blocked(): DeviceStoreSnapshot["blocked"] {
    return this.#blocked.rows();
  }
  putBlocked(item: DeviceStoreSnapshot["blocked"][number]): void {
    this.#blocked.set(blockedKey(item), item);
  }
  /** Ends the item of this file at this path and no other item (decision AG, 2026-11-24). */
  removeBlocked(item: Pick<DeviceStoreSnapshot["blocked"][number], "fileId" | "path">): void {
    const key = blockedKey(item);
    if (this.#blocked.get(key) !== null) this.#blocked.set(key, null);
  }
  held(): DeviceStoreSnapshot["held"] {
    return this.#held.rows();
  }
  putHeld(item: DeviceStoreSnapshot["held"][number]): void {
    this.#held.set(item.path, item);
  }
  removeHeld(path: VaultPath): void {
    if (this.#held.get(path) !== null) this.#held.set(path, null);
  }
  missing(): DeviceStoreSnapshot["missing"] {
    return this.#missing.rows();
  }
  putMissing(item: DeviceStoreSnapshot["missing"][number]): void {
    this.#missing.set(item.fileId, item);
  }
  removeMissing(file: FileId): void {
    if (this.#missing.get(file) !== null) this.#missing.set(file, null);
    this.endDownloadAgain(file);
    this.endFollowedMissing(file);
    this.endPresentOverHold(file);
  }
  /** The server answered a create at the path of held-delete `file` with `already-present` (FR-074). */
  putPresentOverHold(file: FileId): void {
    const list = this.state.presentOverHold ?? [];
    if (!list.includes(file)) this.setState({ ...this.state, presentOverHold: [...list, file] });
  }
  endPresentOverHold(file: FileId): void {
    const { presentOverHold = [], ...rest } = this.state;
    if (!presentOverHold.includes(file)) return;
    const kept = presentOverHold.filter((f) => f !== file);
    this.setState(kept.length === 0 ? rest : { ...rest, presentOverHold: kept });
  }
  /** The missing item of `file` stands at a path it followed the server to (FR-119). */
  putFollowedMissing(file: FileId): void {
    const list = this.state.followedMissing ?? [];
    if (!list.includes(file)) this.setState({ ...this.state, followedMissing: [...list, file] });
  }
  endFollowedMissing(file: FileId): void {
    const { followedMissing = [], ...rest } = this.state;
    if (!followedMissing.includes(file)) return;
    const kept = followedMissing.filter((f) => f !== file);
    this.setState(kept.length === 0 ? rest : { ...rest, followedMissing: kept });
  }
  /** The user's choice to download the missing `file` again, kept until the item ends (FR-134). */
  putDownloadAgain(file: FileId): void {
    const list = this.state.downloadAgain ?? [];
    if (!list.includes(file)) this.setState({ ...this.state, downloadAgain: [...list, file] });
  }
  endDownloadAgain(file: FileId): void {
    const { downloadAgain = [], ...rest } = this.state;
    if (!downloadAgain.includes(file)) return;
    const kept = downloadAgain.filter((f) => f !== file);
    this.setState(kept.length === 0 ? rest : { ...rest, downloadAgain: kept });
  }
  exclusions(): DeviceStoreSnapshot["exclusions"] {
    return this.#exclusions.rows();
  }
  putExclusion(item: DeviceStoreSnapshot["exclusions"][number]): void {
    this.#exclusions.set(item.fileId, item);
  }
  removeExclusion(file: FileId): void {
    if (this.#exclusions.get(file) !== null) this.#exclusions.set(file, null);
    this.endExcludedCopies((copy) => copy.file === file);
  }
  excludedCopy(file: FileId): ExcludedCopy | null {
    return this.state.excludedCopies?.find((copy) => copy.file === file) ?? null;
  }
  putExcludedCopy(copy: ExcludedCopy): void {
    const others = (this.state.excludedCopies ?? []).filter((c) => c.file !== copy.file);
    this.setState({ ...this.state, excludedCopies: [...others, copy] });
  }
  /** An empty list leaves the field absent. */
  endExcludedCopies(ends: (copy: ExcludedCopy) => boolean): void {
    const list = this.state.excludedCopies ?? [];
    const kept = list.filter((copy) => !ends(copy));
    if (kept.length === list.length) return;
    const { excludedCopies: _old, ...rest } = this.state;
    this.setState(kept.length === 0 ? rest : { ...rest, excludedCopies: kept });
  }
  putKeptCopy(copy: KeptCopy): void {
    const others = (this.state.keptCopies ?? []).filter((c) => c.file !== copy.file);
    this.setState({ ...this.state, keptCopies: [...others, copy] });
  }
  /** An empty list leaves the field absent. */
  endKeptCopies(ends: (copy: KeptCopy) => boolean): void {
    const list = this.state.keptCopies ?? [];
    const kept = list.filter((copy) => !ends(copy));
    if (kept.length === list.length) return;
    const { keptCopies: _old, ...rest } = this.state;
    this.setState(kept.length === 0 ? rest : { ...rest, keptCopies: kept });
  }
  /** The manifest's last page: the files of the records still unconfirmed are deleted on the server. */
  confirmKeptCopies(): void {
    const list = this.state.keptCopies ?? [];
    if (list.every((copy) => copy.unconfirmed === undefined)) return;
    const confirmed = list.map(({ unconfirmed: _epoch, ...copy }) => copy);
    this.setState({ ...this.state, keptCopies: confirmed });
  }

  // Intents.
  intents(): readonly VaultIntent[] {
    return this.#intents.rows();
  }
  putIntent(intent: VaultIntent): void {
    this.#intents.set(intent.intentId, intent);
  }
  removeIntent(id: SafeCount): void {
    this.#intents.set(id, null);
  }

  isEmpty(): boolean {
    const tx = this.transaction();
    return Object.keys(tx).length === 0;
  }

  /** The changes as one transaction. A key is either put or removed, never both. */
  transaction(): DeviceTransaction {
    const tx: {
      -readonly [K in keyof DeviceTransaction]: DeviceTransaction[K];
    } = {};
    if (this.#stateChanged) tx.state = this.state;
    split(this.#bindings.changes, (puts, removes) => {
      if (puts.length > 0) tx.putBindings = puts;
      if (removes.length > 0) tx.removeBindings = removes;
    });
    split(this.#queue.changes, (puts, removes) => {
      if (puts.length > 0) tx.putQueue = puts;
      if (removes.length > 0) tx.removeQueue = removes;
    });
    if (this.#dropStaged.size > 0) tx.dropStaged = [...this.#dropStaged];
    split(this.#blocked.changes, (puts, removes) => {
      if (puts.length > 0) tx.putBlocked = puts;
      if (removes.length > 0) tx.removeBlocked = removes;
    });
    split(this.#held.changes, (puts, removes) => {
      if (puts.length > 0) tx.putHeld = puts;
      if (removes.length > 0) tx.removeHeld = removes;
    });
    split(this.#missing.changes, (puts, removes) => {
      if (puts.length > 0) tx.putMissing = puts;
      if (removes.length > 0) tx.removeMissing = removes;
    });
    split(this.#exclusions.changes, (puts, removes) => {
      if (puts.length > 0) tx.putExclusions = puts;
      if (removes.length > 0) tx.removeExclusions = removes;
    });
    split(this.#intents.changes, (puts, removes) => {
      if (puts.length > 0) tx.putIntents = puts;
      if (removes.length > 0) tx.removeIntents = removes;
    });
    return tx;
  }
}

function split<Key, Value>(
  changes: ReadonlyMap<Key, Value | null>,
  use: (puts: Value[], removes: Key[]) => void,
): void {
  const puts: Value[] = [];
  const removes: Key[] = [];
  for (const [key, value] of changes) {
    if (value === null) removes.push(key);
    else puts.push(value);
  }
  use(puts, removes);
}
