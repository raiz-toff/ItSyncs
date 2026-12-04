/**
 * Planted faults for convergence and durability (T249): `skip-journal-entry` and
 * `ignore-history-check` break INV-1, `ack-before-flush` and `seen-not-durable` break INV-2
 * (simulation-kernel section 6, SP-215, SP-216 and the two kernel tests).
 */

import {
  type Binding,
  type PullPage,
  toSeq,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import type {
  CommitReceipt,
  PageFacts,
  PositionRecord,
  ServerEffect,
  ServerInput,
} from "@obsidockd/server-core";
import type { DeviceInner, PlantedFault } from "./registry.js";
import { plantedDevice, plantedServer } from "./registry.js";
import {
  type NamedPosition,
  positionsOf,
  SETTLE,
  type ServerCommit,
  save,
  serverAnswer,
  serverResult,
  withServerResult,
} from "./shared.js";

const F = "notes/f.md";
const G = "notes/g.md";
const VAULT = "vault-1" as VaultId;

// skip-journal-entry (SP-215, INV-1).

/** Whether the device already holds this entry as its own acknowledged change. */
function ownEntry(inner: DeviceInner, entry: PullPage["entries"][number]): boolean {
  const bindings: readonly Binding[] = inner.store?.bindings ?? [];
  return entry.revisions.some((revision) =>
    bindings.some((binding) => binding.lastAck?.revisionId === revision.revision.revision),
  );
}

/**
 * The first page that brings a device another device's change loses that entry, once per run of
 * the device's machine. The device applies the rest and saves its cursor past it.
 */
export const SKIP_JOURNAL_ENTRY: PlantedFault = {
  id: "skip-journal-entry",
  invariants: ["INV-1"],
  test: "SP-215",
  mechanism: "Removes one entry from a page delivered to one device",
  schedule: {
    devices: ["A", "B"],
    steps: [SETTLE, save("A", F, "content one"), SETTLE],
  },
  device: () =>
    plantedDevice<boolean>({
      initial: false,
      input: (skipped, input, inner) => {
        if (skipped || input.kind !== "response" || input.response.kind !== "pull-page") {
          return { planted: skipped, input };
        }
        const page = input.response;
        const lost = page.entries.findIndex((entry) => !ownEntry(inner, entry));
        if (lost < 0) return { planted: skipped, input };
        const entries = page.entries.filter((_, index) => index !== lost);
        return { planted: true, input: { ...input, response: { ...page, entries } } };
      },
    }),
};

// ignore-history-check (kernel test, INV-1).

interface HistoryState {
  /** The positions the request being checked names. */
  readonly named: readonly NamedPosition[];
}

/** A position record whose sequence the request names, given the request's own history check. */
function trusting(record: PositionRecord, named: readonly NamedPosition[]): PositionRecord {
  const match = named.find((position) => position.seq === record.seq);
  return match === undefined || match.check === record.check
    ? record
    : { ...record, check: match.check };
}

/**
 * The server treats a position as current when any record exists at its sequence: the records it
 * reads for a request, and for the page it serves, carry the request's own history check instead
 * of the one the history holds.
 */
export const IGNORE_HISTORY_CHECK: PlantedFault = {
  id: "ignore-history-check",
  invariants: ["INV-1"],
  test: "kernel test",
  mechanism:
    "Treats a position as current when any record exists at its sequence, without comparing history checks",
  schedule: {
    devices: ["A", "B"],
    // A restored server issues sequence 2 again, so the devices' cursor at 2 names a lost history.
    faults: { types: [{ id: "restart-gap-collide" }], enabled: ["restart-gap-collide"] },
    steps: [
      SETTLE,
      save("A", F, "content one"),
      SETTLE,
      { kind: "delete", device: "B", path: F as VaultPath },
      SETTLE,
      { kind: "crash", node: "A" },
      { kind: "crash", node: "B" },
      { kind: "restore-server", toSeq: toSeq(1n), evidence: false },
      { kind: "restart", node: "server" },
      SETTLE,
      {
        kind: "server-origin-change",
        change: {
          origin: "web",
          action: "create",
          vault: VAULT,
          path: G as VaultPath,
          base: null,
          content: new TextEncoder().encode("content gee"),
        },
        content: new TextEncoder().encode("content gee"),
      },
      SETTLE,
      { kind: "restart", node: "A" },
      { kind: "restart", node: "B" },
    ],
  },
  server: () =>
    plantedServer<HistoryState>({
      initial: { named: [] },
      input: (state, input) => {
        if (input.kind === "request") return { planted: { named: positionsOf(input.body) }, input };
        const facts = serverResult(input, "read-request-facts");
        if (facts !== null) {
          const positionRecords = facts.facts.positionRecords.map((record) =>
            trusting(record, state.named),
          );
          return {
            planted: state,
            input: withServerResult(input, "read-request-facts", {
              ...facts,
              facts: { ...facts.facts, positionRecords },
            }),
          };
        }
        const page = serverResult(input, "read-page");
        if (page !== null) {
          const served: PageFacts = {
            ...page,
            head: trusting(page.head, state.named),
            start: trusting(page.start, state.named),
            end: trusting(page.end, state.named),
          };
          return { planted: state, input: withServerResult(input, "read-page", served) };
        }
        return { planted: state, input };
      },
    }),
};

// ack-before-flush (SP-216, INV-2).

/** The durable writes this cache answers at once and flushes only after the result is sent. */
const CACHED_KINDS: ReadonlySet<string> = new Set([
  "commit",
  "store-content",
  "apply-plain-file",
  "record-evidence",
  "bind-lineage",
]);

type Cached = Extract<
  ServerEffect,
  {
    readonly kind:
      | "commit"
      | "store-content"
      | "apply-plain-file"
      | "record-evidence"
      | "bind-lineage";
  }
>;

interface CacheState {
  readonly mode: "idle" | "caching" | "flushing" | "done";
  /** Writes reported done and not yet performed, oldest first. */
  readonly held: readonly Cached[];
  /** The `send` of the operation's result, once the machine emitted it. */
  readonly resultSend: number | null;
  /** The write now being flushed. */
  readonly flushing: number | null;
  /** The send's result, given to the machine once every held write is flushed. */
  readonly stash: ServerInput | null;
}

const IDLE_CACHE: CacheState = {
  mode: "idle",
  held: [],
  resultSend: null,
  flushing: null,
  stash: null,
};

/** What the store would have answered for a write it performed. */
function reportedDone(effect: Cached): ServerInput {
  switch (effect.kind) {
    case "commit": {
      const update = effect.transaction.vaultUpdate;
      const receipt = { head: update?.head, headCheck: update?.headCheck } as CommitReceipt;
      return serverAnswer(effect, "commit", receipt);
    }
    case "apply-plain-file":
      return serverAnswer(effect, "apply-plain-file", { kind: "applied" });
    case "store-content":
      return serverAnswer(effect, "store-content", null);
    case "record-evidence":
      return serverAnswer(effect, "record-evidence", null);
    default:
      return serverAnswer(effect, "bind-lineage", null);
  }
}

function isOperationCommit(effect: ServerEffect): effect is ServerCommit {
  return (
    effect.kind === "commit" &&
    effect.transaction.operation !== undefined &&
    effect.transaction.entry !== undefined
  );
}

/**
 * The store reports a device operation's commit as done without flushing it: from that commit
 * until the operation's result has been sent, every durable write is answered at once and kept
 * back, and only then performed, one at a time. The schedule crashes the server after the result
 * is sent, so the acknowledged commit is never durable. Once per run of the server's machine.
 */
export const ACK_BEFORE_FLUSH: PlantedFault = {
  id: "ack-before-flush",
  invariants: ["INV-2"],
  test: "SP-216",
  mechanism: "The store reports a commit as done without flushing. The server then crashes",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      save("A", F, "content one"),
      {
        kind: "settle-until",
        condition: {
          kind: "wire",
          event: "response-sent",
          device: "A",
          message: "push-result",
          nth: 2,
        },
      },
      // The result already sent still reaches A.
      { kind: "crash", node: "server", outbound: "deliver" },
      { kind: "restart", node: "server" },
    ],
  },
  server: () =>
    plantedServer<CacheState>({
      initial: IDLE_CACHE,
      input: (state, input) => {
        if (input.kind !== "effect-result") return { planted: state, input };
        if (state.mode === "caching" && input.id === state.resultSend) {
          const [first, ...rest] = state.held;
          if (first === undefined) return { planted: { ...state, mode: "done" }, input };
          return {
            planted: { ...state, mode: "flushing", held: rest, flushing: first.id, stash: input },
            input: null,
            emit: [first],
          };
        }
        if (state.mode === "flushing" && input.id === state.flushing) {
          const [next, ...rest] = state.held;
          if (next !== undefined) {
            return {
              planted: { ...state, held: rest, flushing: next.id },
              input: null,
              emit: [next],
            };
          }
          return { planted: { ...IDLE_CACHE, mode: "done" }, input: state.stash };
        }
        return { planted: state, input };
      },
      effects: (state, effects) => {
        if (state.mode === "idle") {
          const commit = effects.find(isOperationCommit);
          if (commit === undefined || effects.length !== 1) return { planted: state, effects };
          return {
            planted: { ...state, mode: "caching", held: [commit] },
            effects: [],
            feed: [reportedDone(commit)],
          };
        }
        if (state.mode !== "caching" || state.resultSend !== null) {
          return { planted: state, effects };
        }
        const write = effects.find((effect): effect is Cached => CACHED_KINDS.has(effect.kind));
        if (write !== undefined && effects.length === 1) {
          return {
            planted: { ...state, held: [...state.held, write] },
            effects: [],
            feed: [reportedDone(write)],
          };
        }
        const result = effects.find(
          (effect) => effect.kind === "send" && effect.message.to === "connection",
        );
        if (result === undefined) return { planted: state, effects };
        return { planted: { ...state, resultSend: result.id }, effects };
      },
    }),
};

