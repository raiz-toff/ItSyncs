import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ColdStartBeginResponse,
  type ContentHash,
  type EpochId,
  type FileId,
  missingResultFields,
  type OfferResponse,
  type OperationId,
  type OperationResult,
  type ReconcileOffer,
  type RevisionId,
  type SequencedRequest,
  type SignedLineage,
  sha256ContentHash,
  toSafeCount,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import { REMOVED_ON_SERVER } from "#src/decide/offer.js";
import type { CommitTransaction, File } from "#src/ports/index.js";
import { type Device, Harness } from "./support/harness.js";
import {
  begin,
  createOp,
  E0,
  editOp,
  offer,
  type Signer,
  VAULT,
  wire,
} from "./support/requests.js";

function show(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}` : v));
}

let nextOp = 1;
function freshOp(): OperationId {
  const bytes = Buffer.alloc(16, 0xab);
  bytes.writeUInt16BE(nextOp++, 14);
  return bytes.toString("base64url") as OperationId;
}

interface Held {
  readonly hash: ContentHash;
  readonly size: number;
}

/** Content the server holds, as a finished upload leaves it. */
function held(h: Harness, value: string): Held {
  const bytes = utf8Encode(value);
  return { hash: h.hold(bytes), size: bytes.length };
}

/** Content the device holds and the server does not, until it is uploaded. */
function local(value: string): Held & { readonly bytes: Uint8Array } {
  const bytes = utf8Encode(value);
  return { hash: sha256ContentHash(bytes), size: bytes.length, bytes };
}

function offerOf(
  at: string,
  content: Held,
  options: { queued?: boolean; id?: OperationId } = {},
): ReconcileOffer {
  return {
    kind: "reconcile-offer",
    operationId: options.id ?? freshOp(),
    envelope: null,
    path: at as VaultPath,
    content: { hash: content.hash, size: content.size },
    fromQueuedOperation: options.queued ?? false,
  };
}

/** A device that lost its state and began a cold-start reconcile, in its new lineage. */
class Reconciling {
  readonly h: Harness;
  readonly sign: Signer;
  readonly token: string;
  readonly lineage: SignedLineage;
  counter = 1n;

  constructor(h: Harness, a: Device) {
    this.h = h;
    this.sign = a.sign;
    this.token = a.token;
    const named = a.sign.lineage(a.lineage);
    const body = wire(begin(a.sign, { lineage: named, priorLineage: named, counter: 1n }));
    const answer = h.request(body, a.token)[0] as ColdStartBeginResponse;
    assert.equal(answer.kind, "cold-start-begun", show(answer));
    this.lineage = answer.lineage;
  }

  offer(offers: ReconcileOffer[], epoch?: EpochId): OfferResponse {
    this.counter++;
    const request = offer(this.sign, offers, {
      lineage: this.lineage,
      counter: this.counter,
      ...(epoch === undefined ? {} : { epoch: this.sign.epoch(epoch) }),
    });
    const responses = this.h.request(wire(request as SequencedRequest), this.token);
    assert.equal(responses.length, 1);
    const response = responses[0] as OfferResponse;
    assert.equal(response.kind, "offer-result", show(response));
    assert.equal(response.results.length, offers.length, "one result per offer");
    for (const [i, result] of response.results.entries()) {
      assert.equal(result.operationId, offers[i]?.operationId, "in the listed order");
      assert.deepEqual(
        missingResultFields(result, { operationKind: "reconcile-offer" }),
        [],
        `every field ${result.outcome} needs (wire-protocol section 5)`,
      );
    }
    return response;
  }

  one(item: ReconcileOffer, epoch?: EpochId): OperationResult {
    return this.offer([item], epoch).results[0] as OperationResult;
  }
}

/** The live files of the vault, by path. */
function live(h: Harness): Map<string, File> {
  const facts = h.store.readManifest({
    vault: VAULT,
    snapshot: null,
    pageToken: null,
    pageSize: toSafeCount(1000),
  });
  assert.equal(facts.kind, "page");
  const files = facts.kind === "page" ? facts.files : [];
  const out = new Map<string, File>();
  for (const listed of files) {
    const record = h.store.readOpFacts({
      vault: VAULT,
      operationId: freshOp(),
      file: listed.file,
      revisions: [],
      paths: [],
      canonicalKeys: [],
      hashes: [],
    }).file as File;
    out.set(listed.path, record);
  }
  return out;
}

/** Journal entries so far. Sequences leave gaps, so the head is no count. */
function entries(h: Harness): number {
  return h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT)?.entryCount ?? 0;
}

function head(h: Harness): bigint {
  return h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT)?.head ?? 0n;
}

/** The commit that recorded an operation, as the machine sent it to the store. */
function commitOf(h: Harness, id: OperationId): CommitTransaction[] {
  return h.effects.flatMap((e) =>
    e.kind === "commit" && e.transaction.operation?.operationId === id ? [e.transaction] : [],
  );
}

interface Made {
  readonly file: FileId;
  readonly revision: RevisionId;
  readonly seq: bigint;
}

function create(a: Device, at: string, content: Held): Made {
  const r = a.push([createOp(freshOp(), at, content.hash, content.size)]).results[0];
  assert.equal(r?.outcome, "committed", show(r));
  return {
    file: r?.file as FileId,
    revision: r?.revision?.revision as RevisionId,
    seq: r?.position?.seq as bigint,
  };
}

function edit(a: Device, made: Made, content: Held): Made {
  const r = a.push([editOp(freshOp(), made.file, made.revision, content.hash, content.size)])
    .results[0];
  assert.equal(r?.outcome, "committed", show(r));
  return {
    file: made.file,
    revision: r?.revision?.revision as RevisionId,
    seq: r?.position?.seq as bigint,
  };
}

function remove(a: Device, made: Made): void {
  const r = a.push([
    {
      operationId: freshOp(),
      envelope: null,
      kind: "delete",
      file: made.file,
      base: { revision: made.revision, epoch: a.epoch },
      movedOutOfSyncedSet: false,
    },
  ]).results[0];
  assert.equal(r?.outcome, "committed", show(r));
}

// Table K rows through the pipeline.

test("Table K row 7, SP-130, SP-127: content at a path the server never recorded is committed as a new file", () => {
  const h = new Harness().start();
  const a = h.device();
  const r = new Reconciling(h, a);
  const c2 = held(h, "C2");
  const before = entries(h);
  const result = r.one(offerOf("notes/new.md", c2));
  assert.equal(result.outcome, "committed");
  assert.equal(result.currentPath, "notes/new.md");
  assert.equal(result.contentHash, c2.hash);
  assert.equal(entries(h), before + 1, "one journal entry");
  const file = live(h).get("notes/new.md");
  assert.equal(file?.fileId, result.file);
  assert.equal(file?.conflictCopyOf, null);
});

test("data-model 2.6: an entry an offer adds names the device that offered it", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const r = new Reconciling(h, a);
  assert.equal(r.one(offerOf("new.md", held(h, "offered"))).outcome, "committed");
  create(b, "b.md", held(h, "theirs"));
  assert.equal(r.one(offerOf("b.md", held(h, "mine"))).outcome, "conflict-copy");
  assert.deepEqual(
    h.store.entryRecords(VAULT).map((entry) => [entry.kind, entry.device]),
    [
      ["create", "device-a"],
      ["create", "device-b"],
      ["conflict-copy", "device-a"],
    ],
  );
});

test("Table K row 2, SP-128: a live file at K holding H is already-present, with nothing committed", () => {
  const h = new Harness().start();
  const a = h.device();
  const c1 = held(h, "C1");
  const made = create(a, "notes/a.md", c1);
  const r = new Reconciling(h, a);
  const before = entries(h);
  const result = r.one(offerOf("notes/a.md", c1));
  assert.equal(result.outcome, "already-present");
  assert.equal(result.file, made.file);
  assert.equal(result.revision?.revision, made.revision, "bound to F at R1");
  assert.equal(entries(h), before, "no revision");
});

test("Table K row 5, SP-129: content matching no retained revision becomes a conflict copy, and F keeps C1", () => {
  const h = new Harness().start();
  const a = h.device();
  const c1 = held(h, "C1");
  const made = create(a, "notes/a.md", c1);
  const r = new Reconciling(h, a);
  const c2 = held(h, "C2");
  const result = r.one(offerOf("notes/a.md", c2));
  assert.equal(result.outcome, "conflict-copy");
  assert.equal(result.file, made.file, "file names the original");
  const files = live(h);
  assert.equal(files.get("notes/a.md")?.latestRevision, made.revision, "F is unchanged");
  const copy = files.get(result.copy?.path as string);
  assert.equal(copy?.fileId, result.copy?.file);
  assert.deepEqual(copy?.conflictCopyOf, { fileId: made.file, canonicalKey: "notes/a.md" });
  assert.equal(files.size, 2, "both contents are preserved");
});

test("Table K row 3, SP-145, FR-073: a repeated offer with a new operation ID names the existing copy", () => {
  const h = new Harness().start();
  const a = h.device();
  create(a, "notes/a.md", held(h, "C1"));
  const r = new Reconciling(h, a);
  const c2 = held(h, "C2");
  const first = r.one(offerOf("notes/a.md", c2));
  assert.equal(first.outcome, "conflict-copy");
  const before = entries(h);
  const again = r.one(offerOf("notes/a.md", c2));
  assert.equal(again.outcome, "already-present");
  assert.deepEqual(again.copy, first.copy, "naming the copy");
  assert.equal(again.currentPath, first.copy?.path);
  assert.equal(entries(h), before, "no second copy");
  assert.equal(live(h).size, 2);
});

test("FR-073, FR-022: an offer repeated with its operation ID is answered from its record", () => {
  const h = new Harness().start();
  const a = h.device();
  create(a, "notes/a.md", held(h, "C1"));
  const r = new Reconciling(h, a);
  const item = offerOf("notes/a.md", held(h, "C2"));
  const first = r.one(item);
  const before = entries(h);
  const again = r.one(item);
  assert.deepEqual(again, first);
  assert.equal(entries(h), before);
  assert.equal(live(h).size, 2);
  const reused = r.one({ ...item, path: "notes/b.md" as VaultPath });
  assert.equal(reused.outcome, "operation-id-reused", "the frozen path differs");
});

test("Table K row 4, SP-131, FR-069: a retained revision of F holding H is matched-history, pinned in the same commit", () => {
  const h = new Harness().start();
  const a = h.device();
  const r1 = create(a, "notes/a.md", held(h, "C1"));
  const c2 = held(h, "C2");
  const r2 = edit(a, r1, c2);
  const r3 = edit(a, r2, held(h, "C3"));
  const r = new Reconciling(h, a);
  const item = offerOf("notes/a.md", c2);
  const before = entries(h);
  const result = r.one(item);
  assert.equal(result.outcome, "matched-history");
  assert.equal(result.revision?.revision, r2.revision, "names the matched revision");
  assert.equal(result.file, r1.file);
  assert.equal(result.currentPath, "notes/a.md");
  assert.equal(result.contentHash, c2.hash);
  assert.equal(entries(h), before, "no copy and no revision");
  assert.equal(live(h).size, 1);
  const [commit, ...more] = commitOf(h, item.operationId);
  assert.equal(more.length, 0);
  assert.deepEqual(commit?.pins, [c2.hash], "the pin commits with the outcome");
  assert.equal(commit?.entry, undefined);
  // R2 now lies below the floor and is not F's newest revision, so only the pin keeps C2.
  h.store.setRetentionFloor(VAULT, toSeq(r3.seq));
  assert.equal(h.store.releaseContent(VAULT, c2.hash), false, "C2 stays retained");
  assert.equal(h.store.contentHeld(VAULT, c2.hash), true);
});

test("SP-132, FR-069, FR-025: a history match whose content retention removed is not matched-history, and after upload it is a conflict copy", () => {
  const h = new Harness().start();
  const a = h.device();
  const r1 = create(a, "notes/a.md", held(h, "C1"));
  const c2 = local("C2");
  h.hold(c2.bytes);
  const r2 = edit(a, r1, c2);
  const r3 = edit(a, r2, held(h, "C3"));
  h.store.setRetentionFloor(VAULT, toSeq(r3.seq));
  assert.equal(h.store.releaseContent(VAULT, c2.hash), true, "retention removed C2, kept its hash");
  const r = new Reconciling(h, a);
  const item = offerOf("notes/a.md", c2);
  const before = entries(h);
  const missing = r.one(item);
  assert.equal(missing.outcome, "content-missing");
  assert.deepEqual(missing.missingContent, [c2.hash]);
  assert.equal(entries(h), before, "nothing recorded");
  assert.equal(commitOf(h, item.operationId).length, 0);
  h.hold(c2.bytes);
  const after = r.one(item);
  assert.equal(after.outcome, "conflict-copy", "C2 is preserved as a copy");
  assert.equal(after.file, r1.file);
});

test("FR-069: content lost between the decision and its commit is content-missing, and a retry decides again", () => {
  const h = new Harness().start();
  const a = h.device();
  const r1 = create(a, "notes/a.md", held(h, "C1"));
  const c2 = local("C2");
  h.hold(c2.bytes);
  const r2 = edit(a, r1, c2);
  const r3 = edit(a, r2, held(h, "C3"));
  const r = new Reconciling(h, a);
  const item = offerOf("notes/a.md", c2);
  // The offer reads its facts after the acceptance commit, and its own commit comes next.
  h.before("read-op-facts", () => {
    h.before("commit", () => {
      h.store.setRetentionFloor(VAULT, toSeq(r3.seq));
      assert.equal(h.store.releaseContent(VAULT, c2.hash), true, "retention removes C2");
    });
  });
  const lost = r.one(item);
  assert.equal(lost.outcome, "content-missing", "the pin found C2 gone");
  assert.deepEqual(lost.missingContent, [c2.hash]);
  assert.equal(commitOf(h, item.operationId).length, 1, "the one commit, which failed");
  h.hold(c2.bytes);
  const retried = r.one(item);
  assert.equal(retried.outcome, "conflict-copy", "decided again: re-uploaded bytes match nothing");
});

test("Table K row 6, SP-133: content once recorded at K, whose file was deleted, is held-local and F stays deleted", () => {
  const h = new Harness().start();
  const a = h.device();
  const c1 = held(h, "C1");
  const made = create(a, "notes/a.md", c1);
  remove(a, made);
  const r = new Reconciling(h, a);
  const before = entries(h);
  const result = r.one(offerOf("notes/a.md", c1));
  assert.equal(result.outcome, "held-local");
  assert.equal(result.reason, REMOVED_ON_SERVER);
  assert.equal(entries(h), before);
  assert.equal(live(h).size, 0, "F stays deleted");
});

test("Table K row 7, SP-134: a deleted file's path with content matching no retained revision is committed as a new file", () => {
  const h = new Harness().start();
  const a = h.device();
  const made = create(a, "notes/a.md", held(h, "C1"));
  remove(a, made);
  const r = new Reconciling(h, a);
  const c2 = held(h, "C2");
  const result = r.one(offerOf("notes/a.md", c2));
  assert.equal(result.outcome, "committed");
  assert.notEqual(result.file, made.file, "a new file");
  assert.equal(live(h).get("notes/a.md")?.fileId, result.file);
});

test("Table K row 6, FR-069: content deleted at K before the retention floor is held-local by its delete revision, and F stays deleted", () => {
  const h = new Harness().start();
  const a = h.device();
  const c1 = held(h, "C1");
  const made = create(a, "notes/a.md", c1);
  remove(a, made);
  const later = create(a, "notes/later.md", held(h, "L"));
  // F's live revision now lies below the floor with the delete after it: only the delete is kept.
  h.store.setRetentionFloor(VAULT, toSeq(later.seq));
  const r = new Reconciling(h, a);
  const before = entries(h);
  const result = r.one(offerOf("notes/a.md", c1));
  assert.equal(result.outcome, "held-local");
  assert.equal(result.reason, REMOVED_ON_SERVER);
  assert.equal(entries(h), before);
  assert.equal(live(h).get("notes/a.md"), undefined, "F stays deleted");
  // Near misses: other content there, the same content elsewhere, and a queued operation's offer.
  assert.equal(r.one(offerOf("notes/b.md", c1)).outcome, "committed");
  assert.equal(r.one(offerOf("notes/a.md", c1, { queued: true })).outcome, "committed");
});

test("Table K row 7, FR-069: content the user changed after the delete at K, offered past the retention floor, is committed", () => {
  const h = new Harness().start();
  const a = h.device();
  const made = create(a, "notes/a.md", held(h, "C1"));
  remove(a, made);
  const later = create(a, "notes/later.md", held(h, "L"));
  h.store.setRetentionFloor(VAULT, toSeq(later.seq));
  const r = new Reconciling(h, a);
  const result = r.one(offerOf("notes/a.md", held(h, "C2")));
  assert.equal(result.outcome, "committed");
  assert.notEqual(result.file, made.file, "a new file");
});

test("Table K rows 4 and 5, SP-238, FR-068: an offer from a queued operation never matches history and becomes a copy", () => {
  const h = new Harness().start();
  const a = h.device();
  const c1 = held(h, "C1");
  const made = create(a, "notes/a.md", c1);
  edit(a, made, held(h, "C3"));
  const r = new Reconciling(h, a);
  const result = r.one(offerOf("notes/a.md", c1, { queued: true }));
  assert.equal(result.outcome, "conflict-copy");
  assert.equal(live(h).get(result.copy?.path as string)?.fileId, result.copy?.file);
});

test("Table K rows 6 and 7, SP-312, FR-068: a queued offer of a deleted file's retained content is committed as a new file", () => {
  const h = new Harness().start();
  const a = h.device();
  const c1 = held(h, "C1");
  const made = create(a, "notes/a.md", c1);
  remove(a, made);
  const r = new Reconciling(h, a);
  const result = r.one(offerOf("notes/a.md", c1, { queued: true }));
  assert.equal(result.outcome, "committed");
  assert.equal(live(h).get("notes/a.md")?.fileId, result.file);
});

test("Table K rows 7 and 5, SP-136: two spellings of one new key are committed, then copied", () => {
  const h = new Harness().start();
  const a = h.device();
  const r = new Reconciling(h, a);
  const c2 = held(h, "C2");
  const c3 = held(h, "C3");
  const [first, second] = r.offer([offerOf("Note.md", c2), offerOf("note.md", c3)]).results;
  assert.equal(first?.outcome, "committed");
  assert.equal(second?.outcome, "conflict-copy");
  assert.equal(second?.file, first?.file);
  assert.equal(live(h).size, 2, "both contents are preserved");
});

test("Table K rows 7 and 2, SP-146: two devices offering the same new content make one file", () => {
  const h = new Harness().start();
  const a = new Reconciling(h, h.device());
  const b = new Reconciling(h, h.device("device-b"));
  const c2 = held(h, "C2");
  const first = a.one(offerOf("n.md", c2));
  const second = b.one(offerOf("n.md", c2));
  assert.equal(first.outcome, "committed");
  assert.equal(second.outcome, "already-present");
  assert.equal(second.file, first.file);
  assert.equal(live(h).size, 1);
});

test("Table K row 5, SP-245, FR-073: a path blocked only by a nested file becomes a copy once, however often it is offered", () => {
  const h = new Harness().start();
  const a = h.device();
  const nested = create(a, "projects/x.md", held(h, "X"));
  const r = new Reconciling(h, a);
  const c2 = held(h, "C2");
  const result = r.one(offerOf("projects", c2));
  assert.equal(result.outcome, "conflict-copy");
  assert.equal(result.file, nested.file, "file names the file whose path blocks K");
  const copy = live(h).get(result.copy?.path as string);
  assert.deepEqual(
    copy?.conflictCopyOf,
    { fileId: nested.file, canonicalKey: "projects" },
    "made from the blocking file, at the offered key",
  );
  const before = entries(h);
  const again = r.one(offerOf("projects", c2));
  assert.equal(again.outcome, "already-present");
  assert.deepEqual(again.copy, result.copy);
  assert.equal(entries(h), before, "no second copy");
  assert.equal(live(h).size, 2);
});

test("Table K rows 1 and 1a, SP-296: a rejected path or one outside the synced set is path-rejected, and no file is made", () => {
  const h = new Harness({
    paths: new ScriptedPathPolicy({ rejected: ["bad.md"], outsideSyncedSet: [".trash"] }),
  }).start();
  const r = new Reconciling(h, h.device());
  const c2 = held(h, "C2");
  const [rejected, outside] = r.offer([offerOf("bad.md", c2), offerOf(".trash/n.md", c2)]).results;
  assert.equal(rejected?.outcome, "path-rejected");
  assert.equal(rejected?.reason, "scripted-rejection");
  assert.equal(outside?.outcome, "path-rejected");
  assert.equal(outside?.reason, "outside-synced-set");
  assert.equal(live(h).size, 0);
});

test("FR-025: an offer whose content the server lacks is content-missing and records nothing", () => {
  const h = new Harness().start();
  const r = new Reconciling(h, h.device());
  const c2 = local("never uploaded");
  const item = offerOf("notes/new.md", c2);
  const result = r.one(item);
  assert.equal(result.outcome, "content-missing");
  assert.deepEqual(result.missingContent, [c2.hash]);
  assert.equal(commitOf(h, item.operationId).length, 0);
  h.hold(c2.bytes);
  assert.equal(r.one(item).outcome, "committed", "the retry with the same ID is decided");
});

test("SP-155, FR-067: offers in a reconcile are served without an epoch match, answered in the current epoch", () => {
  const h = new Harness().start();
  const r = new Reconciling(h, h.device());
  const response = r.offer([offerOf("notes/new.md", held(h, "C2"))], E0);
  assert.equal(response.results[0]?.outcome, "committed");
  assert.notEqual(response.epoch, E0);
  assert.equal(response.seen.seq, head(h), "seen is the head after the offers");
});
