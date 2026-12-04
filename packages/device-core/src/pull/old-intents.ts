/**
 * The intents of a store written before `VaultIntent.fileId` existed (data-model 3.6).
 *
 * Until then an intent was found by its path. Here, and only here, it is still found so, once, when
 * the store is loaded: the answer is committed before anything else runs, and every later step
 * finds the intent by its file.
 *
 * A write that waits for a conflict copy and belongs to no binding at its path is one whose file the
 * user moved away while it waited (seeds 3979 and 5899): nothing at the path is left to finish and
 * nothing there was recorded while it stood. It is its file's when the queued copy says whose; with
 * no such copy it ends, and the startup scan reads the path again.
 */
import type {
  Binding,
  DeviceStoreSnapshot,
  DeviceTransaction,
  FileId,
  VaultIntent,
} from "@obsidockd/protocol";
import { isLive } from "../core.js";
import { bindingOfFile, heldAt } from "../tables.js";

/** The file of the binding the intent was found by, with pending values at the intent's path. */
function pendingFileAt(store: DeviceStoreSnapshot, intent: VaultIntent): FileId | null {
  const found = store.bindings.find(
    (b) => isLive(b) && b.pending !== null && b.path === intent.path,
  );
  return found?.fileId ?? null;
}

/** The file a cold-start download's write was found by: one to fetch at the path, of those bytes. */
function downloadedFileAt(store: DeviceStoreSnapshot, intent: VaultIntent): FileId | null {
  if (intent.action !== "write") return null;
  const found = store.bindings.find(
    (b) =>
      isLive(b) && b.needsCurrent && b.path === intent.path && b.baseHash === intent.contentHash,
  );
  return found?.fileId ?? null;
}

/** The binding carries the waiting write's pending values, wherever the user put the file since. */
function carriesWrite(binding: Binding, intent: VaultIntent): boolean {
  const { pending } = binding;
  return (
    isLive(binding) &&
    pending !== null &&
    pending.path === intent.path &&
    pending.baseHash === intent.contentHash
  );
}

/** The file of the one queued copy that can be the copy `intent` waits for, or null. */
function copiedFile(store: DeviceStoreSnapshot, taken: ReadonlySet<FileId>): FileId | null {
  const files = new Set<FileId>();
  for (const { kind, target } of store.queue) {
    if (kind !== "conflict-copy" || target.kind !== "file" || taken.has(target.file)) continue;
    const binding = bindingOfFile(store.bindings, target.file);
    if (binding !== undefined && isLive(binding)) files.add(target.file);
  }
  const [file] = files;
  return files.size === 1 && file !== undefined ? file : null;
}

function waitingWriteOf(
  store: DeviceStoreSnapshot,
  intent: VaultIntent,
  taken: ReadonlySet<FileId>,
): FileId | null {
  const carrying = store.bindings.find((b) => carriesWrite(b, intent));
  return carrying?.fileId ?? pendingFileAt(store, intent) ?? copiedFile(store, taken);
}

/** What gives every stored intent its file, or null when each one has it. */
export function oldIntents(store: DeviceStoreSnapshot): DeviceTransaction | null {
  const old = store.intents.filter((intent) => intent.fileId === undefined);
  if (old.length === 0) return null;
  const putIntents: VaultIntent[] = [];
  const removeIntents: VaultIntent["intentId"][] = [];
  const taken = new Set<FileId>();
  for (const intent of store.intents) if (intent.fileId) taken.add(intent.fileId);
  for (const intent of old) {
    if (intent.steps !== null) {
      putIntents.push({ ...intent, fileId: null });
    } else if (intent.action === "remove-held") {
      const held = heldAt(store.held, intent.path);
      putIntents.push({ ...intent, fileId: held?.fileId ?? null });
    } else if (intent.awaitingCopy) {
      const fileId = waitingWriteOf(store, intent, taken);
      if (fileId === null) {
        removeIntents.push(intent.intentId);
        continue;
      }
      taken.add(fileId);
      putIntents.push({ ...intent, fileId });
    } else {
      const fileId = pendingFileAt(store, intent) ?? downloadedFileAt(store, intent);
      putIntents.push({ ...intent, fileId });
    }
  }
  return {
    ...(putIntents.length === 0 ? {} : { putIntents }),
    ...(removeIntents.length === 0 ? {} : { removeIntents }),
  };
}
