/** Owner actions and server-origin changes, driven through the harness's write lane. */
import assert from "node:assert/strict";
import {
  type ContentHash,
  type FileId,
  type HoldId,
  type OperationId,
  type RevisionId,
  sha256ContentHash,
  toSeq,
  type VaultPath,
} from "@obsidockd/protocol";
import type { ActionResult, ServerEffect } from "#src/effects.js";
import type { OwnerActionKind, ServerOriginChange } from "#src/machine.js";
import type { CommitTransaction, DiskFindingRecord, OpFacts } from "#src/ports/index.js";
import type { Harness } from "./harness.js";
import { VAULT } from "./requests.js";

let next = 0;

/** The answers sent to this correlation. */
export function answersTo(h: Harness, correlation: string): ActionResult[] {
  return h.sent.flatMap((m) =>
    m.to === "initiator" && m.correlation === correlation ? [m.result] : [],
  );
}

/** Runs one owner action to its last effect and returns its one answer. */
export function owner(
  h: Harness,
  action: OwnerActionKind,
  target: string | null,
  base?: RevisionId | null,
): ActionResult {
  const correlation = `owner-${++next}`;
  h.step({
    kind: "owner-action",
    correlation,
    action: { action, vault: VAULT, target, ...(base === undefined ? {} : { base }) },
  });
  h.pump();
  const answers = answersTo(h, correlation);
  assert.equal(answers.length, 1, "one answer per owner action");
  return answers[0] as ActionResult;
}

/** Runs one web, API or disk-watcher change and returns the answers it was given. */
export function origin(h: Harness, change: ServerOriginChange): ActionResult[] {
  const correlation = `origin-${++next}`;
  h.step({ kind: "server-origin-change", correlation, change });
  h.pump();
  return answersTo(h, correlation);
}

export function webChange(
  h: Harness,
  fields: Omit<Extract<ServerOriginChange, { origin: "web" | "api" }>, "vault" | "origin"> & {
    origin?: "web" | "api";
  },
): ActionResult {
  const answers = origin(h, { origin: "web", vault: VAULT, ...fields });
  assert.equal(answers.length, 1, "one answer per web or API change");
  return answers[0] as ActionResult;
}

export function diskWatcher(h: Harness, path: string): void {
  const answers = origin(h, { origin: "disk-watcher", vault: VAULT, path: path as VaultPath });
  assert.deepEqual(answers, [], "a disk-watcher change has no initiator to answer");
}

export function done(result: ActionResult) {
  assert.equal(
    result.kind,
    "done",
    JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? `${v}` : v)),
  );
  return result as Extract<ActionResult, { kind: "done" }>;
}

export function journal(h: Harness) {
  return h.store.readPage({ vault: VAULT, after: toSeq(0n), memberOffset: null, pageSize: null })
    .entries;
}

export function facts(
  h: Harness,
  query: Partial<Parameters<Harness["store"]["readOpFacts"]>[0]> = {},
): OpFacts {
  return h.store.readOpFacts({
    vault: VAULT,
    operationId: "AAAAAAAAAAAAAAAAAAAAAA" as OperationId,
    file: null,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
    ...query,
  });
}

export function holdOf(h: Harness, hold: HoldId) {
  return facts(h, { holdIds: [hold] }).holds.find((x) => x.holdId === hold);
}

export function fileOf(h: Harness, file: FileId) {
  return facts(h, { file }).file;
}

export function revision(h: Harness, id: RevisionId) {
  return facts(h, { revisions: [id] }).revisions[0];
}

export function findings(h: Harness): readonly DiskFindingRecord[] {
  return h.store.findingRecords(VAULT);
}

/** The effects of these kinds emitted since `from`. */
export function effectsSince<K extends ServerEffect["kind"]>(
  h: Harness,
  from: number,
  kind: K,
): Extract<ServerEffect, { kind: K }>[] {
  return h.effects
    .slice(from)
    .filter((e): e is Extract<ServerEffect, { kind: K }> => e.kind === kind);
}

export function commitsSince(h: Harness, from: number): CommitTransaction[] {
  return effectsSince(h, from, "commit").map((e) => e.transaction);
}

export function hashOf(bytes: Uint8Array): ContentHash {
  return sha256ContentHash(bytes);
}
