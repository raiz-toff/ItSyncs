import { type ContentHash, type FileId, fileIdFromBytes, type VaultPath } from "../../ids.js";
import { toSafeCount } from "../../numbers.js";
import type {
  ExpectedContent,
  GroupMoveStep,
  GroupMoveStepState,
  IntentResult,
  LocalVault,
  MaybePromise,
  VaultEvent,
  VaultIntent,
} from "../../ports/index.js";
import { sha256ContentHash } from "../../sha256.js";
import { utf8Encode } from "../../text.js";
import {
  type ConformanceHarness,
  dataEqual,
  type KitReport,
  runKit,
  throwsOrRejects,
} from "./harness.js";

/**
 * The vault under test, together with the platform around it. A real adapter's harness drives its
 * platform through these hooks. The kit decides nothing from an event except what a core could see.
 */
export interface LocalVaultSubject {
  readonly vault: LocalVault;
  /** Makes bytes available to a later `write` intent. */
  stage(bytes: Uint8Array): MaybePromise<ContentHash>;
  userSave(path: VaultPath, bytes: Uint8Array): MaybePromise<void>;
  userDelete(path: VaultPath): MaybePromise<void>;
  userRename(from: VaultPath, to: VaultPath): MaybePromise<void>;
  /** The file disappears with no vault event, as with cloud eviction or unmounted storage. */
  evict(path: VaultPath): MaybePromise<void>;
  /** Holds every echo of `applyIntent` from now on, while user events keep flowing. */
  holdEchoes(): MaybePromise<void>;
  /** Stops holding, so held echoes arrive late. */
  releaseEchoes(): MaybePromise<void>;
  /** The platform never delivers the held echoes that touch this path. */
  loseEchoes(path: VaultPath): MaybePromise<void>;
  /** Delivers every event that is not held. */
  settle(): MaybePromise<void>;
  /** The events that reached the core since the last call, in order. */
  takeEvents(): MaybePromise<readonly VaultEvent[]>;
  /**
   * The next `applyIntent` crashes after this many internal writes. It throws or rejects, and the
   * kit then calls `crashAndReopen`. With more writes than the intent needs, it completes.
   */
  crashInsideNextIntent(writes: number): MaybePromise<void>;
  /** The contents of the temporary files outside the vault. */
  temporaryContents(): MaybePromise<readonly Uint8Array[]>;
}

const path = (text: string): VaultPath => text as VaultPath;
const bytes = (text: string): Uint8Array => utf8Encode(text);
const hashOf = (text: string): ContentHash => sha256ContentHash(bytes(text));

const P = path("notes/p.md");
const Q = path("notes/q.md");
const R = path("notes/r.md");
const TEMP = path(".sync-tmp/7-0");
const FILE_X: FileId = fileIdFromBytes(new Uint8Array(16).fill(1));
const FILE_Y: FileId = fileIdFromBytes(new Uint8Array(16).fill(2));

const OLD = "old content";
const WRITTEN = "written by the intent";
const SAVED = "saved by the user";

const BASE_INTENT = {
  started: true,
  awaitingCopy: false,
  waiting: false,
  steps: null,
  nextStep: toSafeCount(0),
  toPath: null,
  contentHash: null,
} as const;

let nextIntentId = 1;
const intentId = () => toSafeCount(nextIntentId++);

function writeIntent(
  at: VaultPath,
  content: string,
  expectedSource: ExpectedContent,
  toPath: VaultPath | null = null,
  expectedTarget: ExpectedContent = "absent",
): VaultIntent {
  return {
    ...BASE_INTENT,
    intentId: intentId(),
    action: "write",
    path: at,
    toPath,
    contentHash: hashOf(content),
    expectedSource,
    expectedTarget: toPath === null ? hashOf(content) : expectedTarget,
  };
}

function moveIntent(
  from: VaultPath,
  to: VaultPath,
  expectedSource: ExpectedContent,
  expectedTarget: ExpectedContent = "absent",
): VaultIntent {
  return {
    ...BASE_INTENT,
    intentId: intentId(),
    action: "move",
    path: from,
    toPath: to,
    expectedSource,
    expectedTarget,
  };
}

function removeIntent(at: VaultPath, expectedSource: ExpectedContent): VaultIntent {
  return {
    ...BASE_INTENT,
    intentId: intentId(),
    action: "remove",
    path: at,
    expectedSource,
    expectedTarget: "absent",
  };
}

