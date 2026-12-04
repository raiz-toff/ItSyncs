/**
 * A stand-in for IndexedDB in tests, for exactly the calls the store makes. It keeps the rules the
 * store leans on: transactions run in the order of their creation where their scopes overlap, an
 * inactive transaction takes no request, a transaction with nothing left to do commits by itself, a
 * failed request aborts its transaction, and an aborted one leaves nothing. It adds what no browser
 * offers: a kill at a chosen step, a storage quota, and a crash that loses every commit that was not
 * asked for as strict and had no strict commit after it.
 */
import type {
  IdbDatabase,
  IdbFactory,
  IdbFailure,
  IdbKey,
  IdbObjectStore,
  IdbOpenRequest,
  IdbRequest,
  IdbTransaction,
} from "#src/idb.js";

type Undo = () => void;

interface Row {
  readonly key: IdbKey;
  readonly value: unknown;
  readonly size: number;
}

class Table {
  readonly keyPath: string | null;
  readonly rows = new Map<string, Row>();
  constructor(keyPath: string | null) {
    this.keyPath = keyPath;
  }
  sorted(): Row[] {
    return [...this.rows.values()].sort((a, b) => compareKeys(a.key, b.key));
  }
}

class DatabaseFile {
  version = 0;
  readonly tables = new Map<string, Table>();
  /** What a crash takes back: the commits since the last strict one. */
  volatile: Undo[] = [];
  connections: FakeDatabase[] = [];
  transactions: FakeTransaction[] = [];
}

function rank(key: IdbKey | number): number {
  return typeof key === "number" ? 0 : typeof key === "string" ? 1 : 2;
}

function compareKeys(a: IdbKey | number, b: IdbKey | number): number {
  const byType = rank(a) - rank(b);
  if (byType !== 0) return byType;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const order = compareKeys(a[i] as IdbKey, b[i] as IdbKey);
      if (order !== 0) return order;
    }
    return a.length - b.length;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function isKey(key: unknown): key is IdbKey {
  if (Array.isArray(key)) return key.every((part) => typeof part === "number" || isKey(part));
  return typeof key === "string" || (typeof key === "number" && !Number.isNaN(key));
}

function sizeOf(value: unknown): number {
  if (typeof value === "string") return 2 * value.length;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).reduce((sum, [key, item]) => sum + key.length + sizeOf(item), 8);
  }
  return 8;
}

const fail = (name: string, message: string = name): DOMException =>
  new DOMException(message, name);

/** One turn of the event loop. Everything queued as a microtask runs before it. */
const task = (run: () => void): void => {
  setImmediate(run);
};
const nextTask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The storage under every process of one device. It outlives them. */
export class FakeDisk {
  readonly files = new Map<string, DatabaseFile>();
  readonly lockHolders = new Map<string, FakeBrowser>();
  usage = 0;
  /** More than this many bytes are refused with `QuotaExceededError`. */
  quota = Number.POSITIVE_INFINITY;
  /** Where a full disk shows: at the request that writes, or only as the transaction commits. */
  quotaShowsAt: "request" | "commit" = "request";

  file(name: string): DatabaseFile {
    const found = this.files.get(name);
    if (found === undefined) throw new Error(`no database ${name}`);
    return found;
  }

  /** Direct access to a stored table, to damage it. Changes are durable at once. */
  table(database: string, name: string): Map<string, Row> {
    const table = this.file(database).tables.get(name);
    if (table === undefined) throw new Error(`no table ${name}`);
    return table.rows;
  }

  row(database: string, table: string, key: IdbKey): Record<string, unknown> {
    const row = this.table(database, table).get(JSON.stringify(key));
    if (row === undefined) throw new Error(`no row ${JSON.stringify(key)} in ${table}`);
    return structuredClone(row.value) as Record<string, unknown>;
  }

  putRow(database: string, table: string, key: IdbKey, value: unknown): void {
    this.table(database, table).set(JSON.stringify(key), { key, value, size: 0 });
  }

