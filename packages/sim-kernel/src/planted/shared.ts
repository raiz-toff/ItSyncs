/**
 * Small helpers the planted faults share: reading the plain request bodies the server is given,
 * and building the inputs a wrapper hands a machine in place of a double's or the network's.
 */

import type { DeviceEffect, DeviceInput } from "@obsidockd/device-core";
import type { HistoryCheck, Seq, VaultPath } from "@obsidockd/protocol";
import type {
  ServerEffect,
  ServerEffectResult,
  ServerEffectResults,
  ServerInput,
} from "@obsidockd/server-core";
import type { ScriptedStep } from "../run.js";

/** A position a request names, read from its plain body. */
export interface NamedPosition {
  readonly seq: Seq;
  readonly check: HistoryCheck;
}

/**
 * The cursor and seen positions a request body names. The server is given the body as plain data,
 * with each sequence written as a decimal string, so anything else is not a position.
 */
export function positionsOf(body: unknown): readonly NamedPosition[] {
  const value = body as { readonly cursor?: unknown; readonly seen?: unknown } | null;
  const out: NamedPosition[] = [];
  for (const position of [value?.cursor, value?.seen]) {
    const named = position as { readonly seq?: unknown; readonly check?: unknown } | null;
    if (typeof named?.seq !== "string" || typeof named.check !== "string") continue;
    if (!/^\d+$/.test(named.seq)) continue;
    out.push({ seq: BigInt(named.seq) as Seq, check: named.check as HistoryCheck });
  }
  return out;
}

/** The nonce counter a request body names, or null when it names none. */
export function counterOf(body: unknown): bigint | null {
  const counter = (body as { readonly nonce?: { readonly counter?: unknown } } | null)?.nonce
    ?.counter;
  return typeof counter === "string" && /^\d+$/.test(counter) ? BigInt(counter) : null;
}

/** The vault a request body names, or null. */
export function vaultOf(body: unknown): string | null {
  const vault = (body as { readonly vault?: unknown } | null)?.vault;
  return typeof vault === "string" ? vault : null;
}

type ResultKind = keyof ServerEffectResults;

/** The result of a server effect of this kind, or null for any other input. */
export function serverResult<K extends ResultKind>(
  input: ServerInput,
  kind: K,
): ServerEffectResults[K] | null {
  if (input.kind !== "effect-result" || input.result.effect !== kind) return null;
  return input.result.value as ServerEffectResults[K];
}

/** The same server effect result with another value. */
export function withServerResult<K extends ResultKind>(
  input: ServerInput,
  kind: K,
  value: ServerEffectResults[K],
): ServerInput {
  if (input.kind !== "effect-result") return input;
  return { ...input, result: { effect: kind, value } as ServerEffectResult };
}

/** The input that answers a server effect, as a double would. */
export function serverAnswer<K extends ResultKind>(
  effect: { readonly id: number },
  kind: K,
  value: ServerEffectResults[K],
): ServerInput {
  return {
    kind: "effect-result",
    id: effect.id,
    result: { effect: kind, value } as ServerEffectResult,
  };
}

export type ServerCommit = Extract<ServerEffect, { readonly kind: "commit" }>;
export type ServerSend = Extract<ServerEffect, { readonly kind: "send" }>;
export type DeviceSend = Extract<DeviceEffect, { readonly kind: "send" }>;
export type DeviceCommit = Extract<DeviceEffect, { readonly kind: "device-commit" }>;

export function isServerCommit(effect: ServerEffect): effect is ServerCommit {
  return effect.kind === "commit";
}

export function isDeviceSend(effect: DeviceEffect): effect is DeviceSend {
  return effect.kind === "send";
}

/** The input that answers a device `send`, as the network adapter would once it left. */
export function sendDone(effect: DeviceSend): DeviceInput {
  return { kind: "effect-result", id: effect.id, result: { effect: "send", value: null } };
}

/** A user save, as a schedule states it. */
export function save(device: string, path: string, text: string): ScriptedStep {
  return {
    kind: "save",
    device,
    path: path as VaultPath,
    content: new TextEncoder().encode(text),
    derived: "local",
  };
}

export const SETTLE: ScriptedStep = { kind: "settle" };
