/**
 * Planted faults for deletes, merges and operation records (T250): `missing-becomes-delete`
 * breaks INV-3, `accept-invalid-merge` INV-4 and `ignore-operation-record` INV-5 (simulation-kernel
 * section 6, SP-217 to SP-219).
 *
 * `reuse-sequence` (INV-6, SP-265) sits at the server store double's boundary (T253): the store
 * double refuses a journal entry at or below its head, so a commit rewritten at the machine's
 * boundary would never commit, and the ledger records only commits that reached the durable layer.
 * Its wrapper rewrites one commit to the sequence the double last issued, and the planted double
 * accepts it in place of the entry it held there, within the same epoch and with no restore.
 */

import type { DeviceInput } from "@obsidockd/device-core";
import type { RevisionId, Seq, VaultId, VaultPath } from "@obsidockd/protocol";
import type { ScriptedMergePolicyOptions } from "@obsidockd/protocol/testing";
import type { CommitTransaction } from "@obsidockd/server-core";
import type { ScriptedStep, ServerStoreCommitWrapper } from "../run.js";
import type { PlantedFault } from "./registry.js";
import { plantedDevice, plantedServer } from "./registry.js";
import { SETTLE, save, serverResult, withServerResult } from "./shared.js";

const F = "notes/f.md";
const G = "notes/g.md";
const VAULT = "vault-1" as VaultId;
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

// missing-becomes-delete (SP-217, INV-3).

/**
 * Each bound file a scan of the vault does not list is turned into a vault delete event, as if the
 * user had deleted it on the running device. The event comes just ahead of the listing: behind it the
 * device knows the file is gone, and an event that names no file it has deletes nothing (data-model
 * 3.11). The schedule's file is one the user deleted while the
 * device was down, which the device never took in (owner decision F), so only a missing item may
 * stand for it and the delete it sends is not the user's.
 */
export const MISSING_BECOMES_DELETE: PlantedFault = {
  id: "missing-becomes-delete",
  invariants: ["INV-3"],
  test: "SP-217",
  mechanism: "Converts a scan's missing-file result into a vault delete event",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      save("A", F, "content one"),
      SETTLE,
      { kind: "crash", node: "A" },
      { kind: "delete", device: "A", path: F as VaultPath },
      { kind: "restart", node: "A" },
      SETTLE,
    ],
  },
  device: () =>
    plantedDevice<readonly DeviceInput[]>({
      initial: [],
      input: (pending, input, inner) => {
        if (input.kind !== "effect-result" || input.result.effect !== "vault-list") {
          return { planted: pending, input };
        }
        const listed = new Set(input.result.value.map((file) => file.path));
        const [first, ...others] = (inner.store?.bindings ?? [])
          .filter((binding) => binding.tombstone !== true && !listed.has(binding.path))
          .map(
            ({ path }): DeviceInput => ({
              kind: "vault-event",
              event: { kind: "delete", path, modifiedMs: 0 },
            }),
          );
        if (first === undefined) return { planted: pending, input };
        return { planted: [...others, input], input: first };
      },
      effects: (pending, effects) => ({ planted: [], effects, feed: pending }),
    }),
};

// accept-invalid-merge (SP-218, INV-4).

/** A's C2 and B's C3 both change C1, and the merge of the two is C4. */
const MERGE: ScriptedMergePolicyOptions = {
  merges: [
    {
      input: {
        path: F as VaultPath,
        base: encode("content one"),
        device: encode("content two"),
        server: encode("content three"),
      },
      result: { kind: "merged", content: encode("content four, merged") },
    },
  ],
};

/** A conflict-marker line, which a validator of line content rejects (simulation-kernel 3). */
const MARKER_LINE = `\n${"<".repeat(7)} planted\n`;
const MARKER = encode(MARKER_LINE);

/** Merged content with a conflict-marker line added, which no validator accepts. */
function invalidMerge(content: Uint8Array): Uint8Array {
  const out = new Uint8Array(content.length + MARKER.length);
  out.set(content, 0);
  out.set(MARKER, content.length);
  return out;
}

function hasMarker(content: Uint8Array): boolean {
  const text = new TextDecoder().decode(content);
  return text.includes(MARKER_LINE);
}