  deleteRow(database: string, table: string, key: IdbKey): void {
    if (!this.table(database, table).delete(JSON.stringify(key))) {
      throw new Error(`no row ${JSON.stringify(key)} in ${table}`);
    }
  }
}

class FakeRequest implements IdbOpenRequest {
  #result: unknown;
  #done = false;
  error: IdbFailure | null = null;
  transaction: IdbTransaction | null = null;
  onsuccess: ((event: never) => void) | null = null;
  onerror: ((event: never) => void) | null = null;
  onupgradeneeded: ((event: never) => void) | null = null;
  onblocked: ((event: never) => void) | null = null;

  get result(): unknown {
    if (!this.#done) throw fail("InvalidStateError", "the request has not finished");
    return this.#result;
  }
  setResult(value: unknown): void {
    this.#result = value;
    this.#done = true;
  }
  succeed(value: unknown): void {
    this.setResult(value);
    this.onsuccess?.({} as never);
  }
  failWith(error: IdbFailure): void {
    this.setResult(undefined);
    this.error = error;
    this.onerror?.({} as never);
  }
}

type Work = { readonly request: FakeRequest; readonly run: () => unknown };

class FakeTransaction implements IdbTransaction {
  readonly db: FakeDatabase;
  readonly names: readonly string[];
  readonly mode: "readonly" | "readwrite" | "versionchange";
  readonly durability: string | undefined;
  error: IdbFailure | null = null;
  oncomplete: ((event: never) => void) | null = null;
  onabort: ((event: never) => void) | null = null;
  /** What the open request of a version change waits for. */
  whenEnded: ((committed: boolean) => void) | null = null;
  state: "open" | "committed" | "aborted" = "open";
  #active = true;
  #queue: Work[] = [];
  #undo: Undo[] = [];
  #running = false;

  constructor(
    db: FakeDatabase,
    names: readonly string[],
    mode: FakeTransaction["mode"],
    durability: string | undefined,
  ) {
    this.db = db;
    this.names = names;
    this.mode = mode;
    this.durability = durability;
    db.file.transactions.push(this);
    task(() => this.step());
  }

  get writes(): boolean {
    return this.mode !== "readonly";
  }

  objectStore(name: string): IdbObjectStore {
    if (this.state !== "open") throw fail("InvalidStateError", "the transaction has ended");
    const table = this.db.file.tables.get(name);
    if (table === undefined || (this.mode !== "versionchange" && !this.names.includes(name))) {
      throw fail("NotFoundError", `no object store ${name} in this transaction`);
    }
    return new FakeObjectStore(this, table);
  }

  enqueue(write: boolean, run: () => unknown): FakeRequest {
    if (this.state !== "open" || !this.#active) {
      throw fail("TransactionInactiveError", "the transaction takes no request now");
    }
    if (write && !this.writes) throw fail("ReadOnlyError");
    const request = new FakeRequest();
    this.#queue.push({ request, run });
    return request;
  }

  undoWith(undo: Undo): void {
    this.#undo.push(undo);
  }

  step(): void {
    this.#active = false;
    if (this.state !== "open" || this.db.dead) return;
    if (!this.#running) {
      if (this.#mustWait()) return;
      this.#running = true;
    }
    const work = this.#queue.shift();
    if (work === undefined) {
      this.#commit();
      return;
    }
    if (this.writes && this.db.browser.tick()) return;
    let value: unknown;
    try {
      value = work.run();
    } catch (error) {
      this.#active = true;
      work.request.failWith(error as DOMException);
      this.#active = false;
      if (this.state === "open") this.#abortWith(error as DOMException);
      return;
    }
    this.#active = true;
    work.request.succeed(value);
    task(() => this.step());
  }

  abort(): void {
    if (this.state !== "open") throw fail("InvalidStateError", "the transaction has ended");
    this.#abortWith(null);
  }

  /** The process died before this transaction committed. */
  kill(): void {
    if (this.state === "open") this.#abortWith(fail("AbortError", "the process died"));
  }

  #mustWait(): boolean {
    for (const other of this.db.file.transactions) {
      if (other === this) return false;
      const overlaps = other.names.some((name) => this.names.includes(name));
      if (overlaps && (other.writes || this.writes)) return true;
    }
    return false;
  }

