/**
 * User Story 2, the slow part: a first sync of 200,000 files (T262: SP-059). It belongs with the
 * pull scenarios in `us02-pull.test.ts`, but it runs for far longer than the whole scenario suite, so
 * it lives here, outside the `us*.test.js` files the suite runs, with its own script
 * (`npm run test:scenarios:slow`) and CI job. The trace check reads its declaration here and its
 * result from that job's JUnit report.
 *
 * The scenario starts from the spec's baseline: epoch E1, head 100, and F (`F1`) at `notes/a.md` at
 * R1 holding C1, with no device paired: the vault is the server's. The new device N is a spare the
 * baseline leaves unpaired and never started. Assertions read true state and the messages that
 * really crossed the wire, never what a machine says about itself.
 *
 * How the state is made. F and 199,999 more files make the vault of 200,000. The 199,999 are seeded
 * on the server with `seedSyncedFiles`, each created at its own sequence (101 to 200,099) by the
 * server's journal code, its content stored and its plain file written. Real creates of that many
 * files would make the scenario about pushing. No other device holds the vault, since only N's
 * first sync is the claim, and another device of that size would only add its own start-up.
 *
 * What it costs (measured 2026-11-23 on a shared machine, run and INV-9 twin, CPU time): 20,000
 * files about 490 s and 3.2 GB of memory. The time still grows with the square of the vault, from the
 * device machine itself (its mirror copies every table on each commit, bindingOf and the scan and
 * reconcile jobs search lists) and from the invariant checks (INV-11's changesToJudge, the
 * convergence and journal checks), so 200,000 files would take many hours and some 30 GB.
 *
 * "No request was refused for the number of files": the protocol has no rejection for a count, so
 * the conservative reading is that the server refused nothing N asked during its first sync: no
 * rejection reached N, and every page and download it asked for was answered with one.
 */
import type { Response, VaultPath } from "@obsidockd/protocol";
import type { TrueRevision, TrueState, WireRecord } from "@obsidockd/sim-kernel";
import { scenario } from "#src/scenario.js";
import { seedSyncedFiles } from "#src/vault-seed.js";

const VAULT_FILES = 200_000;

const seededPath = (index: number): string => `vault/${String(index).padStart(6, "0")}.md`;
const seededContent = (index: number): string => `vault note ${index}`;

/** Each file's current revision, of the files whose current revision is live. */
function liveFiles(truth: TrueState): TrueRevision[] {
  const latest = new Map<string, TrueRevision>();
  for (const revision of truth.server.revisions) {
    const known = latest.get(revision.file);
    if (known === undefined || revision.ordinal > known.ordinal) {
      latest.set(revision.file, revision);
    }
  }
  return [...latest.values()].filter((revision) => revision.state === "live");
}

/** What the server sent N and what reached N, of the messages on the wire. */
function responsesToN(wire: readonly WireRecord[]): Response[] {
  return wire.flatMap((record) =>
    (record.event === "response-sent" || record.event === "response-arrived") &&
    record.device === "N"
      ? [record.response]
      : [],
  );
}

/** How many records of this event the wire holds for N. */
function countForN(wire: readonly WireRecord[], event: WireRecord["event"]): number {
  return wire.filter((record) => record.event === event && record.device === "N").length;
}

scenario(
  "SP-059",
  "a new device's first sync of a vault of 200,000 files ends holding all 200,000, with no request refused",
  (world) => {
    // F and 199,999 more files: a vault of 200,000 live files on the server.
    seedSyncedFiles(world.run, {
      count: VAULT_FILES - 1,
      path: seededPath,
      content: seededContent,
    });
    world.settle();
    world.expect.that(
      `the server holds ${VAULT_FILES} live files`,
      (truth) => liveFiles(truth).length === VAULT_FILES,
    );

    // N is paired and completes its first sync.
    const from = world.run.wire.length;
    world.startDevice("N");
    world.settle();
    world.expect.that(
      "N completed its first sync: its reconcile is closed and its queue empty",
      (truth) => {
        const device = truth.devices.find((candidate) => candidate.device === "N");
        const state = world.run.syncStateOf("N");
        return (
          device !== undefined &&
          state !== null &&
          state.coldStart === null &&
          state.epoch !== null &&
          device.queue.length === 0
        );
      },
    );
    world.expect.that(
      `N holds all ${VAULT_FILES} files, each with its current content`,
      (truth) => {
        const device = truth.devices.find((candidate) => candidate.device === "N");
        if (device === undefined) return false;
        const held = new Map(device.files.map((file) => [file.path as string, file.contentHash]));
        const live = liveFiles(truth);
        return (
          live.length === VAULT_FILES &&
          held.size === VAULT_FILES &&
          live.every((revision) => held.get(revision.path) === revision.contentHash)
        );
      },
    );
    world.expect.wire("no request N sent during its first sync was refused", () => {
      const responses = responsesToN(world.run.wire.slice(from));
      return responses.length > 0 && responses.every((response) => response.kind !== "rejection");
    });
    world.expect.wire("every request N sent was answered, and the answer reached N", () => {
      const tail = world.run.wire.slice(from);
      const sent = countForN(tail, "request-sent");
      return sent > 0 && countForN(tail, "response-arrived") === sent;
    });
    world.expect.that(`N's vault holds a file at each of the ${VAULT_FILES} paths`, () => {
      const paths = new Set(world.run.localPaths("N") as readonly VaultPath[]);
      return paths.size === VAULT_FILES && paths.has(seededPath(VAULT_FILES - 1) as VaultPath);
    });
  },
  // A first sync takes about 32 events a file; the kernel's net of 500,000 would cut it short.
  { world: { devices: [], spares: ["N"], maxStepsPerDrive: 100 * VAULT_FILES } },
);
