/**
 * Planted faults on decisions and bases (T252): `discard-device-version` breaks INV-10,
 * `base-from-move-result` and `stale-base-revive` INV-11, and `unserialised-owner-action` INV-12
 * and INV-3 (simulation-kernel section 6, SP-269, SP-270, SP-289, SP-303).
 */

import type {
  ContentHash,
  FileId,
  HoldId,
  Operation,
  PushRequest,
  RevisionId,
  RevisionRef,
  VaultId,
  VaultPath,
} from "@obsidockd/protocol";
import type { File } from "@obsidockd/server-core";
import { ScriptedRun, type ScriptedSchedule, type ScriptedStep } from "../run.js";
import type { PlantedFault } from "./registry.js";
import { plantedDevice, plantedServer } from "./registry.js";
import { SETTLE, save, serverResult, withServerResult } from "./shared.js";

const F = "notes/f.md";
const G = "notes/g.md";
const VAULT = "vault-1" as VaultId;

// discard-device-version (SP-269, INV-10).

interface ContentOf {
  readonly file: FileId;
  readonly hash: ContentHash;
  readonly size: number;
}

/**
 * A conflict copy the server commits holds the content of the file it copies, which the server
 * last committed, instead of the device's version. The wrapper learns each file's content from
 * the commits it sees.
 */
export const DISCARD_DEVICE_VERSION: PlantedFault = {
  id: "discard-device-version",
  invariants: ["INV-10", "INV-1", "INV-2", "INV-7"],
  alsoBreaks: {
    "INV-1":
      "the device keeps its own version at the copy's path, so its file differs from the server's copy",
    "INV-2":
      "the discarded version was acknowledged by the conflict-copy outcome, and the copy's bytes are not the operation's (G5)",
    "INV-7": "the discarded version is the device's latest version of the file",
  },
  test: "SP-269",
  mechanism: "Commits a conflict copy holding the server's content instead of the device's",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      save("A", F, "content one"),
      SETTLE,
      // A's edit waits, so B's commits first and A's comes back as a conflict copy.
      {
        kind: "network-fault",
        selector: { channel: "request", from: "A", to: "server", kind: "push" },
        fault: { kind: "delay", byMs: 3_000 },
      },
      save("A", F, "content two"),
      save("B", F, "content three"),
      SETTLE,
    ],
  },
  server: () =>
    plantedServer<readonly ContentOf[]>({
      initial: [],
      effects: (known, effects) => {
        let content = known;
        const out = effects.map((effect) => {
          if (effect.kind !== "commit") return effect;
          let transaction = effect.transaction;
          if (transaction.entry?.kind === "conflict-copy") {
            const copies = (transaction.files ?? []).filter((file) => file.conflictCopyOf !== null);
            const original = copies[0]?.conflictCopyOf?.fileId;
            const server = content.find((entry) => entry.file === original);
            if (server !== undefined) {
              const ids = new Set(copies.map((file) => file.fileId));
              transaction = {
                ...transaction,
                revisions: (transaction.revisions ?? []).map((revision) =>
                  ids.has(revision.fileId)
                    ? { ...revision, contentHash: server.hash, size: server.size as never }
                    : revision,
                ),
                pendingPlain: (transaction.pendingPlain ?? []).map((change) =>
                  ids.has(change.fileId) ? { ...change, contentHash: server.hash } : change,
                ),
              };
            }
          }
          for (const revision of transaction.revisions ?? []) {
            if (revision.state !== "live") continue;
            content = [
              ...content.filter((entry) => entry.file !== revision.fileId),
              { file: revision.fileId, hash: revision.contentHash, size: Number(revision.size) },
            ];
          }
          return transaction === effect.transaction ? effect : { ...effect, transaction };
        });
        return { planted: content, effects: out };
      },
    }),
};

// base-from-move-result (SP-270, INV-11).

interface MoveState {
  /** The revision each of this device's acknowledged moves committed, by file. */
  readonly moved: readonly { readonly file: FileId; readonly revision: RevisionRef }[];
  /** The operations this device sent, to read their results. */
  readonly sent: readonly Operation[];
}

/**
 * A later edit of a file this device moved names the move's result as its base, though the edit
 * was derived from the content before the move. The schedule has B edit the file first, so the
 * move's result holds B's content.
 */