function step(
  fileId: FileId,
  fromPath: VaultPath,
  toPath: VaultPath,
  content: string,
  state: GroupMoveStepState = "pending",
  temporaryPath: VaultPath | null = null,
): GroupMoveStep {
  return {
    fileId,
    fromPath,
    toPath,
    temporaryPath,
    expectedSource: hashOf(content),
    expectedTarget: "absent",
    memberIndex: toSafeCount(0),
    state,
  };
}

/** One group, addressed at the step `nextStep` names. The core applies one step per call. */
function groupIntent(id: number, steps: readonly GroupMoveStep[], nextStep: number): VaultIntent {
  const first = steps[0] as GroupMoveStep;
  return {
    ...BASE_INTENT,
    intentId: toSafeCount(id),
    action: "group-move",
    steps,
    nextStep: toSafeCount(nextStep),
    path: first.fromPath,
    toPath: first.toPath,
    expectedSource: first.expectedSource,
    expectedTarget: first.expectedTarget,
  };
}

const ALLOWED_EVENT_KEYS = ["kind", "modifiedMs", "path", "toPath"];
const touches = (event: VaultEvent, at: VaultPath): boolean =>
  event.path === at || (event.kind === "rename" && event.toPath === at);

/** Rules 3, 4, 6 and 7 of table-h-interfaces section 10. */
export function runLocalVaultConformance(
  harness: ConformanceHarness<LocalVaultSubject>,
): Promise<KitReport> {
  const { assert } = harness;

  /** A subject with `content` at `at` and no event outstanding. */
  const withFile = async (at: VaultPath, content: string): Promise<LocalVaultSubject> => {
    const subject = await harness.make();
    await seed(subject, at, content);
    return subject;
  };

  const seed = async (s: LocalVaultSubject, at: VaultPath, content: string): Promise<void> => {
    await s.userSave(at, bytes(content));
    await s.settle();
    await s.takeEvents();
  };

  const settled = async (s: LocalVaultSubject): Promise<readonly VaultEvent[]> => {
    await s.settle();
    return s.takeEvents();
  };

  const lateEchoes = async (s: LocalVaultSubject): Promise<readonly VaultEvent[]> => {
    await s.releaseEchoes();
    return settled(s);
  };

  const apply = async (s: LocalVaultSubject, intent: VaultIntent): Promise<IntentResult> => {
    if (intent.action === "write" && intent.contentHash !== null) {
      await s.stage(bytes(WRITTEN));
      await s.stage(bytes(SAVED));
      await s.stage(bytes(OLD));
    }
    return s.vault.applyIntent(intent);
  };

  const applied = async (s: LocalVaultSubject, intent: VaultIntent, label: string) => {
    const result = await apply(s, intent);
    assert.equal(result.kind, "applied", label);
  };

  const holds = async (s: LocalVaultSubject, at: VaultPath, content: string, label: string) => {
    assert.deepEqual(await s.vault.read(at), bytes(content), label);
  };

  const absent = async (s: LocalVaultSubject, at: VaultPath, label: string) => {
    assert.equal(await s.vault.read(at), null, label);
    assert.equal(await s.vault.hash(at), null, `${label} (hash)`);
  };

  const count = (events: readonly VaultEvent[], kind: VaultEvent["kind"], at: VaultPath): number =>
    events.filter((event) => event.kind === kind && event.path === at).length;

  /** A step that has moved the file at `at` to the temporary path outside the vault. */
  const movedToTemporary = async (content: string): Promise<LocalVaultSubject> => {
    const s = await withFile(P, content);
    const out = step(FILE_X, P, Q, content, "pending", TEMP);
    assert.equal((await s.vault.applyIntent(groupIntent(70, [out], 0))).kind, "applied", "to temp");
    await settled(s);
    return s;
  };

  const moveBack = (content: string): VaultIntent =>
    groupIntent(70, [step(FILE_X, P, P, content, "at-temporary", TEMP)], 0);

  return runKit(harness, "LocalVault", {
    "hash: a present file reports the hash of the bytes it holds now": async () => {
      const s = await withFile(P, OLD);
      assert.equal(await s.vault.hash(P), hashOf(OLD), "a saved file");
      await s.userSave(P, bytes(SAVED));
      await settled(s);
      assert.equal(await s.vault.hash(P), hashOf(SAVED), "a file the user changed");
      await applied(s, writeIntent(P, WRITTEN, hashOf(SAVED)), "the write applies");
      await settled(s);
      assert.equal(await s.vault.hash(P), hashOf(WRITTEN), "a file an intent wrote");
      await s.userRename(P, Q);
      await settled(s);
      assert.equal(await s.vault.hash(Q), hashOf(WRITTEN), "a renamed file at its new path");
      await absent(s, P, "the old path is empty");
      await s.userSave(R, new Uint8Array(0));
      await settled(s);
      assert.equal(await s.vault.hash(R), hashOf(""), "an empty file is present");
    },
    "rule 3: a repeated write changes nothing": async () => {
      const s = await withFile(P, OLD);
      const intent = writeIntent(P, WRITTEN, hashOf(OLD));
      await applied(s, intent, "the first write applies");
      await settled(s);
      assert.equal((await apply(s, intent)).kind, "already-applied", "the repeat is a no-op");
      await holds(s, P, WRITTEN, "the path holds the new content");
      assert.deepEqual(await settled(s), [], "the repeat raises no event");
    },
    "rule 3: a write refuses content that no longer matches expectedSource": async () => {
      const s = await withFile(P, SAVED);
      const result = await apply(s, writeIntent(P, WRITTEN, hashOf(OLD)));
      assert.deepEqual(
        result,
        { kind: "expectation-failed", found: hashOf(SAVED) },
        "the write reports what it found",
      );
      await holds(s, P, SAVED, "the user's content is untouched");
      assert.deepEqual(await settled(s), [], "nothing was written, so no event is raised");
    },
    "rule 3: a write that expects an absent file refuses to replace one": async () => {
      const s = await withFile(P, SAVED);
      const result = await apply(s, writeIntent(P, WRITTEN, "absent"));
      assert.equal(result.kind, "expectation-failed", "the write is refused");
      await holds(s, P, SAVED, "the user's content is untouched");
    },
    "rule 3: a write to a new path refuses an occupied target": async () => {
      const s = await withFile(P, OLD);
      await seed(s, Q, SAVED);
      const result = await apply(s, writeIntent(P, WRITTEN, hashOf(OLD), Q));
      assert.deepEqual(
        result,
        { kind: "expectation-failed", found: hashOf(SAVED) },
        "the write reports the target's content",
      );
      await holds(s, P, OLD, "the source is untouched");
      await holds(s, Q, SAVED, "the target is untouched");
    },
    "rule 3: a remove refuses content that changed": async () => {
      const s = await withFile(P, SAVED);
      const result = await s.vault.applyIntent(removeIntent(P, hashOf(OLD)));
      assert.deepEqual(
        result,
        { kind: "expectation-failed", found: hashOf(SAVED) },
        "the remove reports what it found",
      );
      await holds(s, P, SAVED, "the file stays");
    },
    "rule 3: a repeated remove changes nothing": async () => {
      const s = await withFile(P, OLD);
      const intent = removeIntent(P, hashOf(OLD));
      assert.equal((await s.vault.applyIntent(intent)).kind, "applied", "the first remove");
      assert.equal((await s.vault.applyIntent(intent)).kind, "already-applied", "the repeat");
    },
    "rule 3: a move refuses a changed source or an occupied target": async () => {
      const s = await withFile(P, SAVED);
      const changed = await s.vault.applyIntent(moveIntent(P, Q, hashOf(OLD)));
      assert.equal(changed.kind, "expectation-failed", "a changed source is refused");
      await seed(s, Q, OLD);
      const occupied = await s.vault.applyIntent(moveIntent(P, Q, hashOf(SAVED)));
      assert.deepEqual(
        occupied,
        { kind: "expectation-failed", found: hashOf(OLD) },
        "an occupied target is refused",
      );
      await holds(s, P, SAVED, "the source stays");
      await holds(s, Q, OLD, "the target stays");
    },
    "rule 3: a move is idempotent, and one onto identical content removes the source": async () => {
      const s = await withFile(P, OLD);
      const intent = moveIntent(P, Q, hashOf(OLD));
      assert.equal((await s.vault.applyIntent(intent)).kind, "applied", "the first move");
      assert.equal((await s.vault.applyIntent(intent)).kind, "already-applied", "the repeat");
      await holds(s, Q, OLD, "the file arrived");

      const twin = await withFile(P, OLD);
      await seed(twin, Q, OLD);
      const onto = await twin.vault.applyIntent(moveIntent(P, Q, hashOf(OLD), hashOf(OLD)));
      assert.equal(onto.kind, "applied", "the move completes");
      await absent(twin, P, "the source is gone");
      await holds(twin, Q, OLD, "the target keeps its content");
    },
    "rule 3: a move that expects an absent target refuses one holding identical bytes":
      async () => {
        const s = await withFile(P, OLD);
        await seed(s, Q, OLD);
        const single = await s.vault.applyIntent(moveIntent(P, Q, hashOf(OLD)));
        assert.deepEqual(
          single,
          { kind: "expectation-failed", found: hashOf(OLD) },
          "another file's identical copy at the target is refused",
        );
        const member = await s.vault.applyIntent(groupIntent(72, [step(FILE_X, P, Q, OLD)], 0));
        assert.equal(member.kind, "expectation-failed", "so is a group step's");
        await holds(s, P, OLD, "the source stays");
        await holds(s, Q, OLD, "the target stays");
      },
    "rule 3: a discard step removes only the member's temporary copy, idempotently": async () => {
      const s = await movedToTemporary(OLD);
      await seed(s, P, SAVED);
      await seed(s, Q, WRITTEN);
      const discard = groupIntent(70, [step(FILE_X, P, P, OLD, "discard", TEMP)], 0);
      assert.equal((await s.vault.applyIntent(discard)).kind, "applied", "the copy is removed");
      assert.deepEqual(await s.temporaryContents(), [], "no temporary copy is left");
      await holds(s, P, SAVED, "the source is untouched");
      await holds(s, Q, WRITTEN, "the target is untouched");
      assert.deepEqual(await settled(s), [], "nothing in the vault changed, so no event");
      const again = await s.vault.applyIntent(discard);
      assert.equal(again.kind, "already-applied", "a repeat changes nothing");
    },
    "rule 3: a group step refuses unexpected content and does not touch the target": async () => {
      const s = await withFile(P, SAVED);
      const result = await s.vault.applyIntent(groupIntent(71, [step(FILE_X, P, Q, OLD)], 0));
      assert.deepEqual(
        result,
        { kind: "expectation-failed", found: hashOf(SAVED) },
        "the step reports what it found",
      );
      await holds(s, P, SAVED, "the member stays at its source");
      await absent(s, Q, "the target stays empty");
      const out = step(FILE_X, P, Q, OLD, "pending", TEMP);
      const viaTemporary = await s.vault.applyIntent(groupIntent(71, [out], 0));
      assert.equal(
        viaTemporary.kind,
        "expectation-failed",
        "changed content never leaves the vault",
      );
      await holds(s, P, SAVED, "the member stays at its source");
    },
    "rule 3: a member arriving from a temporary path refuses an occupied target": async () => {
      const s = await movedToTemporary(OLD);
      await seed(s, Q, SAVED);
      const arrive = step(FILE_X, P, Q, OLD, "at-temporary", TEMP);
      const result = await s.vault.applyIntent(groupIntent(70, [arrive], 0));
      assert.deepEqual(
        result,
        { kind: "expectation-failed", found: hashOf(SAVED) },
        "the step reports the target's content",
      );
      await holds(s, Q, SAVED, "the user's file at the target is untouched");
      const copies = await s.temporaryContents();
      assert.ok(
        copies.some((copy) => dataEqual(copy, bytes(OLD))),
        "the member's bytes stay recoverable",
      );
    },
    "rule 4: real user changes are delivered as events": async () => {
      const s = await harness.make();
      await s.userSave(P, bytes(OLD));
      assert.equal(count(await settled(s), "create", P), 1, "a new file is a create");
      await s.userSave(P, bytes(SAVED));
      assert.equal(count(await settled(s), "modify", P), 1, "a save is a modify");
      await s.userRename(P, Q);
      const renamed = await settled(s);
      assert.ok(
        renamed.some((e) => e.kind === "rename" && e.path === P && e.toPath === Q),
        "a rename is one rename event",
      );
      assert.equal(count(renamed, "delete", P), 0, "a rename is not a delete");
      await s.userDelete(Q);
      assert.equal(count(await settled(s), "delete", Q), 1, "a delete is a delete");
    },
    "rule 4: a missing file is never reported as a delete": async () => {
      const s = await withFile(P, OLD);
      await s.evict(P);
      assert.deepEqual(await settled(s), [], "no event is raised");
      await absent(s, P, "the file is gone");
      assert.equal((await s.vault.list()).length, 0, "the list shows no file");
    },
    "rule 6: a crash inside a write leaves old bytes, new bytes or a recoverable copy":
      async () => {
        let crashes = 0;
        for (let writes = 0; writes < 32; writes++) {
          const s = await withFile(P, OLD);
          const intent = writeIntent(P, WRITTEN, hashOf(OLD));
          await s.stage(bytes(WRITTEN));
          await s.crashInsideNextIntent(writes);
          if (!(await throwsOrRejects(() => s.vault.applyIntent(intent)))) break;
          crashes++;
          const reopened = await harness.crashAndReopen(s);
          const found = await reopened.vault.read(P);
          if (found === null) {
            const copies = await reopened.temporaryContents();
            assert.ok(
              copies.some((copy) => dataEqual(copy, bytes(WRITTEN))),
              `after ${writes} writes the new bytes are recoverable`,
            );
          } else {
            assert.ok(
              dataEqual(found, bytes(OLD)) || dataEqual(found, bytes(WRITTEN)),
              `after ${writes} writes the path holds old or new bytes, never a mix`,
            );
          }
          const resumed = await reopened.vault.applyIntent(intent);
          assert.ok(
            resumed.kind === "applied" || resumed.kind === "already-applied",
            `after ${writes} writes the resumed intent finishes`,
          );
          await holds(reopened, P, WRITTEN, `after ${writes} writes the file ends new`);
        }
        assert.ok(crashes > 0, "the write crashed at least once");
      },
    "rule 6: a crash inside a create never exposes a partial file": async () => {
      let crashes = 0;
      for (let writes = 0; writes < 32; writes++) {
        const s = await harness.make();
        const intent = writeIntent(P, WRITTEN, "absent");
        await s.stage(bytes(WRITTEN));
        await s.crashInsideNextIntent(writes);
        if (!(await throwsOrRejects(() => s.vault.applyIntent(intent)))) break;
        crashes++;
        const reopened = await harness.crashAndReopen(s);
        const found = await reopened.vault.read(P);
        assert.ok(
          found === null || dataEqual(found, bytes(WRITTEN)),
          `after ${writes} writes the path holds nothing or the whole new content`,
        );
        const resumed = await reopened.vault.applyIntent(intent);
        assert.notEqual(resumed.kind, "expectation-failed", "the resume is not refused");
        await holds(reopened, P, WRITTEN, `after ${writes} writes the file ends new`);
      }
      assert.ok(crashes > 0, "the create crashed at least once");
    },
    "rule 6: a swap through a temporary path survives a crash at every write": async () => {
      const a = path("a/1.md");
      const b = path("a/2.md");
      const swap: readonly GroupMoveStep[] = [
        step(FILE_X, a, b, OLD, "pending", TEMP),
        step(FILE_Y, b, a, SAVED),
        step(FILE_X, a, b, OLD, "at-temporary", TEMP),
      ];
      let crashes = 0;
      for (let crashStep = 0; crashStep < swap.length; crashStep++) {
        for (let writes = 0; writes < 16; writes++) {
          let s = await withFile(a, OLD);
          await seed(s, b, SAVED);
          for (let index = 0; index < crashStep; index++) {
            const done = await s.vault.applyIntent(groupIntent(72, swap, index));
            assert.equal(done.kind, "applied", `step ${index} applies`);
          }
          await s.crashInsideNextIntent(writes);
          const intent = groupIntent(72, swap, crashStep);
          if (!(await throwsOrRejects(() => s.vault.applyIntent(intent)))) break;
          crashes++;
          s = await harness.crashAndReopen(s);
          for (let index = crashStep; index < swap.length; index++) {
            const resumed = await s.vault.applyIntent(groupIntent(72, swap, index));
            assert.ok(
              resumed.kind === "applied" || resumed.kind === "already-applied",
              `step ${index} resumes after a crash in step ${crashStep} at write ${writes}`,
            );
          }
          await holds(s, b, OLD, "X ends at the second path with its own content");
          await holds(s, a, SAVED, "Y ends at the first path with its own content");
        }
      }
      assert.ok(crashes > 0, "the swap crashed at least once");
    },
    "rule 6: a discard step resumed after a crash at any write leaves no copy": async () => {
      let crashes = 0;
      for (let writes = 0; writes < 8; writes++) {
        const s = await movedToTemporary(OLD);
        await seed(s, P, SAVED);
        const discard = groupIntent(70, [step(FILE_X, P, P, OLD, "discard", TEMP)], 0);
        await s.crashInsideNextIntent(writes);
        if (!(await throwsOrRejects(() => s.vault.applyIntent(discard)))) break;
        crashes++;
        const reopened = await harness.crashAndReopen(s);
        const resumed = await reopened.vault.applyIntent(discard);
        assert.ok(
          resumed.kind === "applied" || resumed.kind === "already-applied",
          `after ${writes} writes the discard finishes`,
        );
        assert.deepEqual(await reopened.temporaryContents(), [], "no temporary copy is left");
        await holds(reopened, P, SAVED, "the source is untouched");
      }
      assert.ok(crashes > 0, "the discard crashed at least once");
    },
    "rule 7: the echo of a write never reaches the core": async () => {
      const s = await withFile(P, OLD);
      await applied(s, writeIntent(P, WRITTEN, hashOf(OLD)), "the replacing write");
      await applied(s, writeIntent(Q, WRITTEN, "absent"), "the creating write");
      assert.deepEqual(await settled(s), [], "neither echo reaches the core");
    },
    "rule 7: once the echo has arrived, a save of the same content reaches the core": async () => {
      const s = await withFile(P, OLD);
      await applied(s, writeIntent(P, WRITTEN, hashOf(OLD)), "the write");
      assert.deepEqual(await settled(s), [], "the echo is suppressed");
      await s.userSave(P, bytes(WRITTEN));
      assert.ok(count(await settled(s), "modify", P) >= 1, "no echo is pending any more");
    },
    "rule 7: a save with different content during the echo delay reaches the core": async () => {
      const s = await withFile(P, OLD);
      await s.holdEchoes();
      await applied(s, writeIntent(P, WRITTEN, hashOf(OLD)), "the write");
      await s.userSave(P, bytes(SAVED));
      const during = await settled(s);
      assert.ok(count(during, "modify", P) >= 1, "the save reaches the core during the delay");
      await lateEchoes(s);
      await holds(s, P, SAVED, "the user's content stays");
    },
    "rule 7: a save that the late echo finds in place still reaches the core": async () => {
      const s = await withFile(P, OLD);
      await s.holdEchoes();
      await applied(s, writeIntent(P, WRITTEN, hashOf(OLD)), "the write");
      await s.userSave(P, bytes(SAVED));
      await s.releaseEchoes();
      const events = await settled(s);
      assert.ok(count(events, "modify", P) >= 1, "the echo cannot hide the user's save");
    },
    "rule 7: a revert to the written content during the delay reaches the core": async () => {
      const s = await withFile(P, OLD);
      await s.holdEchoes();
      await applied(s, writeIntent(P, WRITTEN, hashOf(OLD)), "the write");
      await s.userSave(P, bytes(SAVED));
      assert.ok(count(await settled(s), "modify", P) >= 1, "the first save reaches the core");
      await s.userSave(P, bytes(WRITTEN));
      assert.ok(count(await settled(s), "modify", P) >= 1, "the revert reaches the core too");
      await lateEchoes(s);
      await holds(s, P, WRITTEN, "the file holds the reverted content");
    },
    "rule 7: a lost write echo never swallows a real delete": async () => {
      const s = await withFile(P, OLD);
      await s.holdEchoes();
      await applied(s, writeIntent(P, WRITTEN, hashOf(OLD)), "the write");
      await s.loseEchoes(P);
      assert.deepEqual(await settled(s), [], "the echo never arrives");
      await s.userDelete(P);
      assert.equal(count(await settled(s), "delete", P), 1, "the delete reaches the core");
    },
    "rule 7: a lost delete echo never swallows a later real delete": async () => {
      const s = await withFile(P, OLD);
      await s.holdEchoes();
      assert.equal((await s.vault.applyIntent(removeIntent(P, hashOf(OLD)))).kind, "applied", "rm");
      await s.loseEchoes(P);
      await s.userSave(P, bytes(SAVED));
      assert.equal(count(await settled(s), "create", P), 1, "the re-creation reaches the core");
      await s.userDelete(P);
      assert.equal(count(await settled(s), "delete", P), 1, "the real delete reaches the core");
    },
    "rule 7: a late delete echo leaves a re-created file alone": async () => {
      const s = await withFile(P, OLD);
      await s.holdEchoes();
      assert.equal((await s.vault.applyIntent(removeIntent(P, hashOf(OLD)))).kind, "applied", "rm");
      await s.userSave(P, bytes(SAVED));
      assert.equal(count(await settled(s), "create", P), 1, "the re-creation reaches the core");
      await lateEchoes(s);
      await holds(s, P, SAVED, "the late echo removes nothing");
      await s.userSave(P, bytes(OLD));
      assert.ok(count(await settled(s), "modify", P) >= 1, "later saves still reach the core");
    },
    "rule 7: a late delete echo leaves a file a later intent wrote alone": async () => {
      const s = await withFile(P, OLD);
      await s.holdEchoes();
      assert.equal((await s.vault.applyIntent(removeIntent(P, hashOf(OLD)))).kind, "applied", "rm");
      await applied(s, writeIntent(P, WRITTEN, "absent"), "the later write");
      await lateEchoes(s);
      await holds(s, P, WRITTEN, "the written file stays");
    },
    "rule 7: a move to a temporary path is a delete event at the source": async () => {
      const s = await withFile(P, OLD);
      const out = step(FILE_X, P, Q, OLD, "pending", TEMP);
      assert.equal((await s.vault.applyIntent(groupIntent(73, [out], 0))).kind, "applied", "out");
      const events = await settled(s);
      assert.equal(count(events, "delete", P), 1, "the source reports one delete event");
      assert.equal(events.filter((e) => e.kind === "rename").length, 0, "it is not a rename");
      await absent(s, P, "the source is empty");
      assert.equal(await s.vault.read(TEMP), null, "the temporary path is outside the vault");
      assert.equal((await s.vault.list()).length, 0, "the list does not show the temporary file");
      const copies = await s.temporaryContents();
      assert.ok(
        copies.some((copy) => dataEqual(copy, bytes(OLD))),
        "the bytes are kept",
      );
    },
    "rule 7: a move back with the expected hash raises no event at the source": async () => {
      const s = await movedToTemporary(OLD);
      assert.equal((await s.vault.applyIntent(moveBack(OLD))).kind, "applied", "the move back");
      assert.deepEqual(await settled(s), [], "the create event at the source is suppressed");
      await holds(s, P, OLD, "the member is back");
      await s.userDelete(P);
      assert.equal(count(await settled(s), "delete", P), 1, "a later real delete still arrives");
    },
    "rule 7: a move back that the user then changes reaches the core": async () => {
      const s = await movedToTemporary(OLD);
      await s.holdEchoes();
      assert.equal((await s.vault.applyIntent(moveBack(OLD))).kind, "applied", "the move back");
      await s.userSave(P, bytes(SAVED));
      const during = await settled(s);
      const late = await lateEchoes(s);
      assert.ok(
        [...during, ...late].some((e) => touches(e, P) && e.kind !== "delete"),
        "the changed file reaches the core",
      );
      await holds(s, P, SAVED, "the user's content stays");
    },
    "rule 7: the echo of a move is suppressed": async () => {
      const s = await withFile(P, OLD);
      assert.equal(
        (await s.vault.applyIntent(moveIntent(P, Q, hashOf(OLD)))).kind,
        "applied",
        "mv",
      );
      assert.deepEqual(await settled(s), [], "the rename echo is suppressed");
    },
    "rule 7: a rename echo reaches the core when the source is occupied again": async () => {
      const s = await withFile(P, OLD);
      await s.holdEchoes();
      assert.equal(
        (await s.vault.applyIntent(moveIntent(P, Q, hashOf(OLD)))).kind,
        "applied",
        "mv",
      );
      await s.userSave(P, bytes(SAVED));
      // The echo arrives before the user's event, so only the file's state can decide it.
      const late = await lateEchoes(s);
      assert.ok(
        late.some((e) => e.kind === "rename" && e.path === P && e.toPath === Q),
        "the rename is not suppressed",
      );
    },
    "rule 7: a rename echo reaches the core when the target changed": async () => {
      const s = await withFile(P, OLD);
      await s.holdEchoes();
      assert.equal(
        (await s.vault.applyIntent(moveIntent(P, Q, hashOf(OLD)))).kind,
        "applied",
        "mv",
      );
      await s.userSave(Q, bytes(SAVED));
      // The echo arrives before the user's event, so only the file's state can decide it.
      const late = await lateEchoes(s);
      assert.ok(
        late.some((e) => e.kind === "rename" && e.path === P && e.toPath === Q),
        "the rename is not suppressed",
      );
      await holds(s, Q, SAVED, "the user's content stays");
    },
    "rule 7: a write that changes path reports the old path and hides the new one": async () => {
      const s = await withFile(P, OLD);
      await applied(s, writeIntent(P, WRITTEN, hashOf(OLD), Q), "the write");
      const events = await settled(s);
      assert.equal(count(events, "delete", P), 1, "the delete at the old path reaches the core");
      assert.equal(events.filter((e) => touches(e, Q)).length, 0, "the new path's echo is hidden");
      await absent(s, P, "the old path is empty");
      await holds(s, Q, WRITTEN, "the new path holds the new content");
    },
    "rule 7: a real delete before a recorded move is applied reaches the core": async () => {
      const s = await withFile(P, OLD);
      await s.userDelete(P);
      assert.equal(count(await settled(s), "delete", P), 1, "the delete reaches the core");
      const result = await s.vault.applyIntent(moveIntent(P, Q, hashOf(OLD)));
      assert.deepEqual(
        result,
        { kind: "expectation-failed", found: "absent" },
        "the move reports the absent source",
      );
      await absent(s, Q, "no file appears at the target");
    },
    "rule 7: a real delete of a member during an open group move reaches the core": async () => {
      const s = await withFile(P, OLD);
      await seed(s, Q, SAVED);
      const steps = [step(FILE_X, P, R, OLD), step(FILE_Y, Q, path("notes/s.md"), SAVED)];
      await s.userDelete(P);
      assert.equal(count(await settled(s), "delete", P), 1, "the delete reaches the core");
      const first = await s.vault.applyIntent(groupIntent(74, steps, 0));
      assert.deepEqual(
        first,
        { kind: "expectation-failed", found: "absent" },
        "the absent member is reported and nothing is invented",
      );
      await absent(s, R, "no file appears at the member's target");
      const second = await s.vault.applyIntent(groupIntent(74, steps, 1));
      assert.equal(second.kind, "applied", "the other member still moves");
      await holds(s, path("notes/s.md"), SAVED, "the other member arrives");
    },
    "rule 7: a real delete of a landed member reaches the core": async () => {
      const s = await withFile(P, OLD);
      await s.holdEchoes();
      const landed = await s.vault.applyIntent(groupIntent(75, [step(FILE_X, P, Q, OLD)], 0));
      assert.equal(landed.kind, "applied", "the member lands");
      await s.userDelete(Q);
      assert.equal(count(await settled(s), "delete", Q), 1, "the delete at the target arrives");
      await lateEchoes(s);
      await absent(s, Q, "the file stays deleted");
    },
    "rule 7: no event carries anything a real platform would not provide": async () => {
      const s = await withFile(P, OLD);
      const seen: VaultEvent[] = [];
      await s.holdEchoes();
      await applied(s, writeIntent(P, WRITTEN, hashOf(OLD)), "the write");
      await s.userSave(P, bytes(SAVED));
      seen.push(...(await settled(s)));
      seen.push(...(await lateEchoes(s)));
      await s.userRename(P, Q);
      seen.push(...(await settled(s)));
      await s.vault.applyIntent(removeIntent(Q, hashOf(SAVED)));
      seen.push(...(await settled(s)));
      assert.ok(seen.length >= 3, "the run produced events");
      for (const event of seen) {
        for (const key of Object.keys(event)) {
          assert.ok(ALLOWED_EVENT_KEYS.includes(key), `an event must not carry "${key}"`);
        }
        assert.equal(typeof event.modifiedMs, "number", "an event carries a modification time");
      }
    },
  });
}
