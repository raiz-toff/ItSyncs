/**
 * An honest device and an honest server for tests of the ghost identity record: they do what the
 * protocol asks, through the real doubles and codec, so a checker that fails them fails everything.
 *
 * Requests are read back from a shared mailbox instead of being decoded, and content travels through
 * a shared content map instead of the transfer lane. Neither shortcut touches what the checkers see.
 */
import type { ContentHash, FileId, RevisionId, VaultPath } from "@obsidockd/protocol";
import { sha256ContentHash, toCounter, toSeq } from "@obsidockd/protocol";
import { ScriptedRun, type ScriptedRunOptions } from "#src/run.js";
import type { EffectBody } from "./driver-kit.js";
import {
  answer,
  bindingOf,
  commitOf,
  dcommit,
  deviceState,
  EPOCH,
  FILE,
  fileRow,
  H,
  type MachineInput,
  OP,
  on,
  positionAt,
  program,
  REV,
  request,
  response,
  type Step,
  scommit,
  send,
  sstore,
  stage,
  V,
  vmove,
  vread,
  vremove,
  vwrite,
} from "./ghost-attack-kit.js";

type Generated<T> = Generator<Step, T, never>;

const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const pathOf = (value: string): VaultPath => value as VaultPath;

/** What one honest device knows about a file bound at a path. */
interface Bound {
  readonly file: FileId;
  readonly rev: RevisionId;
  readonly hash: ContentHash;
  readonly path: VaultPath;
  readonly text: string;
}

interface Message {
  readonly device: string;
  readonly counter: bigint;
  readonly kind: "push" | "pull";
  readonly operation?: PushOperation;
  readonly cursor?: bigint;
}

type PushOperation =
  | {
      readonly kind: "create";
      readonly operationId: ReturnType<typeof OP>;
      readonly path: VaultPath;
      readonly hash: ContentHash;
    }
  | {
      readonly kind: "edit" | "conflict-copy";
      readonly operationId: ReturnType<typeof OP>;
      readonly file: FileId;
      readonly base: RevisionId;
      readonly hash: ContentHash;
    }
  | {
      readonly kind: "delete";
      readonly operationId: ReturnType<typeof OP>;
      readonly file: FileId;
      readonly base: RevisionId;
    }
  | {
      readonly kind: "move";
      readonly operationId: ReturnType<typeof OP>;
      readonly file: FileId;
      readonly base: RevisionId;
      readonly toPath: VaultPath;
    };

interface ServerFile {
  readonly file: FileId;
  rev: RevisionId;
  hash: ContentHash;
  text: string;
  path: VaultPath;
  ordinal: number;
  live: boolean;
}

interface PresentedRevision {
  readonly file: FileId;
  readonly rev: RevisionId;
  readonly hash: ContentHash;
  readonly path: VaultPath;
  readonly state: "live" | "deleted";
  readonly text: string;
}

interface JournalLine {
  readonly seq: bigint;
  readonly kind: string;
  readonly revision: PresentedRevision;
}

/** The one server and the devices of an honest run, sharing a mailbox and a content map. */
export class HonestWorld {
  readonly run: ScriptedRun;
  readonly #content = new Map<ContentHash, string>();
  readonly #mailbox: Message[] = [];
  readonly #files = new Map<FileId, ServerFile>();
  readonly #journal: JournalLine[] = [];
  #head = 0n;
  #nextId = 200;

