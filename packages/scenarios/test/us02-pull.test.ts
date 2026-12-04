/**
 * User Story 2: pulling the journal. Ordered pages, resume, and duplicate and out-of-place pages
 * (T117: SP-041 to SP-046), failed downloads, quarantine and the device's own entries (T118:
 * SP-047, SP-052, SP-053), and folder-move paging, compaction and pull triggers (T119: SP-054,
 * SP-055, SP-056, SP-060), and the remaining count on the first page (SP-058).
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the ghost ledger, and the messages
 * that really crossed the wire, never what a machine says about itself.
 *
 * How entries reach the journal. A device creates files, and each create commits one entry, so
 * a scenario that needs entries 101 to 105 has A create five files while B is down. B then pulls
 * from its cursor at 100 when it starts. The server pages at 100 entries, the store's default,
 * because a device asks for no page size of its own.
 *
 * The folder-move scenarios use real creates, so the 500 files take sequences 101 to 600 and the
 * move commits at 601, not 101. Every claim the spec makes is checked against that sequence.
 *
 * Pulls over local edits (T137: SP-048 to SP-051). A's edit is queued while A's pull is held on the
 * network and B changes F, so the pull brings B's change back while the edit is still unsent. For
 * SP-050 the local file changes with no vault event, so A sees it only when the pull reads F. Each
 * edit is then answered stale or revived, and resolved. In SP-049 reverting the file records a
 * second edit, so both edits are answered stale; their merges are scripted to carry the revert
 * through, so F's current content ends as C3 and A writes it.
 *
 * A cursor below the retention floor (T164: SP-057). Seeded edits of F raise the head to 200 while
 * B is down, so retention can move the floor to 200 before B pulls from 100.
 *
 * Not here: SP-059 (T164, T262), a first sync of 200,000 files. It runs far longer than this whole
 * file, so it lives in `packages/scenarios/test-slow/us02-first-sync-200k.test.ts`, with its own
 * script (`npm run test:scenarios:slow`) and CI job; its header says what it costs.
 *
 * Compaction runs inside retention maintenance, as `world.server.runRetention` scripts it: the
 * store removes what FR-012 allows, and the ghost ledger judges each removed entry on its own.
 */
