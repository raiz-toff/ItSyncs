# Contract: Wire Protocol

**Package**: `@obsidockd/protocol` (MIT)

This contract defines protocol messages independently of transport. In this feature the messages travel through the simulated network. `device-pairing-and-auth` and `packaging-and-deploy` carry the same bytes over HTTPS later.

## 1. Encoding

| Rule | Statement |
|---|---|
| **W1** | Messages are UTF-8 JSON objects |
| **W2** | `Seq` and `Counter` values are decimal strings, never JSON numbers. See [data-model.md](../data-model.md#11-numbers) |
| **W3** | Every other number must pass `Number.isSafeInteger` and be non-negative |
| **W4** | Unknown fields are ignored, so a newer peer can add fields without breaking an older one. Exception: in a cold-start request, a field or operation naming a base revision, delete or move is never ignored. Check 11 treats it as well formed so that check 12 rejects it with `cold-start-violation` |
| **W5** | Digests and tags use the canonical byte encoding in section 8, never the JSON text |
| **W6** | No message carries a device timestamp (FR-008) |

## 2. Protocol versions

```ts
export const PROTOCOL_VERSION_CURRENT = 1;
export const PROTOCOL_VERSION_PREVIOUS: number | null = null; // none exists at first release

export interface VersionCodec {
  readonly version: number;
  decodeRequest(raw: unknown): DecodedRequest;
  encodeResponse(response: Response): unknown;
  presentEntry(entry: JournalEntry): unknown;
  canRepresent(entry: JournalEntryDraft): boolean;
}
```

- Every request and response other than a hint states `version` (FR-086).
- The server accepts the versions in its `VersionRegistry`, and rejects any other with `version-unsupported`, naming the supported versions (FR-088).
- Scenario tests and the kernel's `mixed-version` profile register a synthetic version 0 codec for the N-1 scenarios. It lives in `packages/sim-kernel/src/testing/version-zero.ts`, and no shipped package imports it.

## 3. Request envelope

```ts
export interface SequencedEnvelope {
  version: number;
  kind: "push" | "pull" | "report" | "confirm-held" | "cold-start-begin" | "manifest" | "offer";
  vault: VaultId;
  epoch: SignedEpoch | null;       // null only before a first reconcile
  nonce: { lineage: SignedLineage | null; counter: Counter };
  cursor: JournalPosition | null;
  seen: JournalPosition | null;
  report: DeviceReport;
}

export interface DeviceReport {
  queueLength: number;
  blockedCount: number;
  heldCount: number;
  missingCount: number;
  lastErrorCode: string | null;
  protocolVersion: number;
  softwareVersion: string;
}
```

The token travels in the transport's authentication header, so it is outside the message body.

**Two-stage decoding.** Stage 1 reads the envelope fields Table R needs and treats anything unreadable as absent or unauthentic. Stage 2 validates the full body at check 11. A request that fails stage 2 is rejected with `envelope-unsupported`, as Table R row 11 specifies.

## 4. Requests

```ts
export interface PushRequest extends SequencedEnvelope {
  kind: "push";
  operations: Operation[];
}
export interface PullRequest extends SequencedEnvelope {
  kind: "pull";
  memberOffset: number | null;
  pageSize: number | null;
}
export interface ReportRequest extends SequencedEnvelope {
  kind: "report";
}
export interface ConfirmHeldRequest extends SequencedEnvelope {
  kind: "confirm-held";
  hashes: ContentHash[];
} // FR-138
export interface ColdStartBeginRequest extends SequencedEnvelope {
  kind: "cold-start-begin";
  coldStartId: ColdStartId;
  priorLineage: SignedLineage | null;
}
export interface ManifestRequest extends SequencedEnvelope {
  kind: "manifest";
  coldStartId: ColdStartId;
  pageToken: string | null;
}
export interface OfferRequest extends SequencedEnvelope {
  kind: "offer";
  coldStartId: ColdStartId;
  offers: ReconcileOffer[];
}
```

### 4.1 Operations

```ts
interface OperationBase {
  operationId: OperationId;
  envelope: null;
}

export type Operation =
 | (OperationBase & { kind: "create"; path: VaultPath; content: ContentRef })
 | (OperationBase & { kind: "edit"; file: FileId; base: RevisionRef; content: ContentRef })
 | (OperationBase & {
      kind: "merge";
      file: FileId;
      base: RevisionRef;
      deviceVersion: ContentRef;
      merged: ContentRef;
    })
 | (OperationBase & {
      kind: "conflict-copy";
      file: FileId;
      base: RevisionRef;
  content: ContentRef;
    })
 | (OperationBase & { kind: "move"; file: FileId; base: RevisionRef; toPath: VaultPath })
 | (OperationBase & {
      kind: "folder-move";
      members: { file: FileId; base: RevisionRef; toPath: VaultPath }[];
    })
 | (OperationBase & {
      kind: "delete";
      file: FileId;
      base: RevisionRef;
      movedOutOfSyncedSet: boolean;
    });

export interface ReconcileOffer extends OperationBase {
  kind: "reconcile-offer";
  path: VaultPath;
  content: ContentRef;
  fromQueuedOperation: boolean;
}

export interface ContentRef {
  hash: ContentHash;
  size: number;
}
```

- File content never travels inside a push. It moves through the transfer requests in section 7. A push names content by hash, and the server replies `content-missing` when it lacks it (FR-025).
- A non-null `envelope` is rejected with `envelope-unsupported` (FR-092).

## 5. Responses

```ts
interface ResponseBase {
  version: number;
  epoch: EpochId;                     // always present, on every response (FR-017)
  signedEpoch: SignedEpoch | null;    // null when the token identified no device, or while held with an unusable secret
  requestCounter: Counter | null;     // lets the device match the response (FR-014)
}

export interface PushResponse extends ResponseBase {
  kind: "push-result";
  results: OperationResult[];
  seen: JournalPosition;   // the head when the response was built
}

export interface OfferResponse extends ResponseBase {
  kind: "offer-result";
  results: OperationResult[]; // one per offer, in the listed order
  seen: JournalPosition;   // the head when the response was built
}

export interface ReportResponse extends ResponseBase {
  kind: "report-accepted";
  seen: JournalPosition;   // the head when the response was built
}

export interface ConfirmHeldResponse extends ResponseBase {
  kind: "held-confirmation";
  results: { hash: ContentHash; state: "held" | "not-held" }[]; // 'held' means the content is pinned (FR-138)
  seen: JournalPosition;   // the head when the response was built
}

export interface OperationResult {
  operationId: OperationId;
  outcome: Outcome;
  revision?: RevisionRef;
  contentHash?: ContentHash;
  deviceVersionRevision?: RevisionRef;  // for merged
  position?: JournalPosition;
  file?: FileId;
  currentPath?: VaultPath;
  copy?: { file: FileId; path: VaultPath; revision: RevisionRef };
  holdId?: HoldId;
  skippedMembers?: FileId[];
  collidingPaths?: VaultPath[];
  missingContent?: ContentHash[];
  reason?: string;
}
```

**Fields each outcome must carry.**

| Outcome | Required fields |
|---|---|
| `committed` | `revision`, `position`, `file`, `currentPath`, and `contentHash` for content operations. `skippedMembers` for a folder move |
| `already-present` | `revision` and `file`, or `copy` when it names a conflict copy. `contentHash` and `currentPath` |
| `merged` | `revision`, `deviceVersionRevision`, `contentHash`, `position`, `file`, `currentPath` |
| `conflict-copy` | `copy`, `contentHash`, `position`, and `file`, which names the original file the copy was made from |
| `revived` | `revision`, `contentHash`, `position`, `file`, `currentPath` |
| `matched-history` | `revision`, `contentHash`, `file`, `currentPath` |
| `held-local` | `reason` |
| `delete-held` | `holdId`, `file` |
| `delete-stale` | `revision`, `position`, `file`, `currentPath` |
| `move-stale` | `file`, and `currentPath` unless the file is deleted |
| `stale` | `revision`, `file` |
| `merge-rejected`, `path-rejected`, `not-representable`, `retry-later` | `reason` |
| `path-collision` | `collidingPaths` |
| `content-missing` | `missingContent` |
| `base-unknown`, `operation-id-reused` | None |

```ts
export interface PresentedEntry {
  kind: JournalEntryKind;
  seq: Seq;
  file: FileId | null;   // set on conflict-note and hold-resolved entries
  revisions: {
    file: FileId;
    revision: RevisionRef;
  hash: ContentHash;
    size: number;
  path: VaultPath;
    state: "live" | "deleted";
    changes: ("content" | "path")[];
    role: "current" | "device-version" | "merged";
  }[];
  members: { file: FileId; revision: RevisionRef; fromPath: VaultPath; toPath: VaultPath }[];
  holdId: HoldId | null;
  autoMerged: boolean;
  envelope: null;
}

export interface PullPage extends ResponseBase {
  kind: "pull-page";
  start: JournalPosition;
  end: JournalPosition;
  entries: PresentedEntry[];
  more: boolean;
  remainingBeforePage: number;   // a count of entries, never a subtraction
  head: JournalPosition;
  floor: Seq;
  continuation: { seq: Seq; memberOffset: number } | null;
}

export interface ManifestPage extends ResponseBase {
  kind: "manifest-page";
  snapshot: JournalPosition;
  totalFiles: number;
  files: {
    file: FileId;
  path: VaultPath;
    revision: RevisionRef;
  hash: ContentHash;
    size: number;
    lastSeq: Seq;
  }[];
  nextPageToken: string | null;
}

export interface ManifestSnapshotExpired extends ResponseBase {
  kind: "snapshot-expired";
} // the device begins again (FR-121)

export interface ColdStartBeginResponse extends ResponseBase {
  kind: "cold-start-begun";
  lineage: SignedLineage;
}

export interface Rejection extends ResponseBase {
  kind: "rejection";
  code: RejectionCode;
  reason?: string;
  supportedVersions?: number[];
}
```

**Paging rule.** While a folder move's members span pages, `end` equals `start`, and `continuation` names the position inside that entry. The cursor advances only on the page that delivers the last member (FR-054).

## 6. Codes

```ts
export type RejectionCode =
 | "version-unsupported"
 | "not-authorized"
 | "device-suspended"
 | "sync-unavailable"
 | "identity-conflict"
 | "cursor-outside-history"
 | "epoch-mismatch"
 | "nonce-regressed"
 | "request-duplicate"
 | "cursor-expired"
 | "cursor-regressed"
 | "envelope-unsupported"
 | "cold-start-violation";

export type Outcome =
 | "committed"
 | "already-present"
 | "merged"
 | "conflict-copy"
 | "revived"
 | "matched-history"
 | "held-local"
 | "delete-held"
 | "delete-stale"
 | "move-stale"
 | "stale"
 | "merge-rejected"
 | "path-collision"
 | "path-rejected"
 | "not-representable"
 | "base-unknown"
 | "operation-id-reused"
 | "content-missing"
 | "retry-later";
```

`identity-conflict` carries `reason` of `unverified-value` or `superseded-lineage`. `sync-unavailable` carries the hold's reason, or `plain-file-pending` for a vault whose committed plain-file changes are not finished (FR-135). `retry-later` carries `copy-path-exhausted` when no conflict-copy path is free (FR-133). `path-rejected` carries `outside-synced-set` when the path interface reports a target outside the vault's synced set (Table C row 1a, Table B row 2), so that the device resends such a folder move as explicit deletes (FR-033, FR-044). Classes for each outcome are in Table O of the spec and are exported as data from `protocol`.

**Acknowledgement test (FR-040).** A device treats a result as an acknowledgement only when all of these hold:

1. The response's epoch equals the epoch the device holds, or the epoch its reconcile began under.
2. The result names the queued operation ID.
3. The outcome is in the Acknowledging class.
4. The named revision's content hash equals the hash of the queued content.

## 7. Transfer requests, capabilities and hints

```ts
interface TransferEnvelope {
  version: number;
  vault: VaultId;
  epoch: SignedEpoch | null;
  lineage: SignedLineage | null;
  coldStartId: ColdStartId | null;   // in place of a matching epoch during a reconcile
}

export interface UploadStatusRequest extends TransferEnvelope {
  kind: "upload-status";
  hash: ContentHash;
  size: number;
  chunkSize: number;
}
export interface UploadChunkRequest extends TransferEnvelope {
  kind: "upload-chunk";
  hash: ContentHash;
  index: number;
  chunkHash: ContentHash;
  bytes: string;
}
export interface DownloadRequest extends TransferEnvelope {
  kind: "download";
  source: { hash: ContentHash } | { file: FileId; current: true } | { revision: RevisionRef };
  offset: number;
  length: number;
}

export interface UploadStatusResponse extends ResponseBase {
  kind: "upload-status";
  state: "open" | "complete" | "expired";
  receivedChunks: number[];           // the device sends only the rest (FR-096)
}
export interface UploadChunkResponse extends ResponseBase {
  kind: "upload-chunk";
  accepted: boolean;                  // false when the chunk's hash did not verify (FR-097)
  state: "open" | "complete" | "expired" | "assembled-hash-mismatch";
  receivedChunks: number[];
}
export interface DownloadResponse extends ResponseBase {
  kind: "download";
  hash: ContentHash;
  offset: number;
  totalSize: number;
  bytes: string;
  current?: { revision: RevisionRef; path: VaultPath; state: "live" | "deleted" }; // when the current revision was requested
}
export interface DownloadNotHeldResponse extends ResponseBase {
  kind: "download-not-held";
} // the vault does not hold what the source names (FR-049)

export interface CapabilitiesRequest {
  kind: "capabilities";
  version: number;
}

export interface CapabilitiesResponse {
  version: number;
  epoch: EpochId;
  currentVersion: number;
  previousVersion: number | null;
  chunkSize: number;
  singleHost: true;   // FR-093, FR-094
}

export interface Hint {
  kind: "hint";
  vault: VaultId;
  epoch: EpochId;
  head: Seq;
} // nothing else (FR-102)
```

Transfer rejections use the same `Rejection` message as sequenced requests. A download whose source names content the vault does not hold, or a revision or file it does not know, is answered `download-not-held`, never a `download` with no bytes. The device counts that answer as a failed attempt under FR-049. A deleted current revision is still answered as a `download` with `current`, because applying a delete needs no content. A `download` answer to a current-revision source always carries `current`, and the device treats one without it as a failed attempt, so an answer can never stand in for the empty content (FR-053, FR-136). Chunk bytes are base64 in JSON in this transport-neutral form. The real transport may carry them as binary, as long as the same fields and checks apply.

## 8. Canonical byte encoding

Used for digests and tags only.

| Value | Encoding |
|---|---|
| Domain label | UTF-8 bytes of `obsidockd/v1/<name>`, length-prefixed |
| String | 4-byte big-endian length, then UTF-8 bytes |
| `Seq`, `Counter` | 8 bytes, big-endian |
| Safe integer | 8 bytes, big-endian |
| Boolean | 1 byte, 0 or 1 |
| Absent or null | 1 byte, 0 |
| Present optional | 1 byte, 1, then the value |
| Array | 4-byte big-endian count, then each element |
| Record | Fields in the order listed in `protocol`, never sorted at run time |

`lastRequestDigest` is the SHA-256 of a request's canonical encoding, with the nonce and all other fields included (FR-059).