// seen-not-durable (kernel test, INV-2).

/**
 * The device never makes a raised seen position durable: each of its commits keeps `seen` at the
 * cursor, so only a fully processed page raises it. An acknowledgement raises it in memory alone,
 * and after a crash the device's requests name a position a restored server still holds.
 */
export const SEEN_NOT_DURABLE: PlantedFault = {
  id: "seen-not-durable",
  invariants: ["INV-2", "INV-7"],
  alsoBreaks: {
    "INV-7":
      "the acknowledged version the restored server lost is the device's latest version of the file, and only a user save or delete of it, which ends that duty too, releases INV-2's rollback holder",
  },
  test: "kernel test",
  mechanism:
    "Drops the raised seen position from the acknowledgement commit, so a restored server is not noticed",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      save("A", F, "content one"),
      SETTLE,
      // B misses A's next edit, so it can edit F again once the server is restored.
      { kind: "crash", node: "B" },
      save("A", F, "content two"),
      {
        kind: "settle-until",
        condition: {
          kind: "wire",
          event: "response-arrived",
          device: "A",
          message: "push-result",
          nth: 2,
        },
      },
      // A records the acknowledgement and crashes before its next request, so it pulls nothing.
      { kind: "arm-crash", node: "A", point: "D3-counter" },
      { kind: "settle-until", condition: { kind: "node-down", node: "A" } },
      { kind: "restore-server", toSeq: toSeq(1n), evidence: false },
      { kind: "restart", node: "server" },
      SETTLE,
      { kind: "restart", node: "B" },
      SETTLE,
      save("B", F, "content three"),
      SETTLE,
      { kind: "restart", node: "A" },
    ],
  },
  device: () =>
    plantedDevice<null>({
      initial: null,
      effects: (state, effects) => ({
        planted: state,
        effects: effects.map((effect) => {
          if (effect.kind !== "device-commit" || effect.transaction.state === undefined) {
            return effect;
          }
          const sync = effect.transaction.state;
          if (sync.seen === null || (sync.cursor !== null && sync.seen.seq <= sync.cursor.seq)) {
            return effect;
          }
          return {
            ...effect,
            transaction: { ...effect.transaction, state: { ...sync, seen: sync.cursor } },
          };
        }),
      }),
    }),
};

export const CONVERGENCE_FAULTS: readonly PlantedFault[] = [
  SKIP_JOURNAL_ENTRY,
  IGNORE_HISTORY_CHECK,
  ACK_BEFORE_FLUSH,
  SEEN_NOT_DURABLE,
];