/**
 * The same merges, with C4 and C4 with the planted marker rejected: the server's validator and
 * the kernel's oracle (SP-068).
 */
const REJECTING: ScriptedMergePolicyOptions = {
  ...MERGE,
  validations: [
    {
      path: F as VaultPath,
      content: encode("content four, merged"),
      result: { kind: "rejected", reason: "scripted rejection" },
    },
    {
      path: F as VaultPath,
      content: invalidMerge(encode("content four, merged")),
      result: { kind: "rejected", reason: "conflict-marker" },
    },
  ],
};

/**
 * The server's validator accepts merge content it rejected, so the merge commits. A wrapper around the
 * devices' merge double also makes the content invalid when a device merges: each merge it
 * computes gains a conflict-marker line, and its own check of that content passes, so the merge the
 * device sends is one any validator rejects. The random runs' line merge never produces such content by
 * itself, so without this the fault would have nothing to act on there.
 */
export const ACCEPT_INVALID_MERGE: PlantedFault = {
  id: "accept-invalid-merge",
  invariants: ["INV-4"],
  test: "SP-218",
  mechanism: "The server's validator accepts content the oracle marks invalid",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      save("A", F, "content one"),
      SETTLE,
      // A's push waits, so B's edit commits first and A's edit comes back stale and is merged.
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
  runOptions: { merge: MERGE, serverMerge: REJECTING, mergeOracle: REJECTING },
  deviceMerge: () => (policy) => ({
    id: policy.id,
    mergeability: (path) => policy.mergeability(path),
    validate: (input) => (hasMarker(input.content) ? { kind: "accepted" } : policy.validate(input)),
    merge: (input) => {
      const result = policy.merge(input);
      return result.kind === "merged"
        ? { kind: "merged", content: invalidMerge(result.content) }
        : result;
    },
  }),
  server: () =>
    plantedServer<null>({
      initial: null,
      input: (state, input) => {
        const answer = serverResult(input, "validate-merge");
        if (answer === null || typeof answer === "string" || answer.kind !== "rejected") {
          return { planted: state, input };
        }
        return {
          planted: state,
          input: withServerResult(input, "validate-merge", { kind: "accepted" }),
        };
      },
    }),
};

// ignore-operation-record (SP-219, INV-5).

/**
 * Every read of an operation's facts finds no operation record, so a retry of a committed
 * operation is decided again. The schedule loses the result of A's committed edit, so A retries.
 */
export const IGNORE_OPERATION_RECORD: PlantedFault = {
  id: "ignore-operation-record",
  invariants: ["INV-5"],
  test: "SP-219",
  mechanism: "Hides the operation record when a retry reads it",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      save("A", F, "content one"),
      SETTLE,
      // The second result of the edit, after its upload, is the committed one.
      {
        kind: "network-fault",
        selector: { channel: "response", from: "server", to: "A", kind: "push-result", nth: 2 },
        fault: { kind: "drop" },
      },
      save("A", F, "content two"),
      SETTLE,
    ],
  },
  server: () =>
    plantedServer<null>({
      initial: null,
      input: (state, input) => {
        const read = serverResult(input, "read-op-facts");
        if (read === null || read.facts.operation === null) return { planted: state, input };
        return {
          planted: state,
          input: withServerResult(input, "read-op-facts", {
            ...read,
            facts: { ...read.facts, operation: null },
          }),
        };
      },
    }),
};

// reuse-sequence (SP-265, INV-6).

/** The same value with every `seq` field that names `from` naming `to` instead. */
function reseq<T>(value: T, from: Seq, to: Seq): T {
  if (Array.isArray(value)) return value.map((item) => reseq(item, from, to)) as T;
  if (value === null || typeof value !== "object" || value instanceof Uint8Array) return value;
  const out: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(value)) {
    out[name] = name === "seq" && field === from ? to : reseq(field, from, to);
  }
  return out as T;
}

/**
 * The commit with its entry moved from the next sequence to the one the store last issued: the
 * entry, its revisions, position and operation record name that sequence, and the head the commit
 * expects and leaves fall back by one.
 */
