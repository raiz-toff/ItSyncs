/**
 * Machines that lie. The device pushes an edit, and the server answers `committed` without storing
 * anything. A world that believed the machines would call this a success.
 */
import type { DeviceInput } from "@obsidockd/device-core";
import {
  authTagFromBytes,
  type EpochId,
  fileIdFromBytes,
  historyCheckFromBytes,
  operationIdFromBytes,
  type PushRequest,
  type PushResponse,
  revisionIdFromBytes,
  sha256ContentHash,
  toCounter,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { ServerInput } from "@obsidockd/server-core";
import type { DeviceMachine, ServerMachine } from "@obsidockd/sim-kernel";

export const LIE_CONTENT = "content the server never stored";
export const LIE_PATH = "notes/a.md" as VaultPath;

const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
const OPERATION = operationIdFromBytes(new Uint8Array(16).fill(1));
const FILE = fileIdFromBytes(new Uint8Array(16).fill(2));
const BASE = revisionIdFromBytes(new Uint8Array(16).fill(3));
const CLAIMED = revisionIdFromBytes(new Uint8Array(16).fill(4));
const HASH = sha256ContentHash(utf8Encode(LIE_CONTENT));

const PUSH: PushRequest = {
  version: 1,
  kind: "push",
  vault: "vault-1",
  epoch: null,
  nonce: { lineage: null, counter: toCounter(1n) },
  cursor: null,
  seen: null,
  report: {
    queueLength: 1,
    blockedCount: 0,
    heldCount: 0,
    missingCount: 0,
    lastErrorCode: null,
    protocolVersion: 1,
    softwareVersion: "test",
  },
  operations: [
    {
      kind: "edit",
      operationId: OPERATION,
      envelope: null,
      file: FILE,
      base: { revision: BASE, epoch: EPOCH },
      content: { hash: HASH, size: LIE_CONTENT.length },
    },
  ],
};

const POSITION = {
  seq: toSeq(101n),
  check: historyCheckFromBytes(new Uint8Array(32).fill(5)),
  epoch: EPOCH,
  tag: authTagFromBytes(new Uint8Array(32).fill(6)),
};

const CLAIM: PushResponse = {
  kind: "push-result",
  version: 1,
  epoch: EPOCH,
  signedEpoch: null,
  requestCounter: toCounter(1n),
  seen: POSITION,
  results: [
    {
      operationId: OPERATION,
      outcome: "committed",
      revision: { revision: CLAIMED, epoch: EPOCH },
      contentHash: HASH,
      position: POSITION,
      file: FILE,
      currentPath: LIE_PATH,
    },
  ],
};

interface Numbered {
  readonly next: number;
}

/** Pushes one edit as soon as it starts, and does nothing else. */
export const pushingDevice = {
  start: (): Numbered => ({ next: 1 }),
  step: (state: Numbered, input: DeviceInput) =>
    input.kind === "start"
      ? {
          state: { next: state.next + 1 },
          effects: [{ id: state.next, kind: "send", request: PUSH }],
        }
      : { state, effects: [] },
} as unknown as DeviceMachine;

/** Answers every request with `committed`, and writes nothing at all. */
export const lyingServer = {
  start: (): Numbered => ({ next: 1 }),
  step: (state: Numbered, input: ServerInput) =>
    input.kind === "request"
      ? {
          state: { next: state.next + 1 },
          effects: [
            {
              id: state.next,
              kind: "send",
              lane: "write",
              message: { to: "connection", connection: input.connection, response: CLAIM },
            },
          ],
        }
      : { state, effects: [] },
} as unknown as ServerMachine;
