import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ColdStartBeginResponse,
  type FileId,
  fileIdFromBytes,
  type ManifestPage,
  type OperationId,
  type Response,
  type RevisionId,
  revisionIdFromBytes,
  type SequencedRequest,
  type SignedLineage,
  toByteSize,
  toSafeCount,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { manifestToken, readManifestToken } from "#src/cold-start.js";
import { genesis, nextCheck } from "#src/journal/chain.js";
import { verifyPosition } from "#src/journal/positions.js";
import { buildEntry, buildRevision, presentable } from "#src/journal/revisions.js";
import type { Vault } from "#src/ports/index.js";
import { type Device, Harness, LINEAGE_A } from "./support/harness.js";
import {
  begin,
  createOp,
  E1,
  editOp,
  manifest,
  PORT,
  type Signer,
  VAULT,
  wire,
} from "./support/requests.js";

function show(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}` : v));
}

let nextOp = 1;
function freshOp(): OperationId {
  const bytes = Buffer.alloc(16, 0xcd);
  bytes.writeUInt16BE(nextOp++, 14);
  return bytes.toString("base64url") as OperationId;
}

interface Made {
  readonly file: FileId;
  readonly revision: RevisionId;
  readonly path: string;
}

/** Creates `count` files in pushes of at most 500 operations. */
function createMany(h: Harness, a: Device, count: number, bytes = "same"): Made[] {
  const content = utf8Encode(bytes);
  const hash = h.hold(content);
  const made: Made[] = [];
  for (let from = 0; from < count; from += 500) {
    const paths = Array.from({ length: Math.min(500, count - from) }, (_, i) => `f/${from + i}.md`);
    const results = a.push(paths.map((p) => createOp(freshOp(), p, hash, content.length))).results;
    for (const [i, r] of results.entries()) {
      made.push({
        file: r.file as FileId,
        revision: r.revision?.revision as RevisionId,
        path: paths[i] as string,
      });
    }
  }
  return made;
}

/**
 * Seeds `count` live files in one journal entry, built by the server's own journal code. Pushing
 * thousands of creates would make the test about pushing, as scenarios' journal seed notes.
 */
function seedFiles(h: Harness, count: number): void {
  const bytes = utf8Encode("seed");
  const hash = h.hold(bytes);
  const vault = h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT) as Vault;
  const seq = toSeq(vault.nextSeq);
  const operationId = freshOp();
  const built = Array.from({ length: count }, (_, i) => {
    const id = new Uint8Array(16).fill(0xee);
    new DataView(id.buffer).setUint32(12, i);
    const at = `seed/${i}.md` as VaultPath;
    return buildRevision({
      vault: VAULT,
      before: null,
      latest: null,
      revisionId: revisionIdFromBytes(id.map((b, j) => (j === 0 ? 0xef : b))),
      fileId: fileIdFromBytes(id),
      path: at,
      canonicalKey: h.config.paths.canonicalKey(at),
      contentHash: hash,
      size: toByteSize(bytes.length),
      state: "live",
      changes: ["content", "path"],
      origin: "web",
      operationId,
      seq,
      base: null,
    });
  });
  const revisions = built.map((b) => b.revision);
  const entry = buildEntry({ vault: VAULT, seq, kind: "create", operationId, revisions });
  const check = nextCheck(vault.headCheck, presentable(entry, revisions, E1));
  const receipt = h.store.commit({
    vault: VAULT,
    expect: {
      head: vault.head,
      files: built.map((b) => ({ file: b.file.fileId, latestRevision: "absent" })),
    },
    vaultUpdate: {
      nextSeq: toSeq(seq + 1n),
      head: seq,
      headCheck: check,
      entryCount: toSafeCount(vault.entryCount + 1),
    },
    entry,
    revisions,
    files: built.map((b) => b.file),
    position: { vaultId: VAULT, seq, check },
  });
  assert.equal(typeof receipt, "object", show(receipt));
}

/** A device in a cold-start reconcile, sending manifest requests in its new lineage. */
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
    const named = a.sign.lineage(LINEAGE_A);
    const body = wire(begin(a.sign, { lineage: named, priorLineage: named, counter: 1n }));
    const answer = h.request(body, a.token)[0] as ColdStartBeginResponse;
    assert.equal(answer.kind, "cold-start-begun", show(answer));
    this.lineage = answer.lineage;
  }

  request(pageToken: string | null, cursorSeq: bigint | null = null): Response {
    this.counter++;
    const base = manifest(this.sign, {
      lineage: this.lineage,
      counter: this.counter,
      cursor: cursorSeq === null ? null : this.sign.position(cursorSeq, genesis(VAULT)),
    });
    const body = wire({ ...base, pageToken } as SequencedRequest);
    const responses = this.h.request(body, this.token);
    assert.equal(responses.length, 1);
    return responses[0] as Response;
  }

  page(pageToken: string | null): ManifestPage {
    const response = this.request(pageToken);
    assert.equal(response.kind, "manifest-page", show(response));
    return response as ManifestPage;
  }
}

test("FR-075: a manifest page lists each live file's ID, path, revision, hash, size and last sequence", () => {
  const h = new Harness().start();
  const a = h.device();
  const made = createMany(h, a, 3);
  const r = new Reconciling(h, a);
  const page = r.page(null);
  assert.equal(page.totalFiles, 3);
  assert.equal(page.nextPageToken, null, "one page holds them all");
  assert.equal(page.epoch, E1);
  assert.equal(
    verifyPosition(PORT, { vault: VAULT, device: "device-a" }, page.snapshot),
    true,
    "the snapshot is a signed position",
  );
  const byFile = new Map(page.files.map((f) => [f.file, f]));
  for (const m of made) {
    const listed = byFile.get(m.file);
    assert.ok(listed !== undefined, `${m.path} is listed`);
    assert.equal(listed.path, m.path);
    assert.deepEqual(listed.revision, { revision: m.revision, epoch: E1 });
    assert.equal(listed.size, 4);
    assert.ok(listed.lastSeq <= page.snapshot.seq && listed.lastSeq > 0n);
    assert.equal(listed.hash, h.hold(utf8Encode("same")));
  }
});

test("FR-121, SP-148: every page of one manifest describes the same snapshot, whatever commits land between pages", () => {
  const h = new Harness().start();
  const a = h.device();
  const made = createMany(h, a, 150);
  const r = new Reconciling(h, a);
  const first = r.page(null);
  assert.equal(first.totalFiles, 150);
  assert.ok(first.nextPageToken !== null, "more than one page");
  const snapshot = first.snapshot;

  // B commits sequence 121's equivalent: an edit of a listed file and a new file.
  const b = h.device("device-b");
  b.pullAll();
  const edited = made[made.length - 1] as Made;
  const hash = h.hold(utf8Encode("changed"));
  b.push([editOp(freshOp(), edited.file, edited.revision, hash, 7)]);
  b.push([createOp(freshOp(), "late.md", hash, 7)]);

  const pages = [first];
  let token: string | null = first.nextPageToken;
  while (token !== null) {
    const page = r.page(token);
    assert.equal(page.snapshot.seq, snapshot.seq, "the same snapshot position");
    assert.equal(page.snapshot.check, snapshot.check);
    assert.equal(page.totalFiles, 150, "the total of that snapshot");
    pages.push(page);
    token = page.nextPageToken;
  }
  const listed = pages.flatMap((p) => p.files);
  assert.equal(listed.length, 150);
  assert.equal(new Set(listed.map((f) => f.file)).size, 150, "each file once");
  assert.ok(!listed.some((f) => f.path === "late.md"), "a later create is not in the snapshot");
  const last = listed.find((f) => f.file === edited.file);
  assert.equal(last?.revision.revision, edited.revision, "a later edit is not in the snapshot");

  // A new manifest starts at the new head.
  const fresh = r.page(null);
  assert.ok(fresh.snapshot.seq > snapshot.seq);
  assert.equal(fresh.totalFiles, 151);
});

test("FR-075, SP-149: the first page states the total, and an interrupted read continues from the next unread page", () => {
  const h = new Harness().start();
  const a = h.device();
  seedFiles(h, 8312);
  const r = new Reconciling(h, a);
  const first = r.page(null);
  assert.equal(first.totalFiles, 8312);
  const second = r.page(first.nextPageToken);
  // The device was interrupted after the second page and continues from its token.
  const third = r.page(second.nextPageToken);
  const thirdAgain = r.page(second.nextPageToken);
  assert.deepEqual(
    thirdAgain.files.map((f) => f.file),
    third.files.map((f) => f.file),
  );
  const seen = new Set([...first.files, ...second.files, ...third.files].map((f) => f.file));
  assert.equal(seen.size, first.files.length + second.files.length + third.files.length);
  let total = seen.size;
  let token = third.nextPageToken;
  while (token !== null) {
    const page = r.page(token);
    assert.equal(page.totalFiles, 8312);
    total += page.files.length;
    token = page.nextPageToken;
  }
  assert.equal(total, 8312, "every file is listed once across the pages");
});

test("FR-121: a snapshot the server can no longer serve is answered snapshot-expired", () => {
  const h = new Harness().start();
  const a = h.device();
  createMany(h, a, 150);
  const r = new Reconciling(h, a);
  const first = r.page(null);
  const b = h.device("device-b");
  b.pullAll();
  b.push([createOp(freshOp(), "later.md", h.hold(utf8Encode("later")), 5)]);
  h.store.expireSnapshotsBelow(VAULT, toSeq(first.snapshot.seq + 1n));
  const response = r.request(first.nextPageToken);
  assert.equal(response.kind, "snapshot-expired", show(response));
  assert.equal(response.epoch, E1, "the answer carries the current epoch");
  // The device begins again, and a new manifest is served from the new head.
  const again = r.page(null);
  assert.ok(again.snapshot.seq > first.snapshot.seq);
});

test("FR-121: a page token naming another position is answered snapshot-expired, never a page of a different snapshot", () => {
  const h = new Harness().start();
  const a = h.device();
  createMany(h, a, 150);
  const r = new Reconciling(h, a);
  const first = r.page(null);
  const parsed = readManifestToken(first.nextPageToken as string);
  assert.ok(parsed !== null);
  // The same store position, presented under a history check it never had.
  const forged = manifestToken({ seq: parsed.seq, check: genesis("other") }, parsed.inner);
  assert.equal(r.request(forged).kind, "snapshot-expired");
  assert.equal(r.request("not-a-token").kind, "snapshot-expired");
});

test("FR-061: a manifest request declares no cursor, because checks 8 and 10 skip it", () => {
  const h = new Harness().start();
  const a = h.device();
  createMany(h, a, 1);
  const r = new Reconciling(h, a);
  r.request(null, 0n);
  const record = h.store.readRequestFacts({
    vault: VAULT,
    device: "device-a",
    epochs: [],
    lineages: [],
    positions: [],
    coldStartId: null,
  }).device;
  assert.equal(record?.lastDeclaredCursor, null);
  assert.equal(record?.lastCounter, r.counter, "the counter is still recorded");
});
