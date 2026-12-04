/**
 * The device's own work for a vault of many files grows with the files, and not with their square: a
 * first sync, a start, a first pull and a folder renamed locally, each with twice the files. The work
 * is counted and not timed (`visited`): the entries of arrays, maps and sets the machine looks at, in
 * its own steps only. Every run counts the same, on any computer. Copying an array as a whole is not
 * counted: a commit copies its table's pointers, which costs microseconds.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Binding,
  type ContentHash,
  type DeviceEnv,
  type DeviceStoreSnapshot,
  type DeviceSyncState,
  type DeviceTransaction,
  type FileId,
  type LocalFileInfo,
  type Operation,
  type OperationId,
  type OperationResult,
  type QueueItem,
  type Response,
  type SequencedRequest,
  sha256ContentHash,
  type TransferRequest,
  toByteSize,
  type VaultPath,
} from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import { type DeviceInput, deviceMachine } from "#src/machine.js";
import type { DeviceState } from "#src/state.js";
import { E1, pos, Rig, rev, seq, TAG, text } from "./harness.js";

const FEW = 4_000;
const MANY = 8_000;
/** How many times the work twice the files may take. */
const MOST = 2.4;

/** Entries looked at since the count began. */
let visited = 0;
let counting = false;

type Method = (this: unknown, ...args: never[]) => unknown;

function replace(proto: object, name: PropertyKey, wrap: (method: Method) => Method): () => void {
  const own = Object.getOwnPropertyDescriptor(proto, name) as PropertyDescriptor;
  Object.defineProperty(proto, name, { ...own, value: wrap(own.value as Method) });
  return () => {
    Object.defineProperty(proto, name, own);
  };
}

/** An iterator counts as a look at every entry, though a loop may stop before the last. */
const iterates = (method: Method): Method =>
  function (this: unknown, ...args) {
    if (counting) {
      const { length, size } = this as { length?: number; size?: number };
      visited += length ?? size ?? 0;
    }
    return method.apply(this, args);
  };

/** A method that asks a function about each entry until it has its answer. */
const asks = (method: Method): Method =>
  function (this: unknown, ...args) {
    const [ask, ...rest] = args as unknown[] as [(...a: unknown[]) => unknown, ...never[]];
    if (!counting || typeof ask !== "function") return method.apply(this, args);
    const counted = function (this: unknown, ...entry: unknown[]): unknown {
      visited += 1;
      return ask.apply(this, entry);
    };
    return method.apply(this, [counted as never, ...rest]);
  };

/** A method that compares entries up to the one it finds. */
const searches = (method: Method): Method =>
  function (this: unknown, ...args) {
    if (counting) {
      const at = place.apply(this, args);
      visited += at < 0 ? (this as unknown[]).length : at + 1;
    }
    return method.apply(this, args);
  };
const place = Array.prototype.indexOf as Method as (this: unknown, ...args: never[]) => number;

const ASKING = ["every", "filter", "find", "findIndex", "findLast", "findLastIndex"] as const;
const MORE = ["flatMap", "forEach", "map", "reduce", "some", "sort"] as const;

/** Counts what the machine looks at until the returned function is called. */
function watch(): () => void {
  const undo: (() => void)[] = [];
  for (const name of [...ASKING, ...MORE]) undo.push(replace(Array.prototype, name, asks));
  for (const name of ["includes", "indexOf"]) undo.push(replace(Array.prototype, name, searches));
  for (const name of ["entries", "keys", "values", Symbol.iterator]) {
    undo.push(replace(Array.prototype, name, iterates));
    undo.push(replace(Map.prototype, name, iterates));
    undo.push(replace(Set.prototype, name, iterates));
  }
  return () => {
    for (const one of undo.reverse()) one();
  };
}

interface ServedFile {
  readonly id: FileId;
  path: VaultPath;
  hash: ContentHash;
  revision: ReturnType<typeof rev>;
  last: number;
}

