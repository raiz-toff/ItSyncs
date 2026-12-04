/**
 * The rig the ghost-identity attacks run on: generator-driven machines over the real run, doubles and
 * codec. A machine is written as a program that yields one effect at a time and waits for inputs.
 */
import { type EpochId, INT63_MAX, toCounter, toSafeCount, toSeq } from "@obsidockd/protocol";
import type { Violation } from "#src/run.js";
import { type EffectBody, scriptedMachine } from "./driver-kit.js";
import {
  answer,
  bindingOf,
  bytes,
  CHECK,
  commitOf,
  deviceState,
  EPOCH,
  FILE,
  fileRow,
  H,
  META,
  OP,
  positionAt,
  pushOf,
  pushResult,
  REV,
  type SyncedFile,
  seedBaseline,
  silent,
  V,
  writeIntent,
} from "./review-fixtures.js";

export {
  answer,
  bindingOf,
  bytes,
  CHECK,
  commitOf,
  deviceState,
  EPOCH,
  FILE,
  fileRow,
  H,
  INT63_MAX,
  META,
  OP,
  positionAt,
  pushOf,
  pushResult,
  REV,
  seedBaseline,
  silent,
  toCounter,
  toSafeCount,
  toSeq,
  V,
  writeIntent,
};

export type MachineInput = { readonly kind: string } & Readonly<Record<string, unknown>>;

/** A step of a program: an effect to emit, or a wait for a matching input. */
export interface Wait {
  readonly wait: (input: MachineInput) => boolean;
}
export type Step = EffectBody | Wait;

/** A machine's whole behaviour for one incarnation. */
export type Program = (incarnation: number) => Generator<Step, void, MachineInput | undefined>;

export const on = (wait: (input: MachineInput) => boolean): Wait => ({ wait });

function isWait(step: Step): step is Wait {
  return typeof (step as Wait).wait === "function";
}

/** Runs a program as a machine: yield an effect, or yield `on(...)` to wait for an input. */
export function program(body: Program): never {
  let incarnation = 0;
  let current: ReturnType<Program> | null = null;
  let inbox: MachineInput[] = [];
  let waiting: ((input: MachineInput) => boolean) | null = null;
  let last: MachineInput | undefined;

  const pump = (): readonly EffectBody[] => {
    const running = current as ReturnType<Program>;
    for (;;) {
      if (waiting !== null) {
        const index = inbox.findIndex(waiting);
        if (index < 0) return [];
        last = inbox.splice(index, 1)[0];
        waiting = null;
      }
      const next = running.next(last);
      last = undefined;
      if (next.done === true) return [];
      if (isWait(next.value)) {
        waiting = next.value.wait;
        continue;
      }
      waiting = (input) => input.kind === "effect-result";
      return [next.value];
    }
  };

  return scriptedMachine<MachineInput>((input) => {
    if (input.kind === "start") {
      incarnation += 1;
      inbox = [];
      waiting = null;
      last = undefined;
      current = body(incarnation);
      return pump();
    }
    inbox.push(input);
    return pump();
  }).machine;
}

type VaultEventInput = MachineInput & {
  readonly kind: "vault-event";
  readonly event: { readonly kind: string; readonly path: string; readonly toPath?: string };
};

const asEvent = (input: MachineInput): VaultEventInput | null =>
  input.kind === "vault-event" ? (input as VaultEventInput) : null;

export const vaultEvent = (path?: string): Wait =>
  on((input) => {
    const event = asEvent(input)?.event;
    return (
      event !== undefined && (path === undefined || event.path === path || event.toPath === path)
    );
  });

export const vaultEventOfKind = (kind: string, path?: string): Wait =>
  on((input) => {
    const event = asEvent(input)?.event;
    return event?.kind === kind && (path === undefined || event.path === path);
  });

export const response = (): Wait => on((input) => input.kind === "response");
export const request = (): Wait => on((input) => input.kind === "request");
export const never = (): Wait => on(() => false);

// Device effects.