export const BASE_FROM_MOVE_RESULT: PlantedFault = {
  id: "base-from-move-result",
  invariants: ["INV-11"],
  test: "SP-270",
  mechanism:
    "Sets a later edit's base to a move's result though its content came from older content",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      save("A", F, "content one"),
      SETTLE,
      {
        kind: "network-fault",
        selector: { channel: "request", from: "A", to: "server", kind: "push" },
        fault: { kind: "delay", byMs: 3_000 },
      },
      { kind: "move", device: "A", fromPath: F as VaultPath, toPath: G as VaultPath },
      save("B", F, "content three"),
      {
        kind: "settle-until",
        condition: { kind: "wire", event: "response-arrived", device: "A", message: "push-result" },
      },
      // A edits before it pulls B's edit, so its edit continues the content before the move.
      {
        kind: "network-fault",
        selector: { channel: "request", from: "A", to: "server", kind: "pull" },
        fault: { kind: "drop" },
      },
      save("A", G, "content two"),
      SETTLE,
    ],
  },
  device: () =>
    plantedDevice<MoveState>({
      initial: { moved: [], sent: [] },
      input: (state, input) => {
        if (input.kind !== "response" || input.response.kind !== "push-result") {
          return { planted: state, input };
        }
        const moved = [...state.moved];
        for (const result of input.response.results) {
          const operation = state.sent.find((o) => o.operationId === result.operationId);
          if (operation?.kind === "move" && result.revision !== undefined) {
            moved.push({ file: operation.file, revision: result.revision });
          }
        }
        return { planted: { ...state, moved }, input };
      },
      effects: (state, effects) => {
        let sent = state.sent;
        const out = effects.map((effect) => {
          if (effect.kind !== "send" || effect.request.kind !== "push") return effect;
          const operations = effect.request.operations.map((operation): Operation => {
            if (operation.kind !== "edit") return operation;
            const move = state.moved.filter((m) => m.file === operation.file).at(-1);
            if (move === undefined || move.revision.revision === operation.base.revision) {
              return operation;
            }
            return { ...operation, base: move.revision };
          });
          sent = [...sent, ...operations];
          return { ...effect, request: { ...effect.request, operations } as PushRequest };
        });
        return { planted: { ...state, sent }, effects: out };
      },
    }),
};

// stale-base-revive (SP-289, INV-11).

interface PulledRevision {
  readonly file: FileId;
  readonly revision: RevisionRef;
  readonly state: "live" | "deleted";
}

/**
 * An edit of a file whose latest pulled revision is a delete names, as its base, the last live
 * revision the device pulled before the delete, though the edit was derived from older content.
 * The schedule has B edit F to C3 and delete it while A is down; A's user edits C1 meanwhile, so
 * A's edit, sent after it pulls both, is revived on a base holding C3.
 */
export const STALE_BASE_REVIVE: PlantedFault = {
  id: "stale-base-revive",
  invariants: ["INV-11"],
  test: "SP-289",
  mechanism: "Sends an edit derived from C1 with a base holding C3 on a deleted file",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      save("A", F, "content one"),
      SETTLE,
      { kind: "crash", node: "A" },
      save("B", F, "content three"),
      SETTLE,
      { kind: "delete", device: "B", path: F as VaultPath },
      SETTLE,
      save("A", F, "content two"),
      { kind: "restart", node: "A" },
      SETTLE,
    ],
  },
  device: () =>
    plantedDevice<readonly PulledRevision[]>({
      initial: [],
      input: (pulled, input) => {
        if (input.kind !== "response" || input.response.kind !== "pull-page") {
          return { planted: pulled, input };
        }
        const more = input.response.entries.flatMap((entry) =>
          entry.revisions.map((revision) => ({
            file: revision.file,
            revision: revision.revision,
            state: revision.state,
          })),
        );
        return { planted: [...pulled, ...more], input };
      },
      effects: (pulled, effects) => ({
        planted: pulled,
        effects: effects.map((effect) => {
          if (effect.kind !== "send" || effect.request.kind !== "push") return effect;
          const operations = effect.request.operations.map((operation): Operation => {
            if (operation.kind !== "edit") return operation;
            const ofFile = pulled.filter((revision) => revision.file === operation.file);
            const live = ofFile.filter((revision) => revision.state === "live").at(-1);
            if (
              ofFile.at(-1)?.state !== "deleted" ||
              live === undefined ||
              live.revision.revision === operation.base.revision
            ) {
              return operation;
            }
            return { ...operation, base: live.revision };
          });
          return { ...effect, request: { ...effect.request, operations } as PushRequest };
        }),
      }),
    }),
};

// unserialised-owner-action (SP-303, INV-12 and INV-3).

const HOLD = "TU1NTU1NTU1NTU1NTU1NTQ" as HoldId;

const OWNER_PREFIX: readonly ScriptedStep[] = [SETTLE, save("A", F, "content one"), SETTLE];

/**
 * The schedule holds the web delete of F, so it needs F's file and revision IDs, which the server
 * generates. A run of the opening steps with the real machines finds them; every run of the
 * schedule makes the same choices up to that point, so they are the IDs it will generate.
 */
