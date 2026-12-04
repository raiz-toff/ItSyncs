/** Hand-built files and revision lines for the decision-table tests. */
import {
  type CanonicalKey,
  type ContentHash,
  type FileId,
  type OperationId,
  type RevisionChange,
  type RevisionState,
  toByteSize,
  toSeq,
  type VaultPath,
} from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import { buildRevision, newFileId, newRevisionId } from "#src/journal/revisions.js";
import type { File, Revision } from "#src/ports/index.js";

export const PATHS = new ScriptedPathPolicy({
  rejected: ["bad.md"],
  outsideSyncedSet: ["excluded"],
});

export function hash(byte: number): ContentHash {
  return `sha256:${byte.toString(16).padStart(2, "0").repeat(32)}` as ContentHash;
}

export function path(text: string): VaultPath {
  return text as VaultPath;
}

let next = 1;
export function counterRandom(bytes: number): Uint8Array {
  const out = new Uint8Array(bytes);
  out[bytes - 1] = next & 255;
  out[bytes - 2] = (next >> 8) & 255;
  out[bytes - 3] = (next >> 16) & 255;
  next++;
  return out;
}

const OP = "AAAAAAAAAAAAAAAAAAAAAA" as OperationId;

/** One file's line of revisions, built through the real revision code. */
export class Line {
  readonly revisions: Revision[] = [];
  file: File;
  #seq = 1n;

  constructor(
    at: string,
    content: ContentHash = hash(1),
    fileId: FileId = newFileId(counterRandom),
  ) {
    const built = buildRevision({
      vault: "vault-1",
      before: null,
      latest: null,
      revisionId: newRevisionId(counterRandom),
      fileId,
      path: path(at),
      canonicalKey: PATHS.canonicalKey(path(at)),
      contentHash: content,
      size: toByteSize(1),
      state: "live",
      changes: ["content", "path"],
      origin: "device",
      operationId: OP,
      seq: toSeq(this.#seq),
      base: null,
    });
    this.file = built.file;
    this.revisions.push(built.revision);
  }

  get latest(): Revision {
    return this.revisions[this.revisions.length - 1] as Revision;
  }

  get first(): Revision {
    return this.revisions[0] as Revision;
  }

  byId(id: string): Revision {
    const found = this.revisions.find((revision) => revision.revisionId === id);
    if (found === undefined) throw new RangeError("not on this line");
    return found;
  }

  get latestContent(): Revision {
    return this.byId(this.file.latestContentRevision);
  }

  get latestPath(): Revision {
    return this.byId(this.file.latestPathRevision);
  }

  #add(
    changes: RevisionChange[],
    options: { at?: string; content?: ContentHash; state?: RevisionState },
  ): this {
    this.#seq++;
    const at = path(options.at ?? this.file.path);
    const built = buildRevision({
      vault: "vault-1",
      before: this.file,
      latest: this.latest,
      revisionId: newRevisionId(counterRandom),
      fileId: this.file.fileId,
      path: at,
      canonicalKey: PATHS.canonicalKey(at) as CanonicalKey,
      contentHash: options.content ?? this.latest.contentHash,
      size: toByteSize(1),
      state: options.state ?? "live",
      changes,
      origin: "device",
      operationId: OP,
      seq: toSeq(this.#seq),
      base: null,
    });
    this.file = built.file;
    this.revisions.push(built.revision);
    return this;
  }

  edit(content: ContentHash): this {
    return this.#add(["content"], { content });
  }

  move(to: string): this {
    return this.#add(["path"], { at: to });
  }

  delete(): this {
    return this.#add(["content"], { state: "deleted" });
  }
}
