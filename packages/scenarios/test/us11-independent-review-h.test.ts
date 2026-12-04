/**
 * User Story 11, part h: the independent review's scenario of a large folder move into a path
 * outside the synced set (T262: SP-248). To be folded into `us11-independent-review.test.ts`.
 *
 * The scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`) at
 * `notes/a.md` at R1 holding C1. Assertions read true state, the server store's durable records and
 * the messages that really crossed the wire, never what a machine says about itself.
 *
 * How the state is made.
 * - The 5,000 files are seeded synced on the server, A and B with `seedSyncedFiles`, each created
 *   at its own sequence (101 to 5,100) by the server's journal code, bound on both devices and on
 *   their disks. Real creates of that many files would make the scenario about pushing.
 * - Only the server's path policy places `.trash/` outside the synced set (`serverPaths`), as in
 *   SP-295 and SP-296, so A, which does not know that rule, records the folder rename and pushes it.
 */
import type { DeviceId, VaultPath } from "@obsidockd/protocol";
import type { SentOperation, TrueRevision, TrueState } from "@obsidockd/sim-kernel";
import { scenario } from "#src/scenario.js";
import { seedSyncedFiles } from "#src/vault-seed.js";
import { contentHash, responseArrived, type World } from "#src/world.js";

/** Only the server reports `.trash/` outside the synced set, so A sends what it records there. */
const SERVER_TRASH = { world: { serverPaths: { outsideSyncedSet: [".trash"] } } } as const;

const MEMBERS = 5_000;
const FOLDER = "projects";

const memberPath = (index: number): string => `${FOLDER}/${String(index).padStart(4, "0")}.md`;
const memberContent = (index: number): string => `projects note ${index}`;

/** A and B hold the 5,000 files under `projects/` synced, and run again. */
function folderOfMembers(world: World): void {
  world.deviceA.crash();
  world.deviceB.crash();
  seedSyncedFiles(world.run, {
    count: MEMBERS,
    path: memberPath,
    content: memberContent,
    devices: ["A", "B"],
  });
  world.deviceA.restart();
  world.deviceB.restart();
  world.settle();
}

function sentBy(world: World, device: DeviceId, kind: SentOperation["kind"]): SentOperation[] {
  return world.run.ledger.log.sent.filter(
    (operation) => operation.device === device && operation.kind === kind,
  );
}

/** Each file's current revision. */
function currentRevisions(truth: TrueState): Map<string, TrueRevision> {
  const latest = new Map<string, TrueRevision>();
  for (const revision of truth.server.revisions) {
    const known = latest.get(revision.file);
    if (known === undefined || revision.ordinal > known.ordinal)
      latest.set(revision.file, revision);
  }
  return latest;
}

scenario(
  "SP-248",
  "A's folder move of 5,000 files into .trash/, outside the synced set, is path-rejected and no member moves",
  (world) => {
    folderOfMembers(world);
    world.expect.head().toBe(100n + BigInt(MEMBERS));
    const head = world.run.head() as bigint;

    world.deviceA.moveFolder(FOLDER, `.trash/${FOLDER}`);
    world.settleUntil(responseArrived("A", "push-result"));
    const moves = sentBy(world, "A", "folder-move");

    world.expect.that(
      `A pushed one folder move of all ${MEMBERS} files into .trash/`,
      () =>
        moves.length === 1 &&
        moves[0]?.members.length === MEMBERS &&
        (moves[0]?.members ?? []).every((member) =>
          (member.toPath as string).startsWith(`.trash/${FOLDER}/`),
        ),
    );
    world.expect.outcome(moves[0]?.operationId ?? "O1", "path-rejected");
    world.expect.head().toBe(head);
    world.expect.that("no member moves: every file is still live at its own path", (truth) => {
      const current = [...currentRevisions(truth).values()];
      const liveAt = new Map(
        current
          .filter((revision) => revision.state === "live")
          .map((revision) => [revision.path as string, revision.contentHash as string]),
      );
      return (
        current.every((revision) => !(revision.path as string).startsWith(".trash/")) &&
        truth.server.revisions.every((revision) => revision.seq <= head) &&
        Array.from({ length: MEMBERS }, (_, i) => i + 1).every(
          (index) => liveAt.get(memberPath(index)) === contentHash(memberContent(index)),
        )
      );
    });
    world.settle();
    world.expect.head().toBe(head);
    world.expect.that("B still holds every member at its own path", () =>
      Array.from({ length: MEMBERS }, (_, i) => i + 1).every(
        (index) => world.run.localBytes("B", memberPath(index) as VaultPath) !== null,
      ),
    );
  },
  SERVER_TRASH,
);