function ownerSchedule(): ScriptedSchedule {
  const probe = new ScriptedRun({ devices: ["A", "B"], twin: false });
  for (const step of OWNER_PREFIX) probe.apply(step);
  const file = [...probe.serverTables().files.values()].find((f: File) => f.path === F);
  if (file === undefined) throw new Error("the opening steps of the schedule created no file F");
  return {
    devices: ["A", "B"],
    steps: [
      ...OWNER_PREFIX,
      {
        kind: "seed",
        target: { double: "guard" },
        method: "holdDeletesOf",
        args: [file.fileId, HOLD],
      },
      {
        kind: "server-origin-change",
        change: {
          origin: "web",
          action: "delete",
          vault: VAULT,
          path: F as VaultPath,
          base: file.latestRevision as RevisionId,
        },
      },
      SETTLE,
      // A's edit of F is acknowledged while the delete waits for the owner.
      save("A", F, "content two"),
      SETTLE,
      { kind: "owner-action", action: "accept-hold", target: HOLD },
      SETTLE,
    ],
  };
}

interface OwnerState {
  /** The file record the last operation read, kept when its delete is held. */
  readonly lastFile: File | null;
  readonly held: readonly { readonly holdId: HoldId; readonly file: File }[];
  /** The held delete an Accept is deciding now, read on facts from when it was held. */
  readonly accepting: { readonly holdId: HoldId; readonly file: File } | null;
  /** The file's real latest revision, which the store's `expect` is made to name. */
  readonly actual: readonly { readonly file: FileId; readonly latest: RevisionId | "absent" }[];
}

let ownerScheduleCache: ScriptedSchedule | null = null;

/**
 * The owner's Accept runs outside the lane: it decides on the file's facts as they were when the
 * delete was held, before the acknowledged edit, and the store double ignores its `expect`, which
 * the wrapper makes name the file's real latest revision. So the delete commits over the edit.
 */
export const UNSERIALISED_OWNER_ACTION: PlantedFault = {
  id: "unserialised-owner-action",
  invariants: ["INV-12", "INV-3"],
  alsoBreaks: {
    "INV-3": "the delete committed over the acknowledged edit removes a file no user deleted",
  },
  test: "SP-303",
  mechanism:
    "Runs an owner Accept outside the lane, and the store double ignores its `expect`, so a delete commits over an acknowledged edit",
  get schedule(): ScriptedSchedule {
    ownerScheduleCache ??= ownerSchedule();
    return ownerScheduleCache;
  },
  server: () =>
    plantedServer<OwnerState>({
      initial: { lastFile: null, held: [], accepting: null, actual: [] },
      input: (state, input) => {
        if (input.kind === "owner-action" && input.action.action === "accept-hold") {
          const held = state.held.find((h) => h.holdId === input.action.target) ?? null;
          return { planted: { ...state, accepting: held, actual: [] }, input };
        }
        const read = serverResult(input, "read-op-facts");
        if (read !== null) {
          const file = read.facts.file;
          const stale = state.accepting?.file;
          if (
            stale !== undefined &&
            file !== null &&
            file.fileId === stale.fileId &&
            file.latestRevision !== stale.latestRevision
          ) {
            return {
              planted: {
                ...state,
                actual: [...state.actual, { file: file.fileId, latest: file.latestRevision }],
              },
              input: withServerResult(input, "read-op-facts", {
                ...read,
                facts: { ...read.facts, file: stale },
              }),
            };
          }
          return { planted: file === null ? state : { ...state, lastFile: file }, input };
        }
        const answer = serverResult(input, "consult-guard");
        if (answer?.kind === "hold" && state.lastFile !== null) {
          return {
            planted: {
              ...state,
              held: [...state.held, { holdId: answer.holdId, file: state.lastFile }],
            },
            input,
          };
        }
        return { planted: state, input };
      },
      effects: (state, effects) => {
        if (state.accepting === null) return { planted: state, effects };
        const out = effects.map((effect) => {
          if (effect.kind !== "commit" || state.actual.length === 0) return effect;
          const files = effect.transaction.expect.files.map((expected) => {
            const actual = state.actual.find((entry) => entry.file === expected.file);
            return actual === undefined ? expected : { ...expected, latestRevision: actual.latest };
          });
          const expect = { ...effect.transaction.expect, files };
          return { ...effect, transaction: { ...effect.transaction, expect } };
        });
        const answered = effects.some(
          (effect) => effect.kind === "send" && effect.message.to === "initiator",
        );
        return {
          planted: answered ? { ...state, accepting: null, actual: [] } : state,
          effects: out,
        };
      },
    }),
};

export const DECISION_FAULTS: readonly PlantedFault[] = [
  DISCARD_DEVICE_VERSION,
  BASE_FROM_MOVE_RESULT,
  STALE_BASE_REVIVE,
  UNSERIALISED_OWNER_ACTION,
];