  #abortWith(error: DOMException | null): void {
    this.state = "aborted";
    this.error = error;
    for (const undo of this.#undo.reverse()) undo();
    this.#undo = [];
    const waiting = this.#queue;
    this.#queue = [];
    this.#leave();
    task(() => {
      for (const { request } of waiting) request.failWith(fail("AbortError"));
      this.onabort?.({} as never);
      this.whenEnded?.(false);
    });
  }

  #commit(): void {
    const { browser, file } = this.db;
    if (this.writes) {
      const { disk } = browser;
      if (disk.usage > disk.quota) {
        this.#abortWith(fail("QuotaExceededError"));
        return;
      }
      if (browser.tick()) return;
      if (this.durability === "strict") file.volatile = [];
      else file.volatile.push(...this.#undo);
    }
    this.state = "committed";
    this.#undo = [];
    this.#leave();
    if (this.writes && browser.tick()) {
      // Durable, but the process died before it heard so. A test still needs an answer.
      task(() => {
        this.error = fail("AbortError", "the process died");
        this.onabort?.({} as never);
        this.whenEnded?.(false);
      });
      return;
    }
    task(() => {
      const { oncomplete } = this;
      this.oncomplete = null;
      oncomplete?.({} as never);
      this.whenEnded?.(true);
    });
  }

  #leave(): void {
    const { file } = this.db;
    file.transactions = file.transactions.filter((other) => other !== this);
    for (const other of file.transactions) task(() => other.step());
  }
}

class FakeObjectStore implements IdbObjectStore {
  readonly #tx: FakeTransaction;
  readonly #table: Table;
  constructor(tx: FakeTransaction, table: Table) {
    this.#tx = tx;
    this.#table = table;
  }

  #read(run: () => unknown): IdbRequest {
    return this.#tx.enqueue(false, run);
  }

  get(key: IdbKey): IdbRequest {
    const at = this.#at(key);
    return this.#read(() => {
      const row = this.#table.rows.get(at);
      return row === undefined ? undefined : structuredClone(row.value);
    });
  }
  getAll(): IdbRequest {
    return this.#read(() => this.#table.sorted().map((row) => structuredClone(row.value)));
  }
  getAllKeys(): IdbRequest {
    return this.#read(() => this.#table.sorted().map((row) => structuredClone(row.key)));
  }
  count(): IdbRequest {
    return this.#read(() => this.#table.rows.size);
  }

  put(value: unknown, key?: IdbKey): IdbRequest {
    const copy = structuredClone(value);
    const { keyPath } = this.#table;
    if ((keyPath === null) === (key === undefined)) throw fail("DataError", "key and key path");
    const used = keyPath === null ? key : (copy as Record<string, unknown> | null)?.[keyPath];
    if (!isKey(used)) throw fail("DataError", "not a valid key");
    const at = this.#at(used);
    return this.#tx.enqueue(true, () => {
      const row: Row = { key: structuredClone(used), value: copy, size: sizeOf(copy) };
      this.#set(at, row);
      const { disk } = this.#tx.db.browser;
      if (disk.usage > disk.quota && disk.quotaShowsAt === "request") {
        throw fail("QuotaExceededError");
      }
      return used;
    });
  }

  delete(key: IdbKey): IdbRequest {
    const at = this.#at(key);
    return this.#tx.enqueue(true, () => this.#set(at, undefined));
  }

  #set(at: string, row: Row | undefined): void {
    const { disk } = this.#tx.db.browser;
    const { rows } = this.#table;
    const before = rows.get(at);
    const change = (next: Row | undefined, last: Row | undefined): void => {
      disk.usage += (next?.size ?? 0) - (last?.size ?? 0);
      if (next === undefined) rows.delete(at);
      else rows.set(at, next);
    };
    change(row, before);
    this.#tx.undoWith(() => change(before, row));
  }

  #at(key: IdbKey): string {
    if (!isKey(key)) throw fail("DataError", "not a valid key");
    return JSON.stringify(key);
  }
}

