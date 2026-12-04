/**
 * An input that arrives while a pulled page is applied changes no step of it (FR-049, FR-119,
 * FR-134, machine-interface M3). The plugin host found that "download again" ended the job that
 * applied an entry: the rest of the entry was dropped, the cursor passed it, and the device said it
 * was synced while it lacked a file. Every input is tried at every step of every kind of entry, with
 * and without the user's own queued work, and the device must end as it does when the same input
 * comes after the page.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ConfirmHeldResponse,
  OperationResult,
  PresentedEntry,
  Response,
} from "@obsidockd/protocol";
import type { DeviceInput } from "#src/machine.js";
import {
  A_MD,
  binding,
  C1,
  C2,
  C3,
  C9,
  E1,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  seq,
  serveContents,
  TAG,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const F3 = fileId("F3");
const F4 = fileId("F4");
const P2 = path("notes/2.md");
const P3 = path("notes/3.md");
const P4 = path("other/4.md");
const NEW = path("notes/new.md");
const LAST = path("notes/last.md");
const OWN = path("other/own.md");
const HELD = path("other/held.md");

function folderMove(members: readonly (readonly [typeof F1, string, string])[]): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(101),
    file: null,
    revisions: members.map(([file, , to]) => ({
      file,
      revision: rev(`M${file}`),
      hash: hashOf(C1),
      size: text(C1).length,
      path: path(to),
      state: "live" as const,
      changes: ["path" as const],
      role: "current" as const,
    })),
    members: members.map(([file, from, to]) => ({
      file,
      revision: rev(`M${file}`),
      fromPath: path(from),
      toPath: path(to),
    })),
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

/** The server no longer holds the revision GONE, so the file's current content is fetched. */
const GONE = entry({ seq: 101, file: F2, revision: "GONE", content: "gone", path: P2 });

const CREATE = entry({
  seq: 101,
  file: fileId("F9"),
  kind: "create",
  content: C2,
  path: NEW,
  changes: ["content", "path"],
});

const ENTRIES: Readonly<Record<string, PresentedEntry>> = {
  create: CREATE,
  edit: entry({ seq: 101, file: F2, content: C2, path: P2 }),
  "edit of the missing file": entry({ seq: 101, file: F1, content: C2, path: A_MD }),
  move: entry({ seq: 101, file: F2, kind: "move", path: NEW, changes: ["path"] }),
  "move of the missing file": entry({ seq: 101, kind: "move", path: NEW, changes: ["path"] }),
  "folder move": folderMove([
    [F2, "notes/2.md", "moved/2.md"],
    [F3, "notes/3.md", "moved/3.md"],
  ]),
  "folder move with the missing file": folderMove([
    [F1, "notes/a.md", "moved/a.md"],
    [F2, "notes/2.md", "moved/2.md"],
  ]),
  delete: entry({ seq: 101, file: F2, path: P2, state: "deleted" }),
  "current-content answer": GONE,
};

const DOWNLOAD_AGAIN: DeviceInput = {
  kind: "user-choice",
  choice: { item: "missing", file: F1, choice: "download-again" },
};
const KEEP_MISSING: DeviceInput = {
  kind: "user-choice",
  choice: { item: "missing", file: F1, choice: "keep" },
};

const INPUTS: Readonly<Record<string, DeviceInput>> = {
  "download again": DOWNLOAD_AGAIN,
  "keep missing": KEEP_MISSING,
  "remove held": {
    kind: "user-choice",
    choice: { item: "held", path: HELD, choice: "remove-local-copy" },
  },
  "keep held": { kind: "user-choice", choice: { item: "held", path: HELD, choice: "keep" } },
  "remove all held": {
    kind: "user-choice",
    choice: { item: "all-held", choice: "remove-local-copy" },
  },
  "keep all held": { kind: "user-choice", choice: { item: "all-held", choice: "keep" } },
  "sync now": { kind: "app-state", state: "returned-to-app" },
  background: { kind: "app-state", state: "background" },
  regained: { kind: "app-state", state: "network-regained" },
  resumed: { kind: "app-state", state: "resumed" },
  "rules changed": { kind: "selective-sync-changed" },
  scan: { kind: "scan-result", files: [] },
  "retry timer": { kind: "timer", purpose: "retry" },
  "periodic timer": { kind: "timer", purpose: "periodic-pull" },
  "late reply timer": { kind: "timer", purpose: "reply", effect: 1 },
  "connection lost": { kind: "connection-lost" },
};

