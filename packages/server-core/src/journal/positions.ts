/**
 * Authenticated epochs, lineages and journal positions, and the position records that let the
 * server verify a position's history check (data-model section 1.3, rules A1 to A4, FR-010).
 *
 * Every tag goes through the `CryptoPort`, so the secret never enters machine state, an effect, a
 * trace or a message (rule A1). Each tag covers the vault and the device, so a value issued to one
 * device fails verification when another device presents it (rule A2).
 */
import {
  type CryptoPort,
  canonicalU64,
  type DeviceId,
  type EpochId,
  type HistoryCheck,
  type JournalPosition,
  type LineageId,
  type Seq,
  type SignedEpoch,
  type SignedLineage,
  utf8Encode,
  type VaultId,
} from "@obsidockd/protocol";
import type { PositionRecord } from "../ports/index.js";
import { genesis } from "./chain.js";

export const EPOCH_DOMAIN = "obsidockd/v1/signed-epoch";
export const LINEAGE_DOMAIN = "obsidockd/v1/signed-lineage";
export const POSITION_DOMAIN = "obsidockd/v1/journal-position";

/** Who a value is issued to. A tag binds the value to both (rule A2). */
export interface Audience {
  readonly vault: VaultId;
  readonly device: DeviceId;
}

function text(value: string): Uint8Array {
  return utf8Encode(value);
}

function epochFields(to: Audience, epoch: EpochId): Uint8Array[] {
  return [text(to.vault), text(to.device), text(epoch)];
}

function lineageFields(to: Audience, lineage: LineageId, epoch: EpochId): Uint8Array[] {
  return [text(to.vault), text(to.device), text(lineage), text(epoch)];
}

function positionFields(to: Audience, epoch: EpochId, seq: Seq, check: HistoryCheck): Uint8Array[] {
  return [text(to.vault), text(to.device), text(epoch), canonicalU64(seq), text(check)];
}

export function signEpoch(port: CryptoPort, to: Audience, epoch: EpochId): SignedEpoch {
  return { epoch, tag: port.tag(EPOCH_DOMAIN, epochFields(to, epoch)) };
}

export function verifyEpoch(port: CryptoPort, to: Audience, value: SignedEpoch): boolean {
  return port.verify(EPOCH_DOMAIN, epochFields(to, value.epoch), value.tag);
}

/** A lineage is bound to the epoch it was issued under (FR-010). */
export function signLineage(
  port: CryptoPort,
  to: Audience,
  lineage: LineageId,
  epoch: EpochId,
): SignedLineage {
  return { lineage, epoch, tag: port.tag(LINEAGE_DOMAIN, lineageFields(to, lineage, epoch)) };
}

export function verifyLineage(port: CryptoPort, to: Audience, value: SignedLineage): boolean {
  return port.verify(LINEAGE_DOMAIN, lineageFields(to, value.lineage, value.epoch), value.tag);
}

/** A position is the triple (epoch, sequence, history check), bound to its epoch (rule A4). */
export function signPosition(
  port: CryptoPort,
  to: Audience,
  epoch: EpochId,
  seq: Seq,
  check: HistoryCheck,
): JournalPosition {
  return {
    seq,
    check,
    epoch,
    tag: port.tag(POSITION_DOMAIN, positionFields(to, epoch, seq, check)),
  };
}

export function verifyPosition(port: CryptoPort, to: Audience, value: JournalPosition): boolean {
  return port.verify(
    POSITION_DOMAIN,
    positionFields(to, value.epoch, value.seq, value.check),
    value.tag,
  );
}

/** The record a commit writes for the entry at `seq` (data-model section 2.7). */
export function positionRecord(vault: VaultId, seq: Seq, check: HistoryCheck): PositionRecord {
  return { vaultId: vault, seq, check };
}

/** The record for sequence 0 that creating a vault writes, holding `check(0)`. */
export function genesisPosition(vault: VaultId): PositionRecord {
  return { vaultId: vault, seq: 0n as Seq, check: genesis(vault) };
}

/**
 * How an authentic position compares with the server's history (FR-079, rule A4).
 *
 * - `below-floor`: below the retention floor, so its history is not checked.
 * - `ahead`: above the head.
 * - `differs`: at or above the floor, with no position record or a different check.
 * - `matches`: in the current history.
 */
export type HistoryVerdict = "below-floor" | "ahead" | "differs" | "matches";

export function judgePosition(
  position: { readonly seq: Seq; readonly check: HistoryCheck },
  head: Seq,
  floor: Seq,
  record: PositionRecord | undefined,
): HistoryVerdict {
  if (position.seq < floor) return "below-floor";
  if (position.seq > head) return "ahead";
  if (record === undefined || record.seq !== position.seq) return "differs";
  return record.check === position.check ? "matches" : "differs";
}
