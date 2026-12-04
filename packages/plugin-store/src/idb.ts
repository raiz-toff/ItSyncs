/**
 * The part of IndexedDB this store uses, as plain interfaces, so that the package needs no DOM
 * types. A browser's own objects fit them. Nothing here emulates IndexedDB.
 */
import { PluginStoreError, storeError } from "./errors.js";

export type IdbKey = string | (string | number)[];
export type IdbMode = "readonly" | "readwrite";

export interface IdbFailure {
  readonly name: string;
  readonly message: string;
}

export interface IdbRequest {
  readonly result: unknown;
  readonly error: IdbFailure | null;
  onsuccess: ((event: never) => void) | null;
  onerror: ((event: never) => void) | null;
}

export interface IdbOpenRequest extends IdbRequest {
  readonly transaction: IdbTransaction | null;
  onupgradeneeded: ((event: never) => void) | null;
  onblocked: ((event: never) => void) | null;
}

export interface IdbObjectStore {
  get(key: IdbKey): IdbRequest;
  getAll(): IdbRequest;
  getAllKeys(): IdbRequest;
  count(): IdbRequest;
  put(value: unknown, key?: IdbKey): IdbRequest;
  delete(key: IdbKey): IdbRequest;
}

export interface IdbTransaction {
  readonly error: IdbFailure | null;
  /** Absent where the browser does not know the option. */
  readonly durability?: string;
  oncomplete: ((event: never) => void) | null;
  onabort: ((event: never) => void) | null;
  objectStore(name: string): IdbObjectStore;
  abort(): void;
}

export interface IdbDatabase {
  readonly version: number;
  readonly objectStoreNames: { contains(name: string): boolean };
  onversionchange: ((event: never) => void) | null;
  onclose: ((event: never) => void) | null;
  createObjectStore(name: string, options?: { keyPath?: string }): IdbObjectStore;
  transaction(
    names: string[],
    mode: IdbMode,
    options?: { durability?: "strict" | "relaxed" | "default" },
  ): IdbTransaction;
  close(): void;
}

export interface IdbFactory {
  open(name: string, version?: number): IdbOpenRequest;
  deleteDatabase(name: string): IdbOpenRequest;
  databases?(): Promise<readonly { name?: string; version?: number }[]>;
}

/** The result of one request. Its continuation still runs inside the request's transaction. */
export function result<T>(request: IdbRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T);
    request.onerror = () => reject(storeError(request.error));
  });
}

/**
 * One transaction. It resolves on `complete`, never on a request's success, and asks for strict
 * durability. `body` may await nothing but requests of this transaction. When `body` fails, the
 * transaction is aborted and nothing of it is kept.
 */
export function runTransaction<T>(
  db: IdbDatabase,
  names: readonly string[],
  mode: IdbMode,
  body: (tx: IdbTransaction) => Promise<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let tx: IdbTransaction;
    try {
      tx = db.transaction([...names], mode, { durability: "strict" });
    } catch (error) {
      reject(storeError(error));
      return;
    }
    let outcome: { readonly value: T } | null = null;
    let failure: unknown = null;
    tx.oncomplete = () => {
      if (outcome !== null) resolve(outcome.value);
      else reject(new PluginStoreError("failed", "a transaction ended before its work"));
    };
    tx.onabort = () => {
      // A request that fails because the whole transaction was aborted says only that. The
      // transaction's own error says why.
      const aborted = failure instanceof PluginStoreError && failure.failure === "aborted";
      reject(storeError((aborted ? tx.error : null) ?? failure ?? tx.error ?? ABORTED));
    };
    body(tx).then(
      (value) => {
        outcome = { value };
      },
      (error: unknown) => {
        failure = error;
        try {
          tx.abort();
        } catch {
          // The transaction ended already: the request that failed aborts it, and `onabort` follows.
        }
      },
    );
  });
}

const ABORTED: IdbFailure = { name: "AbortError", message: "the transaction was aborted" };

/**
 * Opens a database. With a version, `upgrade` runs inside the version-change transaction, so an
 * upgrade happens whole or not at all. Without one, the database is opened as it is, and one that
 * does not exist is not made and gives null.
 */
export function openDatabase(
  factory: IdbFactory,
  name: string,
  version?: number,
  upgrade?: (db: IdbDatabase, tx: IdbTransaction, oldVersion: number) => Promise<void>,
): Promise<IdbDatabase | null> {
  return new Promise((resolve, reject) => {
    const request = version === undefined ? factory.open(name) : factory.open(name, version);
    let failure: unknown = null;
    let abandoned = false;
    let absent = false;
    const abort = (tx: IdbTransaction): void => {
      try {
        tx.abort();
      } catch {
        // Aborted already by the request that failed.
      }
    };
    request.onupgradeneeded = (event: { readonly oldVersion: number }) => {
      const tx = request.transaction as IdbTransaction;
      if (upgrade === undefined) {
        absent = true;
        abort(tx);
        return;
      }
      upgrade(request.result as IdbDatabase, tx, event.oldVersion).catch((error: unknown) => {
        failure = error;
        abort(tx);
      });
    };
    request.onblocked = () => {
      abandoned = true;
      reject(new PluginStoreError("blocked", `another connection holds ${name}`));
    };
    request.onsuccess = () => {
      const db = request.result as IdbDatabase;
      if (abandoned) db.close();
      else resolve(db);
    };
    request.onerror = () => {
      if (absent) resolve(null);
      else reject(storeError(failure ?? request.error));
    };
  });
}

export function deleteDatabase(factory: IdbFactory, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = factory.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(storeError(request.error));
    request.onblocked = () =>
      reject(new PluginStoreError("blocked", `another connection holds ${name}`));
  });
}