/** F1 is missing with no hold, HELD is held, and `queued` adds the user's own unsent saves. */
function world(item: PresentedEntry, queued: boolean): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: A_MD }),
    binding({ fileId: F2, path: P2 }),
    binding({ fileId: F3, path: P3 }),
    binding({ fileId: F4, path: P4 }),
  ]);
  rig.store.commit({
    putMissing: [{ fileId: F1, path: A_MD, holdId: null }],
    putHeld: [{ path: HELD, contentHash: hashOf(C3), fileId: null, epoch: E1 }],
  });
  for (const at of [P2, P3, P4]) rig.vault.seedFile(at, text(C1));
  rig.vault.seedFile(HELD, text(C3));
  const contents = new Map([
    ["R1", C1],
    ["R101", C2],
    ["R102", C3],
    ["MF1", C1],
  ]);
  const shown = item.revisions.find((r) => r.file === F1);
  const ofMissing = {
    revision: shown?.revision ?? rev("R1"),
    path: shown?.path ?? A_MD,
    content: shown?.hash === hashOf(C2) ? C2 : C1,
  };
  rig.respondTransfer = (request) => {
    const gone = request.kind === "download" && "current" in request.source;
    const file = gone ? (request.source as { file?: unknown }).file : null;
    const current = file === F2 ? { revision: rev("CUR"), path: P2, content: C9 } : ofMissing;
    return serveContents(contents, current)(request);
  };
  rig.boot();
  if (queued) {
    rig.vault.userSave(P4, text(C9));
    rig.vault.userSave(OWN, text("own"));
    rig.deliverEvents();
  }
  return rig;
}

/** The entry, then a create that shows the page went on. */
function pageOf(rig: Rig, item: PresentedEntry): Response {
  const last = entry({
    seq: 102,
    file: fileId("F10"),
    kind: "create",
    content: C3,
    path: LAST,
    changes: ["content", "path"],
  });
  return page(rig.counter(), [item, last], { head: pos(110) });
}

/** Answers every request as a server that has nothing more, until the device is quiet. */
function settle(rig: Rig, item: PresentedEntry): void {
  let committed = 0;
  for (let guard = 0; guard < 60; guard++) {
    rig.run();
    if (rig.state.awaiting === null) {
      if (!rig.state.work.offline && rig.state.phase.kind === "running") return;
      rig.input({ kind: "app-state", state: "network-regained" });
      continue;
    }
    const request = rig.lastSent();
    let response: Response;
    if (request.kind === "pull") {
      const cursor = request.cursor ?? pos(100);
      response =
        cursor.seq < 102n
          ? pageOf(rig, item)
          : page(request.nonce.counter, [], { start: cursor, end: cursor, head: pos(110) });
    } else if (request.kind === "push") {
      const results = request.operations.map((op) => {
        committed++;
        const queued = rig.queue().find((q) => q.operationId === op.operationId);
        const target = queued?.target;
        const file = target?.kind === "file" ? target.file : fileId("OWN");
        return {
          operationId: op.operationId,
          outcome: "committed",
          revision: rev(`Q${file}`),
          contentHash: queued?.contentHash ?? hashOf(C1),
          position: pos(102 + committed),
          file,
          currentPath: target?.kind === "path" ? target.path : rig.bindingOf(file)?.path,
        } as OperationResult;
      });
      response = pushResult(request.nonce.counter, results, pos(110));
    } else if (request.kind === "confirm-held") {
      const answer: ConfirmHeldResponse = {
        kind: "held-confirmation",
        version: 1,
        epoch: E1,
        signedEpoch: { epoch: E1, tag: TAG },
        requestCounter: request.nonce.counter,
        results: request.hashes.map((hash) => ({ hash, state: "held" as const })),
        seen: pos(110),
      };
      response = answer;
    } else throw new Error(`unexpected ${request.kind}`);
    rig.step({ kind: "response", response });
  }
  throw new Error("the device never settled");
}

/** What a user sees and what the device holds, without the values each run draws anew. */
function ended(rig: Rig): Record<string, unknown> {
  const s = rig.snapshot();
  const byFirst = (a: readonly unknown[], b: readonly unknown[]): number =>
    String(a[0]) < String(b[0]) ? -1 : 1;
  return {
    files: rig.vault
      .list()
      .map((f) => [f.path, rig.read(f.path)] as const)
      .sort(byFirst),
    cursor: s.state.cursor?.seq,
    bindings: s.bindings
      .map((b) => [b.fileId, b.path, b.base.revision, b.needsCurrent, b.pending, b.tombstone])
      .sort(byFirst),
    missing: s.missing,
    held: s.held,
    blocked: s.blocked,
    intents: s.intents,
    queue: s.queue.map((q) => [q.kind, q.status]),
    status: rig.state.reported?.state,
  };
}

