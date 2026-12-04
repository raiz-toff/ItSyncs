/** Where remembered hashes outlive the app: a small database of their own. Losing it costs time. */
import type { HashCacheStorage, RememberedHash } from "@obsidockd/plugin-host";
import type { IdbFactory } from "@obsidockd/plugin-store";

type Database = NonNullable<Awaited<ReturnType<typeof open>>>;
const TABLE = "hashes";
const KEY = "all";

function open(factory: IdbFactory, name: string) {
  return new Promise<{
    transaction(
      names: string[],
      mode: "readonly" | "readwrite",
    ): {
      objectStore(name: string): {
        get(key: string): { result: unknown; onsuccess: unknown; onerror: unknown };
        put(value: unknown, key: string): unknown;
      };
      oncomplete: unknown;
      onabort: unknown;
    };
    close(): void;
  } | null>((resolve) => {
    const request = factory.open(name, 1);
    request.onupgradeneeded = () => {
      (request.result as { createObjectStore(name: string): unknown }).createObjectStore(TABLE);
    };
    request.onsuccess = () => resolve(request.result as never);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

export function hashMemory(factory: IdbFactory | null, storeId: string): HashCacheStorage {
  const name = `obsidockd-hashes-${storeId}`;
  const withDatabase = async <T>(run: (db: Database) => Promise<T>, otherwise: T): Promise<T> => {
    if (factory === null) return otherwise;
    try {
      const db = await open(factory, name);
      if (db === null) return otherwise;
      try {
        return await run(db);
      } finally {
        db.close();
      }
    } catch {
      return otherwise;
    }
  };
  return {
    load: () =>
      withDatabase<readonly RememberedHash[]>(
        (db) =>
          new Promise((resolve) => {
            const request = db.transaction([TABLE], "readonly").objectStore(TABLE).get(KEY);
            request.onsuccess = () =>
              resolve(Array.isArray(request.result) ? (request.result as RememberedHash[]) : []);
            request.onerror = () => resolve([]);
          }),
        [],
      ),
    save: (entries) =>
      withDatabase<void>(
        (db) =>
          new Promise((resolve) => {
            const tx = db.transaction([TABLE], "readwrite");
            tx.oncomplete = () => resolve();
            tx.onabort = () => resolve();
            tx.objectStore(TABLE).put([...entries], KEY);
          }),
        undefined,
      ),
  };
}