export const vread = (path: string): EffectBody => ({ kind: "vault-read", path });
export const stage = (text: string): EffectBody => ({
  kind: "stage-content",
  hash: H(text),
  bytes: bytes(text),
});
export const dcommit = (transaction: unknown): EffectBody => ({
  kind: "device-commit",
  transaction,
});
export const send = (body: unknown): EffectBody => ({ kind: "send", request: body });

export const vwrite = (path: string, text: string, expected: string, id = 1): EffectBody => ({
  kind: "vault-apply",
  intent: {
    ...writeIntent(path as never, H(text), expected as never),
    intentId: toSafeCount(id),
  },
});

const intentBase = (id: number) => ({
  intentId: toSafeCount(id),
  started: true,
  nextStep: toSafeCount(0),
  awaitingCopy: false,
  waiting: false,
  steps: null,
});

export const vmove = (
  path: string,
  toPath: string,
  expectedSource: string,
  expectedTarget: string,
  id = 2,
): EffectBody => ({
  kind: "vault-apply",
  intent: {
    ...intentBase(id),
    action: "move",
    path,
    toPath,
    contentHash: null,
    expectedSource,
    expectedTarget,
  },
});

export const vremove = (path: string, expectedSource: string, id = 3): EffectBody => ({
  kind: "vault-apply",
  intent: {
    ...intentBase(id),
    action: "remove",
    path,
    toPath: null,
    contentHash: null,
    expectedSource,
    expectedTarget: "absent",
  },
});

// Server effects.

export const sstore = (text: string): EffectBody => ({
  kind: "store-content",
  lane: "write",
  command: {
    vault: V,
    hash: H(text),
    size: bytes(text).length,
    source: { kind: "bytes", bytes: bytes(text) },
  },
});

export const scommit = (transaction: unknown): EffectBody => ({
  kind: "commit",
  lane: "write",
  transaction,
});

// Operations and results.

export const editOp = (op: unknown, file: unknown, baseRev: unknown, text: string) => ({
  kind: "edit",
  operationId: op,
  envelope: null,
  file,
  base: { revision: baseRev, epoch: EPOCH as EpochId },
  content: { hash: H(text), size: bytes(text).length },
});

export const createOp = (op: unknown, path: string, text: string) => ({
  kind: "create",
  operationId: op,
  envelope: null,
  path,
  content: { hash: H(text), size: bytes(text).length },
});

export const deleteOp = (op: unknown, file: unknown, baseRev: unknown) => ({
  kind: "delete",
  operationId: op,
  envelope: null,
  file,
  base: { revision: baseRev, epoch: EPOCH as EpochId },
  movedOutOfSyncedSet: false,
});

export const okResult = (
  op: unknown,
  rev: unknown,
  text: string,
  file: unknown,
  path: string,
  seq: bigint,
  outcome = "committed",
) => ({
  operationId: op,
  outcome,
  revision: { revision: rev, epoch: EPOCH },
  contentHash: H(text),
  position: positionAt(seq),
  file,
  currentPath: path,
});

export const opRecord = (
  op: unknown,
  kind: string,
  target: unknown,
  base: unknown,
  text: string,
  rev: unknown,
  file: unknown,
  path: string,
  seq: bigint,
  outcome = "committed",
) => ({
  vaultId: V,
  operationId: op,
  kind,
  target,
  base,
  contentHash: H(text),
  outcome,
  result: { revision: rev, file, currentPath: path },
  decidedAtHead: toSeq(seq),
});

export const entry = (
  file: SyncedFile["file"],
  rev: SyncedFile["rev"],
  op: SyncedFile["op"],
  path: string,
  text: string,
): SyncedFile => ({ file, rev, op, path: path as SyncedFile["path"], text });

export const invariantsOf = (violations: readonly Violation[]): string[] =>
  violations.map((violation) => violation.invariant);

export const clausesOf = (violations: readonly Violation[]): string[] =>
  violations.map((violation) => `${violation.invariant} ${violation.message}`);