  constructor(
    devices: readonly string[] = ["A"],
    options: Pick<ScriptedRunOptions, "faults"> = {},
  ) {
    const machines = new Map(devices.map((name) => [name, this.#deviceProgram(name)]));
    this.run = new ScriptedRun({
      ...options,
      devices,
      serverMachine: this.#serverProgram(),
      deviceMachine: this.#deviceDispatch(machines),
    });
    for (const device of devices) {
      this.run.seedDeviceCommit(device, { state: deviceState(0n) } as never);
    }
    this.run.apply({ kind: "settle" });
  }

  /** A scripted machine is one object per node, so the machine dispatches on which node runs it. */
  #deviceDispatch(machines: Map<string, unknown>): never {
    const names = [...machines.keys()];
    let starts = 0;
    return {
      start(env: unknown) {
        const name = names[starts % names.length] as string;
        starts += 1;
        const machine = machines.get(name) as {
          start(env: unknown): unknown;
          step(state: unknown, input: unknown, env: unknown): unknown;
        };
        return { machine, inner: machine.start(env) };
      },
      step(state: { machine: never; inner: never }, input: never, env: never) {
        const machine = state.machine as {
          step(s: unknown, i: unknown, e: unknown): { state: unknown; effects: unknown };
        };
        const next = machine.step(state.inner, input, env);
        return { state: { machine, inner: next.state }, effects: next.effects };
      },
    } as never;
  }

  #fresh(): number {
    this.#nextId += 1;
    return this.#nextId;
  }

  // The user.

  save(device: string, path: string, text: string): void {
    this.#content.set(H(text), text);
    this.run.apply({
      kind: "save",
      device,
      path: pathOf(path),
      content: new TextEncoder().encode(text),
      derived: "local",
    });
  }

  rename(device: string, from: string, to: string): void {
    this.run.apply({ kind: "move", device, fromPath: pathOf(from), toPath: pathOf(to) });
  }

  remove(device: string, path: string): void {
    this.run.apply({ kind: "delete", device, path: pathOf(path) });
  }

  settle(): void {
    this.run.apply({ kind: "settle" });
  }

  /** Every device checks in with the server, so all of them are caught up afterwards. */
  catchUp(): void {
    for (const device of this.run.devices) {
      this.run.apply({ kind: "app-state", device, state: "resumed" });
      this.run.apply({ kind: "settle" });
    }
    for (const device of this.run.devices) {
      this.run.apply({ kind: "app-state", device, state: "resumed" });
      this.run.apply({ kind: "settle" });
    }
  }

  /** The server's plain files follow its journal. Ends the run and returns its result. */
  finish() {
    this.catchUp();
    for (const file of this.#files.values()) {
      if (file.live) {
        this.run.serverStore.userWrite(V, file.path, new TextEncoder().encode(file.text));
      } else {
        this.run.serverStore.userRemove(V, file.path);
      }
    }
    return this.run.finish();
  }

  // The honest device.

  #deviceProgram(name: string): unknown {
    const world = this;
    const bound = new Map<VaultPath, Bound>();
    let counter = 0n;
    let cursor = 0n;
    let opCount = 0;

    const nextOp = (): ReturnType<typeof OP> => {
      opCount += 1;
      return OP(((name.charCodeAt(0) & 1) << 6) + opCount);
    };

    const pull = function* (): Generated<void> {
      counter += 1n;
      world.#mailbox.push({ device: name, counter, kind: "pull", cursor });
      yield send(pullRequest(counter, cursor));
      const reply = (yield response()) as unknown as { response: PullPage };
      for (const entry of reply.response.entries) {
        const revisions = entry.revisions.map((revision) => ({
          file: revision.file,
          rev: revision.revision.revision,
          hash: revision.hash,
          path: revision.path,
          state: revision.state,
          text: world.#content.get(revision.hash) as string,
        }));
        yield* apply(entry.seq, revisions);
        cursor = entry.seq > cursor ? entry.seq : cursor;
      }
      const bindings = [...bound.values()].map((b) =>
        bindingOf({ file: b.file, rev: b.rev, op: nextOp(), path: b.path, text: b.text }, cursor),
      );
      yield dcommit({ state: deviceState(cursor), putBindings: bindings });
    };

    const apply = function* (
      seq: bigint,
      revisions: readonly PresentedRevision[],
    ): Generated<void> {
      for (const revision of revisions) {
        const here = [...bound.values()].find((b) => b.file === revision.file);
        if (here?.rev === revision.rev) continue;
        if (revision.state === "deleted") {
          if (here !== undefined) {
            yield vremove(here.path, here.hash, world.#fresh());
            bound.delete(here.path);
            yield dcommit({ removeBindings: [revision.file] });
          }
          continue;
        }
        if (here !== undefined && here.path !== revision.path) {
          // The file moved first, so a change of content then lands at the path it moved to.
          yield vmove(here.path, revision.path, here.hash, "absent", world.#fresh());
          bound.delete(here.path);
        }
        if (here?.hash !== revision.hash) {
          yield stage(revision.text);
          yield vwrite(revision.path, revision.text, here?.hash ?? "absent", world.#fresh());
          if (here !== undefined) bound.delete(here.path);
        }
        bound.set(revision.path, {
          file: revision.file,
          rev: revision.rev,
          hash: revision.hash,
          path: revision.path,
          text: revision.text,
        });
      }
      cursor = seq > cursor ? seq : cursor;
    };

    const pushContent = function* (path: VaultPath): Generated<void> {
      const read = (yield vread(path)) as unknown as EffectResult<Uint8Array | null>;
      const bytes = read.result.value;
      if (bytes === null) return;
      const text = textOf(bytes);
      const hash = sha256ContentHash(bytes);
      world.#content.set(hash, text);
      const here = bound.get(path);
      if (here?.hash === hash) return;
      yield stage(text);
      let result = yield* submit(
        here === undefined
          ? { kind: "create", operationId: nextOp(), path, hash }
          : { kind: "edit", operationId: nextOp(), file: here.file, base: here.rev, hash },
        here === undefined ? { kind: "path", path } : { kind: "file", file: here.file },
      );
      if (result.outcome === "stale" && here !== undefined) {
        result = yield* submit(
          {
            kind: "conflict-copy",
            operationId: nextOp(),
            file: here.file,
            base: here.rev,
            hash,
          },
          { kind: "file", file: here.file },
        );
      }
      if (result.outcome === "conflict-copy" && result.copy !== undefined) {
        const copy = result.copy;
        yield vwrite(copy.path, text, "absent", world.#fresh());
        bound.set(copy.path, {
          file: copy.file,
          rev: copy.revision.revision,
          hash,
          path: copy.path,
          text,
        });
        // The original path holds the device's bytes until the next pull replaces them.
        bound.set(path, {
          file: result.file as FileId,
          rev: here?.rev ?? (`unknown-${world.#fresh()}` as RevisionId),
          hash,
          path,
          text,
        });
      } else if (result.revision !== undefined && result.file !== undefined) {
        bound.set(path, {
          file: result.file,
          rev: result.revision.revision,
          hash,
          path,
          text,
        });
      }
      yield dcommit({ dropStaged: [hash] });
    };

    const submit = function* (
      operation: PushOperation,
      target: { kind: string; file?: FileId; path?: VaultPath },
    ): Generated<WireResult> {
      const hash = "hash" in operation ? operation.hash : null;
      const item = {
        operationId: operation.operationId,
        position: 1,
        kind: operation.kind,
        status: "pending",
        target,
        base: "base" in operation ? { revision: operation.base, epoch: EPOCH } : null,
        contentHash: hash,
        deviceVersionHash: null,
        derivedFromHash: null,
        derivedFromPath: null,
        staleRounds: 0,
      };
      if (hash !== null) yield dcommit({ putQueue: [item] });
      counter += 1n;
      world.#mailbox.push({ device: name, counter, kind: "push", operation });
      yield send(pushRequest(operation, counter));
      const reply = (yield response()) as unknown as { response: { results: WireResult[] } };
      const result = reply.response.results[0] as WireResult;
      if (hash !== null) yield dcommit({ removeQueue: [operation.operationId] });
      return result;
    };

    return program(function* (incarnation): Generated<void> {
      if (incarnation > 1) {
        // Nothing in memory survived, so the device looks again at every file it holds.
        const scan = (yield { kind: "vault-list" }) as unknown as EffectResult<
          readonly { path: VaultPath }[]
        >;
        for (const { path } of scan.result.value) yield* pushContent(path);
        yield* pull();
      }
      for (;;) {
        const input = (yield on(
          (i) => i.kind === "vault-event" || i.kind === "app-state",
        )) as unknown as MachineInput & {
          event?: { kind: string; path: VaultPath; toPath?: VaultPath };
        };
        if (input.kind === "app-state") {
          yield* pull();
          continue;
        }
        const event = input.event as { kind: string; path: VaultPath; toPath?: VaultPath };
        if (event.kind === "delete") {
          const here = bound.get(event.path);
          if (here !== undefined) {
            yield* submit(
              { kind: "delete", operationId: nextOp(), file: here.file, base: here.rev },
              { kind: "file", file: here.file },
            );
            bound.delete(event.path);
            yield dcommit({ removeBindings: [here.file] });
          }
        } else if (event.kind === "rename" && event.toPath !== undefined) {
          const here = bound.get(event.path);
          if (here !== undefined) {
            const result = yield* submit(
              {
                kind: "move",
                operationId: nextOp(),
                file: here.file,
                base: here.rev,
                toPath: event.toPath,
              },
              { kind: "file", file: here.file },
            );
            bound.delete(event.path);
            bound.set(event.toPath, {
              ...here,
              path: event.toPath,
              rev: result.revision?.revision ?? here.rev,
            });
          }
        } else {
          yield* pushContent(event.path);
        }
        yield* pull();
      }
    });
  }

  // The honest server.

  #serverProgram(): never {
    const world = this;
    return program(function* (): Generated<void> {
      for (;;) {
        const incoming = (yield request()) as unknown as { connection: unknown };
        // Requests from two devices can overtake each other on the way to the server.
        const sender = world.run.driver.network.deviceOf(incoming.connection as never);
        const index = world.#mailbox.findIndex((candidate) => candidate.device === sender);
        const [message] = world.#mailbox.splice(index, 1) as [Message];
        if (message.kind === "pull") {
          yield answer(incoming.connection, world.#pullPage(message));
          continue;
        }
        const result = yield* world.#decide(message.operation as PushOperation);
        yield answer(incoming.connection, {
          kind: "push-result",
          version: 1,
          epoch: EPOCH,
          signedEpoch: null,
          requestCounter: toCounter(message.counter),
          seen: positionAt(world.#head),
          results: [result],
        });
      }
    });
  }

  /** The record of one decision, with the outcome and result the server answers with. */
  #record(operation: PushOperation, outcome: string, file: ServerFile | null) {
    const target =
      operation.kind === "create"
        ? { kind: "path", path: operation.path }
        : { kind: "file", file: operation.file };
    return {
      vaultId: V,
      operationId: operation.operationId,
      kind: operation.kind,
      target,
      base: "base" in operation ? operation.base : null,
      contentHash: "hash" in operation ? operation.hash : null,
      outcome,
      result: {
        ...(file === null ? {} : { revision: file.rev, file: file.file, currentPath: file.path }),
      },
      decidedAtHead: toSeq(this.#head),
    };
  }

  /** A decision that adds no journal entry still has its operation record (FR-022). */
  *#recordOnly(operation: PushOperation, outcome: string, file: ServerFile): Generated<void> {
    yield scommit({
      vault: V,
      expect: { head: toSeq(this.#head), files: [] },
      operation: this.#record(operation, outcome, file),
    });
  }

  *#commit(
    kind: string,
    file: ServerFile,
    operation: PushOperation,
    outcome: string,
    state: "live" | "deleted" = "live",
  ): Generated<void> {
    const { operationId } = operation;
    this.#head += 1n;
    const seq = this.#head;
    const expectLatest =
      file.ordinal > 1 ? (file as ServerFile & { prior?: RevisionId }).prior : undefined;
    const tx = commitOf({
      seq,
      head: seq - 1n,
      kind: kind as never,
      file: file.file,
      rev: file.rev,
      op: operationId,
      path: file.path,
      text: file.text,
      ordinal: file.ordinal,
      ...(expectLatest === undefined ? {} : { expectLatest, parents: [expectLatest] }),
      operation: this.#record(operation, outcome, file),
    }) as unknown as { revisions: Record<string, unknown>[]; files: unknown[] };
    const revisions = tx.revisions.map((revision) => ({ ...revision, state }));
    const files = [{ ...fileRow(file.file, file.rev, file.path), state }];
    yield scommit({ ...tx, revisions, files });
    this.#journal.push({
      seq,
      kind,
      revision: {
        file: file.file,
        rev: file.rev,
        hash: file.hash,
        path: file.path,
        state,
        text: file.text,
      },
    });
  }

  *#decide(operation: PushOperation): Generated<WireResult> {
    const { operationId } = operation;
    if (operation.kind === "create") {
      const text = this.#content.get(operation.hash) as string;
      const live = [...this.#files.values()].find((f) => f.live && f.path === operation.path);
      if (live?.hash === operation.hash) {
        yield* this.#recordOnly(operation, "already-present", live);
        return {
          operationId,
          outcome: "already-present",
          revision: { revision: live.rev, epoch: EPOCH },
          contentHash: operation.hash,
          file: live.file,
          currentPath: live.path,
        };
      }
      yield sstore(text);
      if (live !== undefined) return yield* this.#copy(live, operation, text);
      const file: ServerFile = {
        file: FILE(this.#fresh() % 240),
        rev: REV(this.#fresh() % 240),
        hash: operation.hash,
        text,
        path: operation.path,
        ordinal: 1,
        live: true,
      };
      this.#files.set(file.file, file);
      yield* this.#commit("create", file, operation, "committed");
      return this.#ok(operationId, file);
    }
    const file = this.#files.get(operation.file) as ServerFile;
    const prior = file.rev;
    if (operation.kind === "conflict-copy") {
      const text = this.#content.get(operation.hash) as string;
      yield sstore(text);
      return yield* this.#copy(file, operation, text);
    }
    if (operation.kind === "edit") {
      if (operation.base !== file.rev) {
        yield* this.#recordOnly(operation, "stale", file);
        return {
          operationId,
          outcome: "stale",
          revision: { revision: file.rev, epoch: EPOCH },
          file: file.file,
        };
      }
      const text = this.#content.get(operation.hash) as string;
      yield sstore(text);
      file.rev = REV(this.#fresh() % 240);
      file.hash = operation.hash;
      file.text = text;
      file.ordinal += 1;
      (file as ServerFile & { prior?: RevisionId }).prior = prior;
      yield* this.#commit("edit", file, operation, "committed");
      return this.#ok(operationId, file);
    }
    file.rev = REV(this.#fresh() % 240);
    file.ordinal += 1;
    (file as ServerFile & { prior?: RevisionId }).prior = prior;
    if (operation.kind === "delete") {
      file.live = false;
      yield* this.#commit("delete", file, operation, "committed", "deleted");
      return {
        operationId,
        outcome: "committed",
        revision: { revision: file.rev, epoch: EPOCH },
        position: positionAt(this.#head),
        file: file.file,
        currentPath: file.path,
      };
    }
    file.path = (operation as Extract<PushOperation, { kind: "move" }>).toPath;
    yield* this.#commit("move", file, operation, "committed");
    return {
      operationId,
      outcome: "committed",
      revision: { revision: file.rev, epoch: EPOCH },
      position: positionAt(this.#head),
      file: file.file,
      currentPath: file.path,
    };
  }

  /** A brand-new file for the pushed content, at a path of its own, next to the original. */
  *#copy(
    original: ServerFile,
    operation: Extract<PushOperation, { readonly hash: ContentHash }>,
    text: string,
  ): Generated<WireResult> {
    const { operationId, hash } = operation;
    const copy: ServerFile = {
      file: FILE(this.#fresh() % 240),
      rev: REV(this.#fresh() % 240),
      hash,
      text,
      path: pathOf(`${original.path}.conflict-${this.#fresh()}.md`),
      ordinal: 1,
      live: true,
    };
    this.#files.set(copy.file, copy);
    yield* this.#commit("conflict-copy", copy, operation, "conflict-copy");
    return {
      operationId,
      outcome: "conflict-copy",
      contentHash: hash,
      position: positionAt(this.#head),
      file: original.file,
      copy: {
        file: copy.file,
        path: copy.path,
        revision: { revision: copy.rev, epoch: EPOCH },
      },
    };
  }

  #ok(operationId: ReturnType<typeof OP>, file: ServerFile): WireResult {
    return {
      operationId,
      outcome: "committed",
      revision: { revision: file.rev, epoch: EPOCH },
      contentHash: file.hash,
      position: positionAt(this.#head),
      file: file.file,
      currentPath: file.path,
    };
  }

  #pullPage(message: Message): unknown {
    const cursor = message.cursor ?? 0n;
    const entries = this.#journal.filter((line) => line.seq > cursor);
    const end = entries.length === 0 ? cursor : (entries.at(-1) as JournalLine).seq;
    return {
      kind: "pull-page",
      version: 1,
      epoch: EPOCH,
      signedEpoch: null,
      requestCounter: toCounter(message.counter),
      seen: positionAt(this.#head),
      start: positionAt(cursor),
      end: positionAt(end),
      entries: entries.map((line) => ({
        kind: line.kind,
        seq: toSeq(line.seq),
        file: null,
        revisions: [
          {
            file: line.revision.file,
            revision: { revision: line.revision.rev, epoch: EPOCH },
            hash: line.revision.hash,
            size: line.revision.text.length,
            path: line.revision.path,
            state: line.revision.state,
            changes: ["content"],
            role: "current",
          },
        ],
        members: [],
        holdId: null,
        autoMerged: false,
        envelope: null,
      })),
      more: false,
      remainingBeforePage: 0,
      head: positionAt(this.#head),
      floor: toSeq(0n),
      continuation: null,
    };
  }
}

interface WireResult {
  readonly operationId: ReturnType<typeof OP>;
  readonly outcome: string;
  readonly revision?: { readonly revision: RevisionId; readonly epoch?: unknown };
  readonly contentHash?: ContentHash;
  readonly position?: unknown;
  readonly file?: FileId;
  readonly currentPath?: VaultPath;
  readonly copy?: {
    readonly file: FileId;
    readonly path: VaultPath;
    readonly revision: { readonly revision: RevisionId; readonly epoch?: unknown };
  };
}

interface PullPage {
  readonly entries: readonly {
    readonly seq: bigint;
    readonly revisions: readonly {
      readonly file: FileId;
      readonly revision: { readonly revision: RevisionId };
      readonly hash: ContentHash;
      readonly path: VaultPath;
      readonly state: "live" | "deleted";
      readonly size: number;
    }[];
  }[];
}

interface EffectResult<T> {
  readonly result: { readonly value: T };
}

const report = {
  queueLength: 0,
  blockedCount: 0,
  heldCount: 0,
  missingCount: 0,
  lastErrorCode: null,
  protocolVersion: 1,
  softwareVersion: "honest",
};

function pullRequest(counter: bigint, _cursor: bigint) {
  return {
    version: 1,
    kind: "pull",
    vault: V,
    epoch: null,
    nonce: { lineage: null, counter: toCounter(counter) },
    cursor: null,
    seen: null,
    report,
    memberOffset: null,
    pageSize: null,
  };
}

function pushRequest(operation: PushOperation, counter: bigint) {
  return {
    version: 1,
    kind: "push",
    vault: V,
    epoch: null,
    nonce: { lineage: null, counter: toCounter(counter) },
    cursor: null,
    seen: null,
    report,
    operations: [wireOperation(operation)],
  };
}

function wireOperation(operation: PushOperation): EffectBody {
  const base = { operationId: operation.operationId, envelope: null };
  switch (operation.kind) {
    case "create":
      return {
        ...base,
        kind: "create",
        path: operation.path,
        content: { hash: operation.hash, size: 1 },
      };
    case "edit":
    case "conflict-copy":
      return {
        ...base,
        kind: operation.kind,
        file: operation.file,
        base: { revision: operation.base, epoch: EPOCH },
        content: { hash: operation.hash, size: 1 },
      };
    case "delete":
      return {
        ...base,
        kind: "delete",
        file: operation.file,
        base: { revision: operation.base, epoch: EPOCH },
        movedOutOfSyncedSet: false,
      };
    case "move":
      return {
        ...base,
        kind: "move",
        file: operation.file,
        base: { revision: operation.base, epoch: EPOCH },
        toPath: operation.toPath,
      };
  }
}