/** Answers a lone device as a server does, and keeps just what the answers need. */
class Served {
  readonly files: ServedFile[] = [];
  readonly content = new Map<ContentHash, string>();
  readonly #created: ServedFile[] = [];
  #seq = 100;

  #at(n: number) {
    return pos(n);
  }

  #operation(op: Operation | { kind: string; operationId: string; path: string; content: never }) {
    const operationId = op.operationId as OperationResult["operationId"];
    if (op.kind === "folder-move") {
      const members = (op as Extract<Operation, { kind: "folder-move" }>).members;
      this.#seq += 1;
      const [first] = members;
      return {
        operationId,
        outcome: "committed",
        revision: rev(`R${this.#seq}`),
        position: this.#at(this.#seq),
        file: first?.file,
        currentPath: first?.toPath,
        skippedMembers: [],
      };
    }
    const { path, content } = op as { path: VaultPath; content: { hash: ContentHash } };
    if (!this.content.has(content.hash)) {
      return { operationId, outcome: "content-missing", missingContent: [content.hash] };
    }
    this.#seq += 1;
    const file: ServedFile = {
      id: `F${this.#seq}` as FileId,
      path,
      hash: content.hash,
      revision: rev(`R${this.#seq}`),
      last: this.#seq,
    };
    this.files.push(file);
    this.#created.push(file);
    return {
      operationId,
      outcome: "committed",
      revision: file.revision,
      contentHash: content.hash,
      position: this.#at(this.#seq),
      file: file.id,
      currentPath: path,
    };
  }

  answer(request: SequencedRequest): Response {
    const base = {
      version: 1,
      epoch: E1,
      signedEpoch: { epoch: E1, tag: TAG },
      requestCounter: request.nonce.counter,
    };
    switch (request.kind) {
      case "cold-start-begin":
        return {
          ...base,
          kind: "cold-start-begun",
          lineage: { lineage: "L2", epoch: E1, tag: TAG },
        } as never;
      case "manifest":
        return {
          ...base,
          kind: "manifest-page",
          snapshot: this.#at(this.#seq),
          totalFiles: this.files.length,
          files: this.files.map((f) => ({
            file: f.id,
            path: f.path,
            revision: f.revision,
            hash: f.hash,
            size: 4,
            lastSeq: seq(f.last),
          })),
          nextPageToken: null,
        } as never;
      case "offer":
      case "push": {
        const ops = request.kind === "offer" ? request.offers : request.operations;
        const results = ops.map((op) => this.#operation(op as never));
        const kind = request.kind === "offer" ? "offer-result" : "push-result";
        return { ...base, kind, results, seen: this.#at(this.#seq) } as never;
      }
      case "pull": {
        const from = Number(request.cursor?.seq ?? 100n);
        const start = this.#created.findIndex((f) => f.last > from);
        const page = start < 0 ? [] : this.#created.slice(start, start + 100);
        const end = page.at(-1)?.last ?? this.#seq;
        return {
          ...base,
          kind: "pull-page",
          start: request.cursor,
          end: this.#at(end),
          entries: page.map((f) => ({
            kind: "create",
            seq: seq(f.last),
            file: null,
            revisions: [
              {
                file: f.id,
                revision: f.revision,
                hash: f.hash,
                size: 4,
                path: f.path,
                state: "live",
                changes: ["content", "path"],
                role: "current",
              },
            ],
            members: [],
            holdId: null,
            autoMerged: false,
            envelope: null,
          })),
          more: end < this.#seq,
          remainingBeforePage: page.length,
          head: this.#at(this.#seq),
          floor: 0n,
          continuation: null,
        } as never;
      }
      default:
        throw new Error(`no answer to ${request.kind}`);
    }
  }

  transfer(request: TransferRequest): Response {
    const base = {
      version: 1,
      epoch: E1,
      signedEpoch: { epoch: E1, tag: TAG },
      requestCounter: null,
    };
    switch (request.kind) {
      case "upload-status":
        return { ...base, kind: "upload-status", state: "open", receivedChunks: [] } as never;
      case "upload-chunk":
        this.content.set(request.hash, request.bytes);
        return {
          ...base,
          kind: "upload-chunk",
          accepted: true,
          state: "complete",
          receivedChunks: [0],
        } as never;
      default: {
        const { source } = request as Extract<TransferRequest, { kind: "download" }>;
        const revision = "revision" in source ? source.revision.revision : null;
        const file = this.#created[Number(String(revision).slice(1)) - 101] as ServedFile;
        const bytes = this.content.get(file.hash) as string;
        const size =
          bytes.length === 0 ? 0 : Math.floor((bytes.replaceAll("=", "").length * 3) / 4);
        return {
          ...base,
          kind: "download",
          hash: file.hash,
          offset: 0,
          totalSize: size,
          bytes,
        } as never;
      }
    }
  }
}

/** A device whose vault and store are plain maps. */
class Light {
  readonly files = new Map<VaultPath, Uint8Array>();
  readonly staged = new Map<ContentHash, Uint8Array>();
  readonly #served: Served;
  readonly #config = new Rig().config;
  readonly bindings = new Map<FileId, Binding>();
  readonly #queue = new Map<OperationId, QueueItem>();
  synced: DeviceSyncState | null = null;
  state: DeviceState;
  /** What the machine looked at. */
  took = 0;
  #random = 0;
  #inputs: DeviceInput[] = [];
  readonly #env: DeviceEnv = {
    random: (bytes) => {
      this.#random++;
      const out = new Uint8Array(bytes);
      new DataView(out.buffer).setUint32(0, this.#random);
      return out;
    },
  };

  readonly #writes: boolean;

  /** `writes` says whether the text of its commits is counted. */
  constructor(served: Served, writes = false) {
    this.#writes = writes;
    this.#served = served;
    this.state = deviceMachine.start(this.#config);
  }

  start(): this {
    this.state = deviceMachine.start(this.#config);
    return this.input({ kind: "start" });
  }

  input(first: DeviceInput): this {
    this.#inputs.push(first);
    for (let at = 0; at < this.#inputs.length; at++) {
      const before = visited;
      counting = true;
      const { state, effects } = deviceMachine.step(
        this.state,
        this.#inputs[at] as DeviceInput,
        this.#env,
      );
      counting = false;
      this.took += visited - before;
      this.state = state;
      for (const effect of effects) {
        const value = this.#perform(effect) ?? null;
        const result = { effect: effect.kind, value } as never;
        this.#inputs.push({ kind: "effect-result", id: effect.id, result });
        if (effect.kind === "send") {
          this.#inputs.push({ kind: "response", response: this.#served.answer(effect.request) });
        }
      }
    }
    this.#inputs = [];
    return this;
  }

  /** Characters of every commit, as a store that writes its rows as text has them. */
  wrote = 0;

  #commit(tx: DeviceTransaction): void {
    if (this.#writes)
      this.wrote += JSON.stringify(tx, (_, v) => (typeof v === "bigint" ? `${v}` : v)).length;
    // No device here starts again inside a reconcile, so what one leaves out is not read back.
    this.synced = tx.state ?? this.synced;
    for (const file of tx.removeBindings ?? []) this.bindings.delete(file);
    for (const binding of tx.putBindings ?? []) this.bindings.set(binding.fileId, binding);
    for (const id of tx.removeQueue ?? []) this.#queue.delete(id);
    for (const item of tx.putQueue ?? []) this.#queue.set(item.operationId, item);
  }

  /** Nothing is ever blocked, held or missing here, and no intent is open when the device starts. */
  #load(): DeviceStoreSnapshot | { kind: "lost" } {
    if (this.synced === null) return { kind: "lost" };
    return {
      state: this.synced,
      bindings: [...this.bindings.values()],
      queue: [...this.#queue.values()],
      staged: [],
      blocked: [],
      held: [],
      missing: [],
      exclusions: [],
      intents: [],
    };
  }

  #perform(effect: DeviceEffect): unknown {
    switch (effect.kind) {
      case "load-durable":
        return this.#load();
      case "read-capabilities":
        return { excludedFolders: [] };
      case "device-commit":
        return this.#commit(effect.transaction);
      case "stage-content":
        this.staged.set(effect.hash, effect.bytes);
        return null;
      case "hash-content":
        return sha256ContentHash(effect.bytes);
      case "vault-read":
        return this.files.get(effect.path);
      case "vault-hash": {
        const bytes = this.files.get(effect.path);
        return bytes === undefined ? null : sha256ContentHash(bytes);
      }
      case "vault-list":
        return [...this.files].map(
          ([path, bytes]): LocalFileInfo => ({
            path,
            size: toByteSize(bytes.length),
            modifiedMs: 0,
          }),
        );
      case "read-staged":
        return this.staged.get(effect.hash);
      case "vault-apply": {
        const { path, contentHash } = effect.intent;
        assert.equal(effect.intent.action, "write");
        this.files.set(path, this.staged.get(contentHash as ContentHash) as Uint8Array);
        return { kind: "applied" };
      }
      case "transfer":
        return this.#served.transfer(effect.request);
      default:
        return null;
    }
  }
}

const noteOf = (n: number, of: number): VaultPath =>
  `${n < of / 2 ? "big" : "other"}/part ${n % 40}/note ${n}.md` as VaultPath;

interface Took {
  readonly firstSync: number;
  readonly start: number;
  readonly firstPull: number;
  readonly folderRename: number;
}

/** What each of them took the machine, with `count` files. */
function measure(count: number): Took {
  const served = new Served();
  const a = new Light(served);
  for (let n = 0; n < count; n++) a.files.set(noteOf(n, count), text(`note ${n}`));
  const since = (device: Light, work: () => void): number => {
    const before = device.took;
    work();
    return device.took - before;
  };
  const firstSync = since(a, () => a.start());
  assert.equal(a.bindings.size, count);
  assert.equal(served.files.length, count);
  const start = since(a, () => a.start());
  const b = new Light(served);
  const firstPull = since(b, () => b.start());
  assert.equal(b.files.size, count);
  for (let n = 0; n < count / 2; n++) {
    const from = noteOf(n, count);
    const bytes = a.files.get(from) as Uint8Array;
    a.files.delete(from);
    a.files.set(`moved${from.slice("big".length)}` as VaultPath, bytes);
  }
  const renamed = { kind: "rename", path: "big", toPath: "moved", modifiedMs: 0 } as never;
  const folderRename = since(a, () => a.input({ kind: "vault-event", event: renamed }));
  assert.equal(
    [...a.bindings.values()].filter((x) => x.path.startsWith("moved/")).length,
    count / 2,
  );
  return { firstSync, start, firstPull, folderRename };
}

test("a first sync writes the same for each file, however many there are", () => {
  const perFile = (count: number): number => {
    const device = new Light(new Served(), true);
    for (let n = 0; n < count; n++) device.files.set(noteOf(n, count), text(`note ${n}`));
    return device.start().wrote / count;
  };
  const [few, many] = [perFile(250), perFile(1_000)];
  assert.ok(many < few * 1.1, `${many} characters a file against ${few}`);
});

test("twice the files take about twice the work", { timeout: 300_000 }, () => {
  const stop = watch();
  try {
    const few = measure(FEW);
    const many = measure(MANY);
    for (const part of ["firstSync", "start", "firstPull", "folderRename"] as const) {
      const ratio = many[part] / few[part];
      const said = `${part}: ${ratio.toFixed(2)} times the work for ${MANY} files as for ${FEW}`;
      assert.ok(few[part] > FEW, `${part} is counted`);
      assert.ok(ratio < MOST, said);
    }
  } finally {
    counting = false;
    stop();
  }
});
