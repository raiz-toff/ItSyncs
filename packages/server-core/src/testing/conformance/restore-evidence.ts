import {
  type EpochId,
  epochIdFromBytes,
  type HistoryCheck,
  historyCheckFromBytes,
  type MaybePromise,
  sha256,
  toSeq,
  utf8Encode,
  type VaultId,
} from "@obsidockd/protocol";
import { type ConformanceHarness, type KitReport, runKit } from "@obsidockd/protocol/testing";
import type { RestoreEvidencePort, ServedState, StartupReport } from "../../ports/index.js";

type HoldReason = Extract<StartupReport, { kind: "hold" }>["reason"];

export interface RestoreEvidenceSubject {
  readonly evidence: RestoreEvidencePort;
  /** The journal now holds this state, committed but not yet served. */
  commitJournal(state: ServedState): MaybePromise<void>;
  /** The database is replaced by an older copy, and nothing else changes. */
  restoreOlderJournal(state: ServedState): MaybePromise<void>;
  /** The storage check now reports this problem, or none. */
  reportProblem(problem: HoldReason | null): MaybePromise<void>;
}

const VAULT: VaultId = "vault-one";
const EPOCH: EpochId = epochIdFromBytes(new Uint8Array(16).fill(1));
const check = (label: string): HistoryCheck => historyCheckFromBytes(sha256(utf8Encode(label)));

function served(head: bigint, label: string = `history-${head}`): ServedState {
  return { epoch: EPOCH, vaults: [{ vault: VAULT, head: toSeq(head), headCheck: check(label) }] };
}

/** The rules of table-h-interfaces section 8. */
export function runRestoreEvidenceConformance(
  harness: ConformanceHarness<RestoreEvidenceSubject>,
): Promise<KitReport> {
  const { assert } = harness;

  /** A subject that has served the state at head 10. */
  const servedTen = async (): Promise<RestoreEvidenceSubject> => {
    const subject = await harness.make();
    await subject.commitJournal(served(10n));
    await subject.evidence.recordServed(served(10n));
    return subject;
  };

  const expectReport = async (
    subject: RestoreEvidenceSubject,
    expected: StartupReport,
    label: string,
  ): Promise<void> => {
    assert.deepEqual(await subject.evidence.startupCheck(), expected, label);
  };

  return runKit(harness, "RestoreEvidencePort", {
    "a journal that matches the evidence reports ok": async () => {
      await expectReport(await servedTen(), { kind: "ok" }, "the journal holds what was served");
    },
    "an older copy of the journal reports journal-behind": async () => {
      const subject = await servedTen();
      await subject.restoreOlderJournal(served(4n));
      await expectReport(subject, { kind: "journal-behind" }, "the journal lost entries");
    },
    "a journal with the same head and another history reports journal-behind": async () => {
      const subject = await servedTen();
      await subject.restoreOlderJournal(served(10n, "a different history"));
      await expectReport(subject, { kind: "journal-behind" }, "the check value differs");
    },
    "evidence is flushed before anything exposes the state": async () => {
      const subject = await servedTen();
      const reopened = await harness.crashAndReopen(subject);
      await reopened.restoreOlderJournal(served(4n));
      await expectReport(reopened, { kind: "journal-behind" }, "the evidence survived a crash");
    },
    "a database restore alone cannot erase the evidence": async () => {
      const subject = await servedTen();
      await subject.restoreOlderJournal(served(4n));
      const reopened = await harness.crashAndReopen(subject);
      await expectReport(reopened, { kind: "journal-behind" }, "the evidence outlives the journal");
    },
    "a crash between commit and recordServed never reports journal-behind": async () => {
      const subject = await servedTen();
      await subject.commitJournal(served(11n));
      const reopened = await harness.crashAndReopen(subject);
      await expectReport(reopened, { kind: "ok" }, "the journal is ahead of the evidence");
    },
    "after acceptJournal the journal reports ok until it is replaced again": async () => {
      const subject = await servedTen();
      await subject.restoreOlderJournal(served(4n));
      await subject.evidence.acceptJournal(served(4n));
      await expectReport(subject, { kind: "ok" }, "the accepted journal is the new baseline");
      const reopened = await harness.crashAndReopen(subject);
      await expectReport(reopened, { kind: "ok" }, "the baseline is durable");
      await reopened.commitJournal(served(6n));
      await reopened.evidence.recordServed(served(6n));
      await reopened.restoreOlderJournal(served(5n));
      await expectReport(reopened, { kind: "journal-behind" }, "a later replacement is noticed");
    },
    "a volume or journal problem is reported first as a hold": async () => {
      for (const reason of ["wrong-volume", "journal-unusable", "rebuild-running"] as const) {
        const subject = await servedTen();
        await subject.restoreOlderJournal(served(4n));
        await subject.reportProblem(reason);
        await expectReport(subject, { kind: "hold", reason }, `${reason} comes before the journal`);
      }
    },
    "adopting a volume ends wrong-volume durably": async () => {
      const subject = await servedTen();
      await subject.reportProblem("wrong-volume");
      await expectReport(subject, { kind: "hold", reason: "wrong-volume" }, "before adopting");
      await subject.evidence.adoptVolume();
      await expectReport(subject, { kind: "ok" }, "after adopting");
      const reopened = await harness.crashAndReopen(subject);
      await expectReport(reopened, { kind: "ok" }, "the adoption survives a crash");
    },
    "adopting a volume twice is harmless": async () => {
      const subject = await servedTen();
      await subject.reportProblem("wrong-volume");
      await subject.evidence.adoptVolume();
      const reopened = await harness.crashAndReopen(subject);
      await reopened.evidence.adoptVolume();
      await reopened.evidence.adoptVolume();
      await expectReport(reopened, { kind: "ok" }, "repeating it changes nothing");
    },
    "after adoption the journal is compared with the evidence again": async () => {
      const subject = await servedTen();
      await subject.restoreOlderJournal(served(4n));
      await subject.reportProblem("wrong-volume");
      await subject.evidence.adoptVolume();
      await expectReport(subject, { kind: "journal-behind" }, "the comparison is not skipped");
    },
    "once a recovery finishes the journal is compared again": async () => {
      const subject = await servedTen();
      await subject.reportProblem("journal-unusable");
      await subject.restoreOlderJournal(served(4n));
      await expectReport(subject, { kind: "hold", reason: "journal-unusable" }, "during recovery");
      await subject.reportProblem(null);
      await expectReport(subject, { kind: "journal-behind" }, "after the recovery finished");
    },
  });
}