import {
  type DeviceId,
  type PullPage,
  type PullRequest,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { TrueRevision, TrueState, WireRecord } from "@obsidockd/sim-kernel";
import { BASELINE_CONTENT, BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { seedEditsOfF } from "#src/journal-seed.js";
import { scenario } from "#src/scenario.js";
import {
  contentHash,
  deviceCrashed,
  journalHeadReached,
  type MergeScript,
  requestSent,
  responseArrived,
  responseSent,
  type World,
} from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const C3 = "content three";
const F: string = BASELINE_PATH;

// Reading the wire.

type Arrived = Extract<WireRecord, { event: "response-arrived" }>;

interface PageAt {
  readonly index: number;
  readonly page: PullPage;
}

interface PullAt {
  readonly index: number;
  readonly request: PullRequest;
}

/** Every pull page that reached a device, with its place in the wire log. */
function pagesArrived(wire: readonly WireRecord[], device: DeviceId, from = 0): PageAt[] {
  return wire.flatMap((record, index) =>
    index >= from &&
    record.event === "response-arrived" &&
    record.device === device &&
    record.response.kind === "pull-page"
      ? [{ index, page: (record as Arrived).response as PullPage }]
      : [],
  );
}

/** Every pull a device sent, with its place in the wire log. */
function pullsSent(wire: readonly WireRecord[], device: DeviceId, from = 0): PullAt[] {
  return wire.flatMap((record, index) =>
    index >= from &&
    record.event === "request-sent" &&
    record.device === device &&
    record.request.kind === "pull"
      ? [{ index, request: record.request as PullRequest }]
      : [],
  );
}

/** The downloads the server answered for a device. */
function downloadsSent(wire: readonly WireRecord[], device: DeviceId, from = 0): number {
  return wire.filter(
    (record, index) =>
      index >= from &&
      record.event === "response-sent" &&
      record.device === device &&
      record.response.kind === "download",
  ).length;
}

function samePosition(
  a: { readonly seq: bigint; readonly epoch: string; readonly check: string },
  b: { readonly seq: bigint; readonly epoch: string; readonly check: string },
): boolean {
  return a.seq === b.seq && a.epoch === b.epoch && a.check === b.check;
}

/** The pages that answer pulls from a cursor onwards: a run of pages each starting at the last's end. */
function chainFrom(pages: readonly PageAt[], cursor: bigint): PageAt[] {
  const first = pages.findIndex((at) => at.page.start.seq === cursor && at.page.entries.length > 0);
  return first < 0 ? [] : pages.slice(first);
}

// Reading true state.

/** Each file's latest revision in the true store. */
function latestRevisions(truth: TrueState): TrueRevision[] {
  const latest = new Map<string, TrueRevision>();
  for (const revision of truth.server.revisions) {
    const known = latest.get(revision.file);
    if (known === undefined || revision.ordinal > known.ordinal)
      latest.set(revision.file, revision);
  }
  return [...latest.values()];
}

/** The device holds exactly the server's live files, each with its current content. */
function holdsServerState(truth: TrueState, device: DeviceId): boolean {
  const live = latestRevisions(truth).filter((revision) => revision.state === "live");
  const local = truth.devices.find((candidate) => candidate.device === device);
  if (local === undefined || local.files.length !== live.length) return false;
  return live.every((revision) =>
    local.files.some(
      (file) => file.path === revision.path && file.contentHash === revision.contentHash,
    ),
  );
}

function deviceOf(truth: TrueState, device: DeviceId): TrueState["devices"][number] | undefined {
  return truth.devices.find((candidate) => candidate.device === device);
}

// Building the journal.

function notePath(folder: string, index: number): string {
  return `${folder}/${String(index).padStart(3, "0")}.md`;
}

function noteContent(folder: string, index: number): string {
  return `${folder} note ${index}`;
}

/** A creates `count` files in `folder`, one entry each, and the run settles. */
function createNotes(world: World, folder: string, count: number): void {
  for (let index = 1; index <= count; index++) {
    world.deviceA.create(notePath(folder, index), noteContent(folder, index));
  }
  world.settle();
}

/** B is down while A creates `count` files, so B's cursor stays at 100. */
function entriesWhileBIsDown(world: World, count: number): void {
  world.deviceB.crash();
  createNotes(world, "new", count);
  world.expect.head().toBe(100n + BigInt(count));
}

// T117: ordered pages, resume, and duplicate and out-of-place pages.

scenario(
  "SP-041",
  "B receives 101 to 105 in increasing order and its cursor ends at 105",
  (world) => {
    entriesWhileBIsDown(world, 5);
    world.expect.cursor("B").toBe(100n);
    const from = world.run.wire.length;
    world.deviceB.restart();
    world.settle();

    world.expect.wire("B pulled from its cursor at 100", (wire) =>
      pullsSent(wire, "B", from).some((pull) => pull.request.cursor?.seq === 100n),
    );
    world.expect.wire("B received 101 to 105 once each, in increasing sequence order", (wire) => {
      const seqs = pagesArrived(wire, "B", from).flatMap((at) =>
        at.page.entries.map((entry) => entry.seq),
      );
      return seqs.join(",") === "101,102,103,104,105";
    });
    world.expect.cursor("B").toBe(105n);
    world.expect.that("B holds every new file with its content", (truth) =>
      holdsServerState(truth, "B"),
    );
  },
);

scenario(
  "SP-042",
  "250 new entries arrive on 3 chained pages, each entry exactly once",
  (world) => {
    entriesWhileBIsDown(world, 250);
    const from = world.run.wire.length;
    world.deviceB.restart();
    world.settle();

    world.expect.wire("B received 3 pages, each starting at the previous page's end", (wire) => {
      const pages = chainFrom(pagesArrived(wire, "B", from), 100n);
      if (pages.length !== 3) return false;
      return pages.every((at, index) => {
        const before = pages[index - 1];
        return before === undefined || samePosition(at.page.start, before.page.end);
      });
    });
    world.expect.wire("every entry from 101 to 350 arrived exactly once", (wire) => {
      const seqs = chainFrom(pagesArrived(wire, "B", from), 100n).flatMap((at) =>
        at.page.entries.map((entry) => entry.seq),
      );
      return seqs.length === 250 && seqs.every((seq, index) => seq === 101n + BigInt(index));
    });
    world.expect.wire("only the last page says no more remain", (wire) => {
      const pages = chainFrom(pagesArrived(wire, "B", from), 100n);
      return pages.map((at) => at.page.more).join(",") === "true,true,false";
    });
    world.expect.cursor("B").toBe(350n);
  },
);

scenario("SP-043", "after a drop during page 2, B resumes from the end of page 1", (world) => {
  entriesWhileBIsDown(world, 250);
  const from = world.run.wire.length;
  // Page 2 is lost on its way to B: the connection drops during it.
  world.network.fault(
    { channel: "response", from: "server", to: "B", kind: "pull-page", nth: 2 },
    { kind: "drop" },
  );
  world.deviceB.restart();
  world.settleUntil(responseSent("B", "pull-page", 2));
  // Page 1 is fully applied: its end is B's saved cursor when the lost page 2 is sent.
  world.expect.cursor("B").toBe(200n);
  const reconnect = world.run.wire.length;
  world.deviceB.resumeSync();
  world.settle();

  world.expect.wire("page 1 arrived and page 2 never did", (wire) => {
    const pages = pagesArrived(wire, "B", from).filter((at) => at.page.entries.length > 0);
    return pages[0]?.page.start.seq === 100n && pages[0]?.page.end.seq === 200n;
  });
  world.expect.wire("B's first pull after reconnecting names the end of page 1", (wire) => {
    const first = pullsSent(wire, "B", reconnect)[0];
    return first?.request.cursor?.seq === 200n;
  });
  world.expect.wire("no pull of B after page 1 went back to 100", (wire) => {
    const page1 = pagesArrived(wire, "B", from)[0];
    return (
      page1 !== undefined &&
      pullsSent(wire, "B", page1.index).every((pull) => (pull.request.cursor?.seq ?? 0n) >= 200n)
    );
  });
  world.expect.cursor("B").toBe(350n);
  world.expect.that("B ends with the state of an uninterrupted pull", (truth) =>
    holdsServerState(truth, "B"),
  );
});

scenario(
  "SP-044",
  "re-applying 4 entries after a crash before the cursor changes nothing",
  (world) => {
    entriesWhileBIsDown(world, 10);
    // B crashes as it begins writing the fifth entry's file: 4 of the 10 are applied.
    world.deviceB.crashAt("P1-between-entries", {
      at: { phase: "effect-emitted", kind: "vault-apply", occurrence: 5 },
    });
    world.deviceB.restart();
    world.settleUntil(deviceCrashed("B"));
    world.expect.crashReached("P1-between-entries");
    world.expect.cursor("B").toBe(100n);
    const applied = [1, 2, 3, 4].map((index) => notePath("new", index));
    for (const [offset, path] of applied.entries()) {
      world.expect.deviceFile("B", path).toHold(noteContent("new", offset + 1));
    }
    world.expect.deviceFile("B", notePath("new", 5)).toBeAbsent();
    const before = deviceOf(world.truth(), "B");
    const restart = world.run.wire.length;
    world.deviceB.restart();
    world.settle();

    world.expect.wire("B pulled the same page again, from 100", (wire) => {
      const first = pullsSent(wire, "B", restart)[0];
      return first?.request.cursor?.seq === 100n;
    });
    // Content downloaded before the crash is staged, so each of the 10 files is fetched once in all.
    world.expect.wire(
      "B fetched no content again for the 4 entries it had applied",
      (wire) => downloadsSent(wire, "B") === 10,
    );
    world.expect.that("the 4 applied files are unchanged and B recorded nothing", (truth) => {
      const after = deviceOf(truth, "B");
      return (
        before !== undefined &&
        after !== undefined &&
        after.queue.length === 0 &&
        applied.every((path) => {
          const was = before.files.find((file) => file.path === path);
          const now = after.files.find((file) => file.path === path);
          return was !== undefined && now?.contentHash === was.contentHash;
        })
      );
    });
    world.expect.cursor("B").toBe(110n);
    world.expect.that("B ends with the state of an uninterrupted pull", (truth) =>
      holdsServerState(truth, "B"),
    );
  },
);

scenario("SP-045", "a page starting at 100 after B applied up to 110 is discarded", (world) => {
  entriesWhileBIsDown(world, 10);
  const from = world.run.wire.length;
  world.deviceB.restart();
  world.settle();
  world.expect.cursor("B").toBe(110n);
  const page1 = chainFrom(pagesArrived(world.run.wire, "B", from), 100n)[0]?.page;
  world.expect.that("B applied a page from 100 to 110", () => page1?.end.seq === 110n);
  // The page answering B's next pull arrives as a copy of page 1 would: starting at 100.
  world.network.fault(
    { channel: "response", from: "server", to: "B", kind: "pull-page" },
    {
      kind: "rewrite",
      set: [
        { path: ["start", "seq"], value: "100" },
        { path: ["start", "check"], value: String(page1?.start.check) },
        { path: ["start", "tag"], value: String(page1?.start.tag) },
      ],
    },
  );
  world.deviceA.create("new/late.md", "a late note");
  world.settleUntil(responseArrived("B", "pull-page"));
  world.settleUntil(requestSent("A", "pull"));
  const late = (pagesArrived(world.run.wire, "B", from).at(-1)?.index ?? 0) + 1;

  world.expect.wire("the page B received started at 100, below its cursor", (wire) => {
    const last = pagesArrived(wire, "B", from).at(-1);
    return last?.page.start.seq === 100n && last.page.entries.some((e) => e.seq === 111n);
  });
  world.expect.cursor("B").toBe(110n);
  world.expect.deviceFile("B", "new/late.md").toBeAbsent();
  world.settle();
  world.expect.wire("B later pulled from its own cursor at 110", (wire) =>
    pullsSent(wire, "B", late).some((pull) => pull.request.cursor?.seq === 110n),
  );
  world.expect.cursor("B").toBe(111n);
  world.expect.deviceFile("B", "new/late.md").toHold("a late note");
});

scenario("SP-046", "a page starting at 110 while B's cursor is 100 is discarded", (world) => {
  entriesWhileBIsDown(world, 10);
  world.network.fault(
    { channel: "response", from: "server", to: "B", kind: "pull-page" },
    { kind: "rewrite", set: [{ path: ["start", "seq"], value: "110" }] },
  );
  const from = world.run.wire.length;
  world.deviceB.restart();
  world.settleUntil(responseArrived("B", "pull-page"));
  world.settleUntil(requestSent("A", "pull"));

  world.expect.wire(
    "the page B received started at 110",
    (wire) => pagesArrived(wire, "B", from)[0]?.page.start.seq === 110n,
  );
  world.expect.cursor("B").toBe(100n);
  world.expect.deviceFile("B", notePath("new", 1)).toBeAbsent();
  world.settle();
  world.expect.cursor("B").toBe(110n);
});

// T118: failed downloads, quarantine and the device's own entries.

scenario(
  "SP-047",
  "content that fails 3 times, then the current revision, blocks and passes",
  (world) => {
    // Every download answered to B carries bytes of C2's length that are not C2: three attempts at
    // the named content, then one at F's current revision.
    const corrupt = Buffer.from("content tw0", "utf8").toString("base64");
    for (const nth of [1, 2, 3, 4]) {
      world.network.fault(
        { channel: "transfer-response", from: "server", to: "B", kind: "download", nth },
        { kind: "rewrite", set: [{ path: ["bytes"], value: corrupt }] },
      );
    }
    world.deviceA.edit(F, C2);
    world.settleUntil(responseSent("B", "download", 4));
    // Less than the retry delay, so B has only finished with the entry.
    world.advance(5_000);

    world.expect.wire(
      "B asked 3 times for C2's revision, then once for F's current revision",
      (wire) => {
        const sources = wire.flatMap((record) =>
          record.event === "response-sent" &&
          record.device === "B" &&
          record.response.kind === "download"
            ? [
                "current" in record.response && record.response.current !== undefined
                  ? "current"
                  : "named",
              ]
            : [],
        );
        return sources.join(",") === "named,named,named,current";
      },
    );
    world.expect.deviceFile("B", F).toHold(C1);
    world.expect.that("B recorded a blocked item for F", (truth) =>
      (deviceOf(truth, "B")?.items ?? []).some(
        (item) => item.kind === "blocked" && item.file === BASELINE_FILE,
      ),
    );
    world.expect.userNotified("B", "blocked-item");
    world.expect.cursor("B").toBe(101n);
    // FR-049: on a later sync the current revision is fetched, and the blocked item clears.
    world.deviceB.resumeSync();
    world.settle();
    world.expect.deviceFile("B", F).toHold(C2);
  },
);

scenario(
  "SP-052",
  "a path A cannot represent is quarantined, passed, and never deleted",
  (world) => {
    const odd = "odd/x.md";
    const content = "a note A cannot hold";
    world.deviceA.crash();
    world.deviceA.unrepresentable([odd]);
    world.deviceA.restart();
    world.deviceB.create(odd, content);
    world.settleUntil(journalHeadReached(101n));
    const from = world.run.wire.length;
    world.settle();

    world.expect.wire("A pulled entry 101", (wire) =>
      pagesArrived(wire, "A", from).some((at) => at.page.entries.some((e) => e.seq === 101n)),
    );
    world.expect.that("A recorded a quarantine for the file at that path", (truth) =>
      (deviceOf(truth, "A")?.items ?? []).some(
        (item) => item.kind === "quarantine" && item.path === odd,
      ),
    );
    world.expect.cursor("A").toBe(101n);
    world.expect.deviceFile("A", odd).toBeAbsent();
    world.expect.that("A sent no operation, so no delete", (_truth, ledger) =>
      ledger.log.sent.every((sent) => sent.device !== "A"),
    );
    world.expect.serverFile(odd).toHold(content);
    world.expect.journal().toHaveLength(2);
  },
);

scenario("SP-053", "A's own acknowledged entry at 101 is not rewritten or recorded", (world) => {
  world.deviceA.edit(F, C2);
  world.settleUntil(journalHeadReached(101n));
  const from = world.run.wire.length;
  world.settle();

  world.expect.acknowledged("O1");
  world.expect.wire("A pulled entry 101", (wire) =>
    pagesArrived(wire, "A", from).some((at) => at.page.entries.some((e) => e.seq === 101n)),
  );
  world.expect.cursor("A").toBe(101n);
  world.expect.wire("A downloaded nothing", (wire) => downloadsSent(wire, "A") === 0);
  world.expect.deviceFile("A", F).toHold(C2);
  world.expect.queue("A").toHaveLength(0);
  world.expect.that(
    "A sent no operation after O1",
    (_truth, ledger) => ledger.log.sent.length === 1,
  );
});

// T137: pulls over local edits.

const C4 = "content four, merged";

/** A merge of F the merge doubles are scripted to return. */
function scriptedMerge(merge: {
  readonly base: string;
  readonly device: string;
  readonly server: string;
  readonly merged: string;
}): NonNullable<MergeScript["merges"]>[number] {
  return {
    input: {
      path: F as VaultPath,
      base: utf8Encode(merge.base),
      device: utf8Encode(merge.device),
      server: utf8Encode(merge.server),
    },
    result: { kind: "merged", content: utf8Encode(merge.merged) },
  };
}

/** A's queued operations, by ID, as its store really holds them. */
function queuedOn(truth: TrueState, device: DeviceId): string[] {
  return (deviceOf(truth, device)?.queue ?? []).map((item) => item.operationId as string);
}

/** A queued operation on the device holds this content. */
function queuedHolding(truth: TrueState, device: DeviceId, content: string): boolean {
  const hash = contentHash(content);
  return (deviceOf(truth, device)?.queue ?? []).some((item) => item.contentHash === hash);
}

/**
 * A's edit of F to C2 is queued while A's pull is held on the network and B changes F, so the
 * pull reaches the server after B's change commits at 101 and brings it back to A while the edit
 * is still unsent. Returns once A has applied that page, with the ID of A's queued edit, O1.
 */
function editQueuedAcrossPull(world: World, change: () => void): string | undefined {
  world.network.fault(
    { channel: "request", from: "A", to: "server", kind: "pull" },
    { kind: "delay", byMs: 3_000 },
  );
  world.deviceA.resumeSync();
  change();
  world.deviceA.edit(F, C2);
  world.settleUntil(responseArrived("A", "pull-page"));
  const o1 = queuedOn(world.truth(), "A")[0];
  // A has applied the page once it asks for the next one.
  world.settleUntil(requestSent("A", "pull"));
  return o1;
}

/** A's sent operations, once each, in the order first sent. */
function sentByA(world: World): {
  readonly operationId: string;
  readonly contentHash: string | null;
  readonly base: string | null;
}[] {
  const seen = new Set<string>();
  return world.run.ledger.log.sent.filter((sent) => {
    if (sent.device !== "A" || seen.has(sent.operationId)) return false;
    seen.add(sent.operationId);
    return true;
  });
}

scenario(
  "SP-048",
  "pulling B's R2 over A's queued edit keeps C2 and O1 and marks F for its current revision",
  (world) => {
    const o1 = editQueuedAcrossPull(world, () => world.deviceB.edit(F, C3));

    world.expect.wire("A pulled entry 101, B's commit of C3", (wire) =>
      pagesArrived(wire, "A").some((at) =>
        at.page.entries.some(
          (entry) =>
            entry.seq === 101n &&
            entry.revisions.some((revision) => revision.hash === contentHash(C3)),
        ),
      ),
    );
    world.expect.deviceFile("A", F).toHold(C2);
    world.expect.that(
      "O1 holding C2 stays queued on A",
      (truth) =>
        o1 !== undefined && queuedOn(truth, "A").includes(o1) && queuedHolding(truth, "A", C2),
    );
    world.expect.cursor("A").toBe(101n);
    world.expect.that(
      "F is marked as needing the server's current revision",
      () => world.run.bindingOf("A", BASELINE_FILE)?.needsCurrent === true,
    );
    world.settle();
    world.expect.that("C2 is kept on the server", (truth) =>
      truth.server.revisions.some((revision) => revision.contentHash === contentHash(C2)),
    );
  },
);

scenario(
  "SP-049",
  "after A passed R2 and the user reverted to C1, both edits resolve and A fetches F's current revision",
  (world) => {
    editQueuedAcrossPull(world, () => world.deviceB.edit(F, C3));
    world.expect.cursor("A").toBe(101n);
    world.expect.deviceFile("A", F).toHold(C2);
    // The user reverts the local file. FR-143 keeps the first edit queued, so the revert is a second edit.
    world.deviceA.edit(F, C1);
    const from = world.run.wire.length;
    world.settle();

    const current = latestRevisions(world.truth()).find(
      (revision) => revision.file === BASELINE_FILE,
    );
    world.expect.that(
      "F's current revision holds C3",
      () => current?.contentHash === contentHash(C3),
    );
    world.expect.wire(
      "the last content A read after the revert is F's current revision's",
      (wire) => {
        const reads = wire.filter(
          (record, index) =>
            index >= from &&
            record.event === "response-sent" &&
            record.device === "A" &&
            record.response.kind === "download",
        );
        const last = reads.at(-1);
        return (
          last?.event === "response-sent" &&
          last.response.kind === "download" &&
          last.response.hash === current?.contentHash
        );
      },
    );
    world.expect.deviceFile("A", F).toHold(C3);
    world.expect.queue("A").toHaveLength(0);
    world.expect.serverFile(F).toHold(C3);
  },
  // Both edits come back stale, and their merges carry the revert through: C2 merged with B's C3
  // gives C4, and the revert to C1 merged against C4 gives back C3.
  {
    world: {
      merge: {
        merges: [
          scriptedMerge({ base: C1, device: C2, server: C3, merged: C4 }),
          scriptedMerge({ base: C2, device: C1, server: C4, merged: C3 }),
        ],
      },
    },
  },
);

scenario(
  "SP-050",
  "a local change with nothing queued is recorded as an edit before a pull of F applies",
  (world) => {
    // The local file changes with no vault event, so A records nothing until it reads the file.
    world.deviceA.changeUnseen(F, C2);
    world.expect.queue("A").toHaveLength(0);
    world.deviceB.edit(F, C3);
    world.settleUntil(requestSent("A", "push"));

    world.expect.wire("A pulled entry 101 changing F", (wire) =>
      pagesArrived(wire, "A").some((at) => at.page.entries.some((entry) => entry.seq === 101n)),
    );
    world.expect.cursor("A").toBe(101n);
    world.expect.deviceFile("A", F).toHold(C2);
    world.expect.that("A queued C2 as an edit", (truth) => queuedHolding(truth, "A", C2));
    world.expect.that("the edit is based on R1, so it was recorded before 101 applied", () => {
      const edit = sentByA(world).find((sent) => sent.contentHash === contentHash(C2));
      return edit !== undefined && edit.base === world.baseline?.revision;
    });
    world.settle();
    world.expect.that("C2 is kept on the server", (truth) =>
      truth.server.revisions.some((revision) => revision.contentHash === contentHash(C2)),
    );
  },
);

scenario(
  "SP-051",
  "pulling B's delete of F over A's queued edit keeps the local file and O1",
  (world) => {
    const o1 = editQueuedAcrossPull(world, () => world.deviceB.remove(F));

    world.expect.wire("A pulled entry 101, B's delete of F", (wire) =>
      pagesArrived(wire, "A").some((at) =>
        at.page.entries.some((entry) => entry.seq === 101n && entry.kind === "delete"),
      ),
    );
    world.expect.cursor("A").toBe(101n);
    world.expect.deviceFile("A", F).toHold(C2);
    world.expect.that(
      "O1 holding C2 stays queued on A",
      (truth) =>
        o1 !== undefined && queuedOn(truth, "A").includes(o1) && queuedHolding(truth, "A", C2),
    );
    world.settle();
    world.expect.serverFile(F).toHold(C2);
  },
);

// SP-058: the remaining count on the first page.

const REMAINING = 8_312;

scenario("SP-058", "the first page states that 8,312 entries remained before it", (world) => {
  world.deviceB.crash();
  const baseline = world.baseline;
  if (baseline === null) throw new Error("SP-058 starts from the baseline");
  const seeded = seedEditsOfF(world.run, baseline, REMAINING);
  world.expect.head().toBe(100n + BigInt(REMAINING));
  world.expect.cursor("B").toBe(100n);
  const from = world.run.wire.length;
  world.deviceB.restart();
  world.settleUntil(responseArrived("B", "pull-page"));

  world.expect.wire(
    "B's first page starts at its cursor and states 8,312 entries remained",
    (wire) => {
      const first = pagesArrived(wire, "B", from)[0]?.page;
      return (
        first !== undefined &&
        first.start.seq === 100n &&
        first.entries.length > 0 &&
        first.more &&
        first.remainingBeforePage === REMAINING
      );
    },
  );
  world.settle();
  world.expect.wire("each later page states what remained after the pages before it", (wire) => {
    const pages = chainFrom(pagesArrived(wire, "B", from), 100n);
    let remaining = REMAINING;
    for (const at of pages) {
      if (at.page.remainingBeforePage !== remaining) return false;
      remaining -= at.page.entries.length;
    }
    return pages.length > 1 && remaining === 0;
  });
  world.expect.cursor("B").toBe(seeded.head);
  world.expect.deviceFile("B", F).toHold(C1);
});

// T119: folder-move paging.

const MEMBERS = 500;

/** 500 files in `src`, applied on both devices, then A moves the folder in one entry. */
function folderOf500(world: World): bigint {
  createNotes(world, "src", MEMBERS);
  const before = world.run.head() as bigint;
  world.expect.cursor("B").toBe(before);
  return before;
}

scenario(
  "SP-054",
  "a 500-member folder move spans pages and B's cursor passes it once",
  (world) => {
    const before = folderOf500(world);
    const move = before + 1n;
    const from = world.run.wire.length;
    world.deviceA.moveFolder("src", "dst");
    world.settleUntil(journalHeadReached(move));
    // B's cursor is read as each page arrives, before B handles it, so the reading at a page is what
    // B saved after every page before it. Sampling runs until no page arrives, never stopping early.
    const samples: { readonly page: PullPage; readonly cursor: bigint | null }[] = [];
    for (let page = 0; page < 20; page++) {
      const seen = pagesArrived(world.run.wire, "B", from).length;
      world.settleUntil(responseArrived("B", "pull-page"));
      const arrived = pagesArrived(world.run.wire, "B", from);
      const last = arrived.at(-1);
      if (arrived.length === seen || last === undefined) break;
      samples.push({ page: last.page, cursor: world.run.cursorOf("B") as bigint | null });
    }
    world.settle();
    const movePages = samples.filter((sample) =>
      sample.page.entries.some((entry) => entry.seq === move),
    );

    const pages = (wire: readonly WireRecord[]) =>
      pagesArrived(wire, "B", from).filter((at) =>
        at.page.entries.some((entry) => entry.seq === move),
      );
    world.expect.wire("B received the members across continuation pages", (wire) => {
      const members = pages(wire).flatMap((at) =>
        at.page.entries.filter((entry) => entry.seq === move).flatMap((entry) => entry.members),
      );
      return pages(wire).length >= 5 && members.length === MEMBERS;
    });
    world.expect.wire("no page offers a cursor inside the move", (wire) =>
      pages(wire).every((at) =>
        at.page.continuation === null
          ? at.page.end.seq >= move
          : samePosition(at.page.end, at.page.start) && at.page.end.seq < move,
      ),
    );
    // Every page of the move was sampled, and when each arrived, the last one included, B's cursor
    // was still before the move: a cursor saved at the move after any member page but the last fails.
    world.expect.wire(
      "B's cursor stayed before the move until its last page",
      (wire) =>
        movePages.length >= 5 &&
        movePages.length === pages(wire).length &&
        movePages.every((sample) => sample.cursor !== null && sample.cursor < move),
    );
    world.expect.cursor("B").toBe(move);
    world.expect.that(
      "B holds all 500 files at their new paths",
      (truth) =>
        holdsServerState(truth, "B") &&
        (deviceOf(truth, "B")?.files ?? []).filter((file) => file.path.startsWith("dst/"))
          .length === MEMBERS,
    );
  },
);

scenario("SP-055", "after a crash 200 members in, B pulls again from before the move", (world) => {
  const before = folderOf500(world);
  const move = before + 1n;
  world.deviceB.crashAt("P4-between-members", {
    at: { phase: "effect-emitted", kind: "vault-apply", occurrence: 201 },
  });
  world.deviceA.moveFolder("src", "dst");
  world.settleUntil(deviceCrashed("B"));
  world.expect.crashReached("P4-between-members");
  world.expect.cursor("B").toBe(before);
  world.expect.that("B had moved 200 of the 500 members", (truth) => {
    const files = deviceOf(truth, "B")?.files ?? [];
    return files.filter((file) => file.path.startsWith("dst/")).length === 200;
  });
  const restart = world.run.wire.length;
  world.deviceB.restart();
  world.settle();

  world.expect.wire("B pulled again from its cursor before the move", (wire) => {
    const first = pullsSent(wire, "B", restart)[0];
    return first?.request.cursor?.seq === before && (first.request.memberOffset ?? 0) === 0;
  });
  world.expect.cursor("B").toBe(move);
  world.expect.that("B holds all 500 files at their new paths, each once", (truth) => {
    const files = deviceOf(truth, "B")?.files ?? [];
    return (
      holdsServerState(truth, "B") &&
      files.filter((file) => file.path.startsWith("dst/")).length === MEMBERS &&
      files.every((file) => !file.path.startsWith("src/"))
    );
  });
  world.expect.queue("B").toHaveLength(0);
});

// T119: compaction.

scenario("SP-056", "after compaction removed the edit at 101, B still gets F's delete", (world) => {
  world.deviceB.crash();
  world.deviceA.edit(F, C2);
  world.settle();
  world.deviceA.remove(F);
  world.settle();
  world.expect.head().toBe(102n);
  world.expect.that("F was edited at 101 and deleted at 102", (truth) => {
    const kinds = truth.server.journal.map((entry) => `${entry.seq}:${entry.kind}`);
    return kinds.includes("101:edit") && kinds.includes("102:delete");
  });

  world.server.runRetention(100n);
  world.expect.that("compaction removed entry 101 and kept the delete at 102", (truth) => {
    const seqs = truth.server.journal.map((entry): bigint => entry.seq);
    return !seqs.includes(101n) && seqs.includes(102n);
  });
  world.expect.that("the compaction was F's superseded edit, which FR-012 allows", (_, ledger) =>
    ledger.log.compactions.some((compaction) => compaction.seq === 101n && compaction.lawful),
  );
  world.expect.cursor("B").toBe(100n);
  world.expect.that("B's cursor is at or above the retention floor", (_, ledger) => {
    const floor = ledger.log.retentionFloors.at(-1)?.floor;
    return floor !== undefined && floor <= 100n;
  });
  const from = world.run.wire.length;
  world.deviceB.restart();
  world.settle();

  world.expect.wire("B pulled from 100 and received F's delete at 102, never 101", (wire) => {
    const pulled = pullsSent(wire, "B", from).some((pull) => pull.request.cursor?.seq === 100n);
    const entries = pagesArrived(wire, "B", from).flatMap((at) => at.page.entries);
    const deleted = entries.some(
      (entry) =>
        entry.seq === 102n &&
        entry.kind === "delete" &&
        entry.revisions.some((revision) => revision.path === F && revision.state === "deleted"),
    );
    return pulled && deleted && !entries.some((entry) => entry.seq === 101n);
  });
  world.expect.deviceFile("B", F).toBeAbsent();
  world.expect.cursor("B").toBe(102n);
  world.expect.serverFile(F).toBeAbsent();
  world.expect.queue("B").toHaveLength(0);
});

// T164: a cursor below the retention floor.

scenario(
  "SP-057",
  "a pull from 100 under a floor of 200 is cursor-expired and B reconciles",
  (world) => {
    world.deviceB.crash();
    const baseline = world.baseline;
    if (baseline === null) throw new Error("SP-057 starts from the baseline");
    const seeded = seedEditsOfF(world.run, baseline, 100);
    world.expect.head().toBe(200n);
    world.server.runRetention(200n);
    world.expect.that("the retention floor is 200", (_, ledger) =>
      ledger.log.retentionFloors.some((floor) => floor.floor === 200n),
    );
    world.expect.cursor("B").toBe(100n);
    const from = world.run.wire.length;
    world.deviceB.restart();
    world.settle();

    const firstPull = (wire: readonly WireRecord[]) => pullsSent(wire, "B", from)[0];
    world.expect.wire("B pulled from its cursor at 100", (wire) => {
      return firstPull(wire)?.request.cursor?.seq === 100n;
    });
    world.expect.wire(
      "the pull was rejected with cursor-expired and returned no entries",
      (wire) => {
        const pull = firstPull(wire);
        if (pull === undefined) return false;
        const answers = wire.filter(
          (record, index): record is Arrived =>
            index > pull.index &&
            record.event === "response-arrived" &&
            record.device === "B" &&
            (record.response as { requestCounter?: unknown }).requestCounter ===
              pull.request.nonce.counter,
        );
        return (
          answers.length > 0 &&
          answers.every(
            (record) =>
              record.response.kind === "rejection" &&
              (record.response as { code?: string }).code === "cursor-expired",
          )
        );
      },
    );
    world.expect.wire("B received no entries before it began a cold-start reconcile", (wire) => {
      const pull = firstPull(wire);
      const begun = wire.findIndex(
        (record, index) =>
          index > (pull?.index ?? wire.length) &&
          record.event === "request-sent" &&
          record.device === "B" &&
          record.request.kind === "cold-start-begin",
      );
      return (
        pull !== undefined &&
        begun > pull.index &&
        pagesArrived(wire, "B", from)
          .filter((at) => at.index < begun)
          .every((at) => at.page.entries.length === 0)
      );
    });
    world.expect.deviceFile("B", F).toHold(C1);
    world.expect.cursor("B").toBe(seeded.head);
    world.expect.queue("B").toHaveLength(0);
  },
);

// T119: pull triggers.

/** FR-057's periodic pull: every 270 s of active time, inside the spec's five minutes. */
const PULL_INTERVAL_MS = 270_000;

scenario("SP-060", "with no hint, A pulls in each of the 5 cases", (world) => {
  world.deviceA.hintChannel("down");
  world.deviceB.hintChannel("down");
  // Each trigger is judged on the first pull A sent after it and before the next action. Settling
  // can let time run (B, never hinted, waits for its own periodic pull), so that pull must also
  // come before the periodic timer could fire: the timer restarts at every pull A sends (FR-057),
  // so a pull sent less than an interval after A's pull before it is not the periodic one.
  const pulledFor = (from: number, to: number): boolean => {
    const wire = world.run.wire;
    const pulls = pullsSent(wire.slice(0, to), "A");
    const first = pulls.findIndex((pull) => pull.index >= from);
    if (first < 0) return false;
    const previous = pulls[first - 1];
    const sentAt = (wire[(pulls[first] as PullAt).index] as WireRecord).at;
    return (
      previous === undefined || sentAt - (wire[previous.index] as WireRecord).at < PULL_INTERVAL_MS
    );
  };

  const start = world.run.wire.length;
  world.deviceA.crash();
  world.deviceA.restart();
  world.settle();
  const network = world.run.wire.length;
  // Known deviation: the World cannot take a device's network down, so this trigger is issued to a
  // device that never lost it. It still proves the trigger, since the pull lands in its own window.
  world.deviceA.appState("network-regained");
  world.settle();
  const returned = world.run.wire.length;
  world.deviceA.appState("returned-to-app");
  world.settle();
  const push = world.run.wire.length;
  world.deviceA.edit(F, C2);
  world.settle();
  const quiet = world.run.wire.length;
  const lastResult = world.run.wire.findLastIndex(
    (record) =>
      record.event === "response-arrived" &&
      record.device === "A" &&
      record.response.kind === "push-result",
  );
  // All four judged now, before the advance below lets the periodic pull run.
  const onStart = pulledFor(start, network);
  const onNetwork = pulledFor(network, returned);
  const onReturn = pulledFor(returned, push);
  const afterPush = lastResult >= push && pulledFor(lastResult, quiet);

  world.advance(300_000);
  const periodic = pullsSent(world.run.wire, "A", quiet).length;

  world.expect.that("A pulled on start", () => onStart);
  world.expect.that("A pulled on regaining the network", () => onNetwork);
  world.expect.that("A pulled on returning to the app", () => onReturn);
  world.expect.that("A pulled after finishing its push", () => afterPush);
  world.expect.that("A pulled within 5 minutes of active time", () => periodic >= 1);
  world.expect.serverFile(F).toHold(C2);
});