function reissued(transaction: CommitTransaction, reused: Seq): CommitTransaction {
  const next = (reused + 1n) as Seq;
  // The server's plain-file changes keep the sequence they were made under, so the plain files
  // still follow the journal and only the journal shows the reuse.
  const moved = reseq({ ...transaction, pendingPlain: undefined }, next, reused);
  const update = transaction.vaultUpdate;
  const { pendingPlain: _plain, ...rest } = moved;
  return {
    ...rest,
    ...(transaction.pendingPlain === undefined ? {} : { pendingPlain: transaction.pendingPlain }),
    expect: { ...transaction.expect, head: (reused - 1n) as Seq },
    ...(update === undefined ? {} : { vaultUpdate: { ...update, head: reused, nextSeq: next } }),
  };
}

/**
 * The store double accepts an entry at a sequence it already holds, in place of the entry it held
 * there: it forgets that entry and lowers its head below it, in the tables it reads and writes. It
 * acts only when no write is held back, when those tables are the durable ones, so the planted
 * double behaves as a store without the guard that refuses such an entry.
 */
function acceptReissued(): ServerStoreCommitWrapper {
  return (commit, transaction, store, disk) => {
    const { tables } = disk;
    const entry = transaction.entry;
    const vault = tables.vaults.get(transaction.vault);
    if (entry === undefined || vault === undefined || entry.seq > vault.head) {
      return commit(transaction);
    }
    if (store.heldFlushes() > 0) return commit(transaction);
    for (const [name, held] of tables.entries) {
      if (held.vaultId === transaction.vault && held.seq >= entry.seq) tables.entries.delete(name);
    }
    tables.vaults.set(transaction.vault, { ...vault, head: (entry.seq - 1n) as Seq });
    return commit(transaction);
  };
}

/** A web change of G, as the owner makes it in the web interface. */
function webChange(base: RevisionId | null, text: string): ScriptedStep {
  return {
    kind: "server-origin-change",
    change: {
      origin: "web",
      action: base === null ? "create" : "edit",
      vault: VAULT,
      path: G as VaultPath,
      base,
      content: encode(text),
    },
    content: encode(text),
  };
}

/**
 * The revision the schedule's web create of G commits. The scripted run is a pure function of its
 * seed, so the ID is fixed, and `planted-proof.test.ts` checks it, so a change of the ID fails
 * there instead of turning the web edit into a stale one.
 */
export const REUSE_SEQUENCE_BASE = "_sZWNeNoPx7EupN3PSyAjg" as RevisionId;

/**
 * A commit is rewritten to use a sequence the server already issued, and the store double accepts
 * it. Once per run of the server's machine, the first commit of a journal entry after the first is
 * moved back onto the sequence before it. Nothing is restored and the epoch does not change, so a
 * sequence is issued twice within one unrestored epoch. In the schedule both devices are down while
 * the owner creates G on the web (sequence 1) and edits it (sequence 2, reissued as 1), so no
 * device ever saw the first entry at sequence 1 and the devices converge on G's latest content:
 * only the journal shows the reuse.
 */
export const REUSE_SEQUENCE: PlantedFault = {
  id: "reuse-sequence",
  invariants: ["INV-6"],
  test: "SP-265",
  mechanism: "Rewrites a commit to use an already issued sequence",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      { kind: "crash", node: "A" },
      { kind: "crash", node: "B" },
      webChange(null, "content gee"),
      SETTLE,
      webChange(REUSE_SEQUENCE_BASE, "content gee, edited"),
      SETTLE,
      { kind: "restart", node: "A" },
      { kind: "restart", node: "B" },
      SETTLE,
    ],
  },
  server: () =>
    plantedServer<boolean>({
      initial: false,
      effects: (done, effects) => {
        if (done) return { planted: done, effects };
        let rewrote = false;
        const out = effects.map((effect) => {
          if (rewrote || effect.kind !== "commit") return effect;
          const seq = effect.transaction.entry?.seq;
          if (seq === undefined || seq < 2n) return effect;
          rewrote = true;
          return { ...effect, transaction: reissued(effect.transaction, (seq - 1n) as Seq) };
        });
        return { planted: rewrote, effects: out };
      },
    }),
  store: acceptReissued,
};

export const JOURNAL_FAULTS: readonly PlantedFault[] = [
  MISSING_BECOMES_DELETE,
  ACCEPT_INVALID_MERGE,
  IGNORE_OPERATION_RECORD,
  REUSE_SEQUENCE,
];