function give(rig: Rig, input: DeviceInput): void {
  const before = rig.state;
  rig.step(input);
  if (before.inFlight === null) return;
  assert.equal(rig.state.job, before.job, "the input ended the job under way");
  assert.equal(rig.state.page, before.page, "the input ended the page under way");
}

/**
 * Applies the page with `input` before the result of effect `at`, or after the page when `at` is
 * null. Null when the device was quiet before that effect.
 */
function applied(
  item: PresentedEntry,
  queued: boolean,
  input: DeviceInput,
  at: number | null,
): Record<string, unknown> | null {
  const rig = world(item, queued);
  // The user saves as the page arrives, so a recording is under way at some steps too.
  if (queued) rig.vault.userSave(P4, text("edited again"));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.step({ kind: "response", response: pageOf(rig, item) });
  let steps = 0;
  rig.run(() => {
    if (steps++ === at) give(rig, input);
    return false;
  });
  if (at !== null && steps <= at) return null;
  settle(rig, item);
  if (at === null) give(rig, input);
  settle(rig, item);
  rig.deliverEvents();
  settle(rig, item);
  return ended(rig);
}

for (const [name, item] of Object.entries(ENTRIES)) {
  for (const queued of [false, true]) {
    const title = `${name}${queued ? ", with queued work" : ""}`;
    test(`FR-049: ${title}: no input during the page drops an entry of it`, () => {
      for (const [what, input] of Object.entries(INPUTS)) {
        const after = applied(item, queued, input, null);
        assert.ok(after !== null);
        assert.ok(JSON.stringify(after.files).includes(LAST), "the page was applied to its end");
        let at = 0;
        for (; at < 300; at++) {
          const during = applied(item, queued, input, at);
          if (during === null) break;
          assert.deepEqual(during, after, `${what} before the result of effect ${at}`);
        }
        assert.ok(at > 5 && at < 300, `${what}: ${at} steps were tried`);
      }
    });
  }
}

test("FR-134: a download again that arrives during an entry is carried out when the entry ends", () => {
  const rig = world(CREATE, false);
  rig.input({ kind: "response", response: pageOf(rig, CREATE) }, (e) => e.kind === "transfer");
  rig.step(DOWNLOAD_AGAIN);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false, "it waits for the entry under way");
  rig.run((e) => e.kind === "transfer" && rig.read(NEW) !== null);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true, "and for nothing else");
  assert.equal(rig.snapshot().state.cursor?.seq, 100n, "the page is still under way");
});

test("FR-134: a download again that arrives while a save is recorded loses no save", () => {
  for (let at = 0; at < 12; at++) {
    const rig = world(CREATE, false);
    rig.vault.userSave(P4, text(C9));
    rig.vault.settle();
    for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
    let steps = 0;
    rig.run(() => {
      if (steps++ === at) give(rig, DOWNLOAD_AGAIN);
      return false;
    });
    if (steps <= at) rig.input(DOWNLOAD_AGAIN);
    assert.deepEqual(
      rig.queue().map((q) => [q.kind, q.contentHash]),
      [["edit", hashOf(C9)]],
      `before the result of effect ${at}`,
    );
    assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  }
});

test("FR-134: a choice that is refused at its turn ends no work and changes nothing", () => {
  const refused: DeviceInput = {
    kind: "user-choice",
    choice: { item: "missing", file: F2, choice: "download-again" },
  };
  const plain = applied(CREATE, false, KEEP_MISSING, null);
  for (let at = 0; at < 8; at++) assert.deepEqual(applied(CREATE, false, refused, at), plain);
});

test("FR-134: the choice is dropped when the missing file has arrived by its turn", () => {
  // The page rewrites the missing file itself, so nothing is left to fetch.
  const item = ENTRIES["edit of the missing file"] as PresentedEntry;
  const rig = world(item, false);
  rig.input({ kind: "response", response: pageOf(rig, item) }, (e) => e.kind === "vault-apply");
  rig.step(DOWNLOAD_AGAIN);
  settle(rig, item);
  assert.equal(rig.read(A_MD), C2);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
});
