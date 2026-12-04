/** Reads what a generation that was set aside still holds. It changes nothing there. */
import { type ContentHash, isContentHash, sha256ContentHash } from "@obsidockd/protocol";
import { type IdbDatabase, type IdbFactory, openDatabase, result, runTransaction } from "./idb.js";
import { isArrayBuffer } from "./meta.js";
import { PIECES } from "./tables.js";

export interface SalvagedContent {
  readonly bytes: Uint8Array;
  /** Whether the bytes are exactly the content the hash names. */
  readonly verified: boolean;
}

async function withGeneration<T>(
  factory: IdbFactory,
  name: string,
  absent: T,
  body: (db: IdbDatabase) => Promise<T>,
): Promise<T> {
  const db = await openDatabase(factory, name);
  if (db === null) return absent;
  try {
    return db.objectStoreNames.contains(PIECES) ? await body(db) : absent;
  } finally {
    db.close();
  }
}

async function pieceKeys(db: IdbDatabase): Promise<readonly [ContentHash, number][]> {
  const keys = await runTransaction(db, [PIECES], "readonly", (tx) =>
    result<unknown[]>(tx.objectStore(PIECES).getAllKeys()),
  );
  const out: [ContentHash, number][] = [];
  for (const key of keys) {
    if (Array.isArray(key) && isContentHash(key[0]) && typeof key[1] === "number") {
      out.push([key[0], key[1]]);
    }
  }
  return out;
}

/** The contents of which at least one piece is there. */
export function salvageList(factory: IdbFactory, name: string): Promise<readonly ContentHash[]> {
  return withGeneration(factory, name, [] as readonly ContentHash[], async (db) => [
    ...new Set((await pieceKeys(db)).map(([hash]) => hash)),
  ]);
}

export function salvageRead(
  factory: IdbFactory,
  name: string,
  hash: ContentHash,
): Promise<SalvagedContent | null> {
  return withGeneration(factory, name, null as SalvagedContent | null, async (db) => {
    const keys = (await pieceKeys(db)).filter(([found]) => found === hash);
    if (keys.length === 0) return null;
    const pieces = await runTransaction(db, [PIECES], "readonly", (tx) => {
      const store = tx.objectStore(PIECES);
      return Promise.all(keys.map((key) => result<unknown>(store.get([...key]))));
    });
    const buffers = pieces.filter(isArrayBuffer);
    const bytes = new Uint8Array(buffers.reduce((sum, piece) => sum + piece.byteLength, 0));
    let at = 0;
    for (const piece of buffers) {
      bytes.set(new Uint8Array(piece), at);
      at += piece.byteLength;
    }
    return { bytes, verified: sha256ContentHash(bytes) === hash };
  });
}
