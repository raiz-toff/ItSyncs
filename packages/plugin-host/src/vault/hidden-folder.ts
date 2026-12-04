/**
 * The host's hidden folder (A2). The core names temporary paths below it, and the host keeps two
 * kinds of files of its own there: a verified copy of new bytes about to be placed, and an old file
 * moved aside while its replacement lands. Beside every file moved here lies a note that says where
 * it came from, written before the move, so a start after a kill can put it back. A file a delete
 * removes passes through its own path below `bin`, which says where it came from, on its way to the
 * bin, so it needs no note and the bin shows its own name.
 */
import { type ContentHash, isContentHash, isVaultPath, type VaultPath } from "@obsidockd/protocol";
import type { VaultIo } from "./io.js";
import { bytesOf, textOf } from "./text.js";

export const HIDDEN_FOLDER = ".sync-tmp";
const NOTE = ".json";
const BIN = `${HIDDEN_FOLDER}/bin`;

export type MovedNote =
  /** Replaced in place: when `newHash` stands at `from`, the replacement is complete. */
  | {
      readonly kind: "replace";
      readonly from: VaultPath;
      readonly expected: ContentHash;
      readonly newHash: ContentHash;
    }
  /** On its way to `to`: when its bytes stand there, the move is complete. */
  | {
      readonly kind: "move";
      readonly from: VaultPath;
      readonly expected: ContentHash;
      readonly to: VaultPath;
    }
  /** A step of a folder move. An open intent explains it. */
  | { readonly kind: "group"; readonly from: VaultPath; readonly expected: ContentHash };

/** What a name in the hidden folder stands for. */
export type HiddenName = "copy" | "aside" | "group" | "note" | "unknown";

function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function hiddenKind(path: string): HiddenName {
  const name = nameOf(path);
  if (name.endsWith(NOTE)) return "note";
  if (/^new-\d+$/.test(name)) return "copy";
  if (/^aside-\d+-\d+$/.test(name)) return "aside";
  if (/^\d+-\d+$/.test(name)) return "group";
  return "unknown";
}

function readNote(bytes: Uint8Array): MovedNote | null {
  const text = textOf(bytes);
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const note = value as Record<string, unknown>;
  if (!isVaultPath(note.from) || !isContentHash(note.expected)) return null;
  if (note.kind === "group") return { kind: "group", from: note.from, expected: note.expected };
  if (note.kind === "replace" && isContentHash(note.newHash)) {
    return { kind: "replace", from: note.from, expected: note.expected, newHash: note.newHash };
  }
  if (note.kind === "move" && isVaultPath(note.to)) {
    return { kind: "move", from: note.from, expected: note.expected, to: note.to };
  }
  return null;
}

export class HiddenFolder {
  readonly #io: VaultIo;
  #asides = 0;

  constructor(io: VaultIo) {
    this.#io = io;
  }

  async ensure(): Promise<void> {
    const { adapter } = this.#io;
    if (await adapter.exists(HIDDEN_FOLDER, true)) return;
    await adapter.mkdir(HIDDEN_FOLDER);
  }

  copyPath(intentId: number): string {
    return `${HIDDEN_FOLDER}/new-${intentId}`;
  }

  /** A name no file in the folder has, so moving a file there can overwrite nothing. */
  async freeAside(intentId: number): Promise<string> {
    for (;;) {
      const path = `${HIDDEN_FOLDER}/aside-${intentId}-${this.#asides++}`;
      if (!(await this.exists(path)) && !(await this.exists(`${path}${NOTE}`))) return path;
    }
  }

  /** Where a file of the vault waits on its way to the bin. Its folders are made. */
  async binPath(raw: string): Promise<string> {
    const path = `${BIN}/${raw}`;
    const folder = path.slice(0, path.lastIndexOf("/"));
    if (!(await this.exists(folder))) await this.#io.adapter.mkdir(folder);
    return path;
  }

  /** The files a kill left on their way to the bin, each with the vault path it came from. */
  async binned(): Promise<{ readonly file: string; readonly from: string }[]> {
    const { adapter } = this.#io;
    const out: { file: string; from: string }[] = [];
    const walk = async (folder: string): Promise<void> => {
      const { files, folders } = await adapter.list(folder);
      for (const file of [...files].sort()) out.push({ file, from: file.slice(BIN.length + 1) });
      for (const inner of [...folders].sort()) await walk(inner);
    };
    if (await this.exists(BIN)) await walk(BIN);
    return out;
  }

  exists(path: string): Promise<boolean> {
    return this.#io.adapter.exists(path, true);
  }

  async read(path: string): Promise<Uint8Array | null> {
    return (await this.exists(path)) ? this.#io.adapter.readBinary(path) : null;
  }

  async writeCopy(path: string, bytes: Uint8Array): Promise<void> {
    await this.ensure();
    await this.#io.adapter.writeBinary(path, bytes);
  }

  async writeNote(path: string, note: MovedNote): Promise<void> {
    await this.ensure();
    const bytes = bytesOf(JSON.stringify(note));
    if (bytes === null) throw new Error("a note names an unreadable path");
    await this.#io.adapter.writeBinary(`${path}${NOTE}`, bytes);
  }

  async note(path: string): Promise<MovedNote | null> {
    const bytes = await this.read(`${path}${NOTE}`);
    return bytes === null ? null : readNote(bytes);
  }

  async dropNote(path: string): Promise<void> {
    if (await this.exists(`${path}${NOTE}`)) await this.#io.adapter.remove(`${path}${NOTE}`);
  }

  /** Removes a file of the folder first and its note last, so a file never loses its note. */
  async drop(path: string): Promise<void> {
    const { adapter } = this.#io;
    if (await this.exists(path)) await adapter.remove(path);
    await this.dropNote(path);
  }

  /** The files of the folder, notes left out. */
  async files(): Promise<{ readonly files: string[]; readonly notes: string[] }> {
    const { adapter } = this.#io;
    if (!(await adapter.exists(HIDDEN_FOLDER, true))) return { files: [], notes: [] };
    const { files } = await adapter.list(HIDDEN_FOLDER);
    const sorted = [...files].sort();
    return {
      files: sorted.filter((path) => hiddenKind(path) !== "note"),
      notes: sorted.filter((path) => hiddenKind(path) === "note"),
    };
  }

  /** The file a note belongs to. */
  fileOfNote(note: string): string {
    return note.slice(0, -NOTE.length);
  }
}