class FakeDatabase implements IdbDatabase {
  readonly browser: FakeBrowser;
  readonly file: DatabaseFile;
  readonly name: string;
  onversionchange: ((event: never) => void) | null = null;
  onclose: ((event: never) => void) | null = null;
  closing = false;
  dead = false;
  upgrade: FakeTransaction | null = null;

  constructor(browser: FakeBrowser, name: string, file: DatabaseFile) {
    this.browser = browser;
    this.name = name;
    this.file = file;
    file.connections.push(this);
  }

  get version(): number {
    return this.file.version;
  }
  get objectStoreNames(): { contains(name: string): boolean } {
    return { contains: (name) => this.file.tables.has(name) };
  }

  createObjectStore(name: string, options: { keyPath?: string } = {}): IdbObjectStore {
    const tx = this.upgrade;
    if (tx?.state !== "open") throw fail("InvalidStateError", "not in a version change");
    if (this.file.tables.has(name)) throw fail("ConstraintError", `${name} exists`);
    this.file.tables.set(name, new Table(options.keyPath ?? null));
    tx.undoWith(() => this.file.tables.delete(name));
    return tx.objectStore(name);
  }

  transaction(
    names: string[],
    mode: "readonly" | "readwrite",
    options: { durability?: string } = {},
  ): FakeTransaction {
    if (this.closing || this.dead) throw fail("InvalidStateError", "the connection is closed");
    for (const name of names) {
      if (!this.file.tables.has(name)) throw fail("NotFoundError", `no object store ${name}`);
    }
    const { browser } = this;
    const durability = browser.knowsDurability ? (options.durability ?? "default") : undefined;
    return new FakeTransaction(this, names, mode, durability);
  }

  close(): void {
    this.closing = true;
  }

  get idle(): boolean {
    return this.dead || (this.closing && !this.file.transactions.some((tx) => tx.db === this));
  }

  /** The browser ends this connection, as when the user clears the storage. */
  forceClose(): void {
    for (const tx of this.file.transactions.filter((tx) => tx.db === this)) tx.kill();
    this.closing = true;
    task(() => this.onclose?.({} as never));
  }
}

/** One process of the app over a disk. Killing it ends every connection and lock it holds. */
export class FakeBrowser implements IdbFactory {
  readonly disk: FakeDisk;
  /** False: an older web view that ignores the durability option, so no commit is strict. */
  knowsDurability = true;
  #dead = false;
  #stepsLeft: number | null = null;
  #steps = 0;
  #connections: FakeDatabase[] = [];
  #openFailures: string[] = [];
  #locksHeld: { readonly name: string; readonly release: () => void }[] = [];

  constructor(disk: FakeDisk) {
    this.disk = disk;
  }

  /** How many steps of writing transactions have run: each request, and both sides of a commit. */
  get steps(): number {
    return this.#steps;
  }

  killAfterSteps(steps: number | null): void {
    this.#stepsLeft = steps;
  }

  /** The next calls of `open` fail with these errors. */
  failOpens(...names: string[]): void {
    this.#openFailures.push(...names);
  }

