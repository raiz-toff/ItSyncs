/**
 * The shared `LocalVault` kit (table-h-interfaces section 10) over the real adapter and the fake
 * Obsidian: run T2 of the plan's section 7.2.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type ContentHash, sha256ContentHash, type VaultEvent } from "@obsidockd/protocol";
import {
  createHarness,
  failedKitCases,
  type LocalVaultSubject,
  runLocalVaultConformance,
} from "@obsidockd/protocol/testing";
import { DEFAULT_ASSUMPTIONS, type ObsidianAssumptions } from "#src/assumptions.js";
import type { FakeVaultBehaviour } from "#src/testing/index.js";
import {
  FakeClock,
  FakeVaultIo,
  NfcPathPolicy,
  RecordingLog,
  RecordingNotices,
} from "#src/testing/index.js";
import { VaultAdapter } from "#src/vault/adapter.js";
import { Intake } from "#src/vault/intake.js";
import { idle } from "./support.js";

interface AdapterSubject extends LocalVaultSubject {
  readonly io: FakeVaultIo;
  readonly staged: Map<ContentHash, Uint8Array>;
  readonly adapter: VaultAdapter;
}

interface KitOptions {
  readonly assumptions?: Partial<ObsidianAssumptions>;
  readonly behaviour?: Partial<FakeVaultBehaviour>;
}

function subjectOver(
  io: FakeVaultIo,
  staged: Map<ContentHash, Uint8Array>,
  options: KitOptions,
): AdapterSubject {
  const { clock } = io;
  const paths = new NfcPathPolicy();
  const log = new RecordingLog();
  const assumptions = { ...DEFAULT_ASSUMPTIONS, ...options.assumptions };
  const adapter = new VaultAdapter({
    io,
    paths,
    clock,
    log,
    notices: new RecordingNotices(),
    assumptions,
    hasher: { hash: async (bytes) => sha256ContentHash(bytes) },
  });
  let events: VaultEvent[] = [];
  const intake = new Intake({
    io,
    adapter,
    paths,
    clock,
    log,
    assumptions,
    deliver: (event) => events.push(event),
    scanWanted: () => {},
  });
  adapter.beginStart((hash) => staged.get(hash) ?? null);
  intake.subscribe();
  intake.begin();
  /** A call of a dead app never returns. The kit needs to see that it did not. */
  const orDead = <T>(work: Promise<T>): Promise<T> =>
    Promise.race([
      work,
      io.died.then((): never => {
        throw new Error("the app died");
      }),
    ]);
  return {
    io,
    staged,
    adapter,
    vault: {
      read: (path) => adapter.read(path),
      hash: (path) => adapter.hash(path),
      list: () => adapter.list(),
      applyIntent: async (intent) => {
        try {
          return await orDead(adapter.applyIntent(intent));
        } finally {
          io.noCrash();
        }
      },
    },
    stage: (content) => {
      const hash = sha256ContentHash(content);
      staged.set(hash, Uint8Array.from(content));
      return hash;
    },
    userSave: (at, content) => io.userSave(at, content),
    userDelete: (at) => io.userDelete(at),
    userRename: (from, to) => io.userRename(from, to),
    evict: (at) => io.evict(at),
    holdEchoes: () => io.holdEchoes(),
    releaseEchoes: () => io.releaseEchoes(),
    loseEchoes: (at) => io.loseEchoes(at),
    settle: async () => {
      await clock.run(50);
      await intake.settled();
    },
    takeEvents: () => {
      const taken = events;
      events = [];
      return taken;
    },
    crashInsideNextIntent: (writes) => io.crashAt(writes),
    temporaryContents: () =>
      io
        .hiddenFiles()
        .filter((file) => !file.path.endsWith(".json"))
        .map((file) => file.bytes),
  };
}

function harnessWith(options: KitOptions) {
  return createHarness<AdapterSubject>({
    make: () =>
      subjectOver(new FakeVaultIo(new FakeClock(idle), options.behaviour), new Map(), options),
    reopen: async (subject) => {
      const next = subjectOver(subject.io.reopen(), subject.staged, options);
      // The kit's only temporary path belongs to an open folder move.
      await next.adapter.recover({
        intents: [{ steps: [{ temporaryPath: ".sync-tmp/7-0" }] } as never],
      });
      await next.settle();
      await next.takeEvents();
      return next;
    },
  });
}

const REFUSES = { assumptions: { renameRefusesExistingTarget: true } };

test("the kit passes where a rename refuses an existing target", async () => {
  const report = await runLocalVaultConformance(harnessWith(REFUSES));
  assert.ok(report.cases.length >= 35);
});

test("the kit passes with every note moved aside instead of processed", async () => {
  await runLocalVaultConformance(
    harnessWith({ assumptions: { renameRefusesExistingTarget: true, syncHashLimit: 0 } }),
  );
});

test("the kit passes with events raised before the call returns", async () => {
  await runLocalVaultConformance(
    harnessWith({ ...REFUSES, behaviour: { eventDelayMs: () => null } }),
  );
});

test("the kit passes on a disk that decomposes names and folds case", async () => {
  await runLocalVaultConformance(
    harnessWith({ ...REFUSES, behaviour: { decomposes: true, foldsCase: true } }),
  );
});

/**
 * Where a rename may replace its target (X2-C unknown), a closed file moves by a delete and a
 * create. The cases that demand one suppressed rename are the only ones that can tell.
 */
test("without X2-C only the cases about a rename event fail", async () => {
  const failed = await failedKitCases(() =>
    runLocalVaultConformance(harnessWith({ behaviour: { renameOntoExisting: "replaces" } })),
  );
  assert.deepEqual(failed, [
    "rule 7: the echo of a move is suppressed",
    "rule 7: a rename echo reaches the core when the source is occupied again",
    "rule 7: a rename echo reaches the core when the target changed",
  ]);
});
