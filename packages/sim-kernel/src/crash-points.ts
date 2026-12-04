/**
 * The named crash points, as data (contract `simulation-kernel.md` section 4). The boundary text is
 * the contract's own wording, and a unit test compares this catalogue with the contract.
 */

export const CRASH_POINT_GROUPS = ["S", "B", "D", "P", "C", "V"] as const;

export type CrashPointGroup = (typeof CRASH_POINT_GROUPS)[number];

export interface CrashPoint {
  readonly id: string;
  readonly group: CrashPointGroup;
  readonly boundary: string;
}

export const CRASH_POINTS = [
  { id: "S1-received", group: "S", boundary: "Request received, nothing stored" },
  { id: "S2-content-stored", group: "S", boundary: "Content durable, journal not committed" },
  { id: "S3-commit-unflushed", group: "S", boundary: "Commit written but not flushed" },
  { id: "S4-committed", group: "S", boundary: "Commit flushed, plain file not applied" },
  {
    id: "S5-plain-partial",
    group: "S",
    boundary: "Inside a plain-file change, or after some folder-move members",
  },
  { id: "S6-plain-applied", group: "S", boundary: "Plain file applied, result not sent" },
  { id: "S7-sent", group: "S", boundary: "Result sent and lost" },
  { id: "S8-between-ops", group: "S", boundary: "Between operations of one push" },
  { id: "S9-accepted", group: "S", boundary: "Request acceptance flushed, no operation decided" },
  {
    id: "S10-lineage-issued",
    group: "S",
    boundary: "Lineage committed on the server, begin response not sent",
  },
  {
    id: "S11-owner-committed",
    group: "S",
    boundary: "An owner action committed, its plain-file change not applied",
  },
  {
    id: "B1-start-epoch",
    group: "B",
    boundary: "Startup: epoch commit flushed, nothing after it done",
  },
  { id: "B2-start-pending", group: "B", boundary: "Startup: after each pending plain-file step" },
  { id: "B3-start-gap", group: "B", boundary: "Startup: after each vault's gap commit" },
  { id: "B4-start-disk", group: "B", boundary: "Startup: after each disk finding is committed" },
  { id: "D1-staged", group: "D", boundary: "Bytes staged, operation not recorded" },
  { id: "D2-recorded", group: "D", boundary: "Operation recorded, counter not recorded" },
  { id: "D3-counter", group: "D", boundary: "Counter recorded, request not sent" },
  { id: "D4-sent", group: "D", boundary: "Sent, no response received" },
  { id: "D5-received", group: "D", boundary: "Response received, not durably recorded" },
  { id: "D6-recorded-result", group: "D", boundary: "Result recorded, local intent not applied" },
  { id: "P1-between-entries", group: "P", boundary: "Between entries of a page" },
  {
    id: "P2-inside-intent",
    group: "P",
    boundary:
      "Inside a local file change. The matrix runs this point twice: once with the write not started, and once with `LocalVaultDouble` leaving a prefix of the new bytes at the path",
  },
  { id: "P3-before-cursor", group: "P", boundary: "All entries applied, cursor not saved" },
  { id: "P4-between-members", group: "P", boundary: "Between folder-move members" },
  { id: "C1-id-recorded", group: "C", boundary: "Cold-start ID recorded, begin not sent" },
  { id: "C2-begin-received", group: "C", boundary: "Begin response received, not recorded" },
  { id: "C3-mid-manifest", group: "C", boundary: "Between manifest pages" },
  { id: "C4-between-offers", group: "C", boundary: "Between offers" },
  { id: "C5-before-replace", group: "C", boundary: "Offer acknowledged, local file not replaced" },
  {
    id: "C6-before-finish",
    group: "C",
    boundary: "All work done, final atomic step not committed",
  },
  {
    id: "V1-undo-point",
    group: "V",
    boundary: "Undo point and restore job flushed, no file restored",
  },
  {
    id: "V2-between-restore-files",
    group: "V",
    boundary: "Between two files of a whole-vault restore",
  },
  { id: "V3-between-undo-files", group: "V", boundary: "Between two files of an undo" },
] as const satisfies readonly CrashPoint[];

for (const point of CRASH_POINTS) Object.freeze(point);
Object.freeze(CRASH_POINTS);

export type CrashPointId = (typeof CRASH_POINTS)[number]["id"];

export const CRASH_POINT_IDS: readonly CrashPointId[] = Object.freeze(
  CRASH_POINTS.map((point) => point.id),
);

const KNOWN_IDS: ReadonlySet<string> = new Set(CRASH_POINT_IDS);

export function isCrashPointId(value: string): value is CrashPointId {
  return KNOWN_IDS.has(value);
}

/** The points of one group, in catalogue order. */
export function crashPointsInGroup(group: CrashPointGroup): readonly CrashPoint[] {
  return CRASH_POINTS.filter((point) => point.group === group);
}