  /** Returns true when the process dies at this step. */
  tick(): boolean {
    this.#steps++;
    if (this.#stepsLeft === null) return false;
    if (this.#stepsLeft > 0) {
      this.#stepsLeft--;
      return false;
    }
    this.kill();
    return true;
  }

  kill(): void {
    if (this.#dead) return;
    this.#dead = true;
    const files = new Set<DatabaseFile>();
    for (const db of this.#connections) {
      files.add(db.file);
      for (const tx of [...db.file.transactions]) if (tx.db === db) tx.kill();
      db.dead = true;
      db.file.connections = db.file.connections.filter((other) => other !== db);
    }
    for (const file of files) {
      for (const undo of file.volatile.reverse()) undo();
      file.volatile = [];
    }
    for (const [name, file] of this.disk.files) {
      if (file.version === 0) this.disk.files.delete(name);
    }
    for (const { name } of this.#locksHeld) this.disk.lockHolders.delete(name);
  }

  forceCloseAll(): void {
    for (const db of this.#connections) db.forceClose();
  }

  open(name: string, version?: number): IdbOpenRequest {
    const request = new FakeRequest();
    const failure = this.#openFailures.shift();
    task(() => {
      if (failure !== undefined) request.failWith(fail(failure));
      else void this.#open(request, name, version);
    });
    return request;
  }

  async #open(request: FakeRequest, name: string, version: number | undefined): Promise<void> {
    if (this.#dead) {
      request.failWith(fail("AbortError", "the process died"));
      return;
    }
    let file = this.disk.files.get(name);
    if (file === undefined) {
      file = new DatabaseFile();
      this.disk.files.set(name, file);
    }
    const from = file.version;
    const to = version ?? (from === 0 ? 1 : from);
    if (to < from) {
      request.failWith(fail("VersionError", "the stored version is newer"));
      return;
    }
    if (to > from && !(await this.#othersClosed(request, file))) return;
    const db = new FakeDatabase(this, name, file);
    this.#connections.push(db);
    if (to > from) {
      const tx = new FakeTransaction(db, [], "versionchange", "relaxed");
      db.upgrade = tx;
      const opened = file;
      opened.version = to;
      tx.undoWith(() => {
        opened.version = from;
      });
      request.transaction = tx;
      request.setResult(db);
      const ended = new Promise<boolean>((resolve) => {
        tx.whenEnded = resolve;
      });
      request.onupgradeneeded?.({ oldVersion: from, newVersion: to } as never);
      const committed = await ended;
      request.transaction = null;
      db.upgrade = null;
      if (!committed || db.dead) {
        db.closing = true;
        opened.connections = opened.connections.filter((other) => other !== db);
        if (opened.version === 0) this.disk.files.delete(name);
        request.failWith(tx.error ?? fail("AbortError", "the version change was aborted"));
        return;
      }
    }
    request.succeed(db);
  }

  async #othersClosed(request: FakeRequest, file: DatabaseFile): Promise<boolean> {
    const open = (): FakeDatabase[] => file.connections.filter((db) => !db.idle);
    for (const db of open()) db.onversionchange?.({} as never);
    await nextTask();
    if (open().length > 0) request.onblocked?.({} as never);
    while (open().length > 0) {
      await nextTask();
      if (this.#dead) return false;
    }
    return true;
  }

  deleteDatabase(name: string): IdbOpenRequest {
    const request = new FakeRequest();
    task(async () => {
      const file = this.disk.files.get(name);
      if (file !== undefined) {
        if (!(await this.#othersClosed(request, file))) return;
        for (const table of file.tables.values()) {
          for (const row of table.rows.values()) this.disk.usage -= row.size;
        }
        this.disk.files.delete(name);
      }
      request.succeed(undefined);
    });
    return request;
  }

  async databases(): Promise<{ name: string; version: number }[]> {
    return [...this.disk.files].map(([name, file]) => ({ name, version: file.version }));
  }

  /** `navigator.locks` of this process, over the locks of the whole device. */
  readonly locks = {
    request: async (
      name: string,
      _options: { ifAvailable: boolean },
      callback: (lock: unknown) => Promise<void> | undefined,
    ): Promise<unknown> => {
      const { lockHolders } = this.disk;
      if (lockHolders.has(name)) return callback(null);
      lockHolders.set(name, this);
      this.#locksHeld.push({ name, release: () => lockHolders.delete(name) });
      try {
        return await callback({ name });
      } finally {
        if (lockHolders.get(name) === this && !this.#dead) lockHolders.delete(name);
      }
    },
  };
}
