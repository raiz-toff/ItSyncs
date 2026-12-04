/**
 * A scripted server for cold-start tests. It answers begin, manifest pages, offers and transfers
 * the way the wire contract states, from a list of live files and a scripted offer decision, so the
 * device's reconcile can be driven end to end without the server's offer handling (T153, T154).
 */
import assert from "node:assert/strict";
import type {
  ColdStartId,
  ContentHash,
  EpochId,
  FileId,
  JournalPosition,
  ManifestPage,
  OperationResult,
  ReconcileOffer,
  Response,
  RevisionRef,
  SequencedRequest,
  SignedLineage,
  TransferRequest,
  VaultPath,
} from "@obsidockd/protocol";
import { E1, hashOf, pos, type Rig, rev, seq, TAG, text } from "./harness.js";

export interface ServedFile {
  readonly file: FileId;
  readonly path: VaultPath;
  readonly revision: string;
  readonly content: string;
  readonly lastSeq: number;
}

function base(epoch: EpochId, counter: SequencedRequest["nonce"]["counter"] | null) {
  return { version: 1, epoch, signedEpoch: { epoch, tag: TAG }, requestCounter: counter };
}

export class ReconcileServer {
  epoch: EpochId = E1;
  files: ServedFile[] = [];
  snapshot: JournalPosition = pos(120);
  head: JournalPosition = pos(120);
  pageSize = 100;
  /** Contents served by hash, beyond the live files: retained history and uploaded content. */
  readonly held = new Map<ContentHash, string>();
  readonly requests: SequencedRequest[] = [];
  readonly offers: ReconcileOffer[] = [];
  /**
   * The decision of each operation ID. An offer sent again under a decided ID is answered from
   * here and decided once only (FR-073); it is listed in `repeats`, not in `offers`.
   */
  readonly records = new Map<string, OperationResult>();
  readonly repeats: ReconcileOffer[] = [];
  readonly begins: { coldStartId: ColdStartId; priorLineage: SignedLineage | null }[] = [];
  readonly uploads: ContentHash[] = [];
  /** Decides each offer. The default commits it as a new file. */
  decide: (offer: ReconcileOffer) => OperationResult = (offer) => this.commit(offer);
  /** Answers a request instead of the scripted server, when it returns a response. */
  override: (request: SequencedRequest) => Response | null = () => null;
  #nextFile = 1;
  #nextSeq = 121;

  lineage(id = "L2"): SignedLineage {
    return { lineage: id as never, epoch: this.epoch, tag: TAG };
  }

  /** Table K row 7: a new file at the offered path. */
  commit(offer: ReconcileOffer): OperationResult {
    const file = `N${this.#nextFile++}` as FileId;
    const at = this.#nextSeq++;
    const revision: RevisionRef = rev(`NR${at}`, this.epoch);
    const content = this.held.get(offer.content.hash) ?? "";
    this.files.push({ file, path: offer.path, revision: `NR${at}`, content, lastSeq: at });
    this.head = pos(at, `c${at}`, this.epoch);
    return {
      operationId: offer.operationId,
      outcome: "committed",
      revision,
      position: this.head,
      file,
      currentPath: offer.path,
      contentHash: offer.content.hash,
    };
  }

  /** Table K row 5: the offered content becomes a conflict copy. */
  conflictCopy(offer: ReconcileOffer, original: FileId): OperationResult {
    const file = `CC${this.#nextFile++}` as FileId;
    const at = this.#nextSeq++;
    const copyPath = `${offer.path}.copy-${at}` as VaultPath;
    this.files.push({
      file,
      path: copyPath,
      revision: `CR${at}`,
      content: this.held.get(offer.content.hash) ?? "",
      lastSeq: at,
    });
    this.head = pos(at, `c${at}`, this.epoch);
    return {
      operationId: offer.operationId,
      outcome: "conflict-copy",
      copy: { file, path: copyPath, revision: rev(`CR${at}`, this.epoch) },
      contentHash: offer.content.hash,
      position: this.head,
      file: original,
    };
  }

  respond(request: SequencedRequest): Response {
    this.requests.push(request);
    const scripted = this.override(request);
    if (scripted !== null) return scripted;
    const counter = request.nonce.counter;
    switch (request.kind) {
      case "cold-start-begin":
        this.begins.push({ coldStartId: request.coldStartId, priorLineage: request.priorLineage });
        return { ...base(this.epoch, counter), kind: "cold-start-begun", lineage: this.lineage() };
      case "manifest": {
        const offset = request.pageToken === null ? 0 : Number(request.pageToken);
        const files = this.files.slice(offset, offset + this.pageSize);
        const next = offset + this.pageSize < this.files.length ? offset + this.pageSize : null;
        const page: ManifestPage = {
          ...base(this.epoch, counter),
          kind: "manifest-page",
          snapshot: this.snapshot,
          totalFiles: this.files.length,
          files: files.map((f) => ({
            file: f.file,
            path: f.path,
            revision: rev(f.revision, this.epoch),
            hash: hashOf(f.content),
            size: text(f.content).length,
            lastSeq: seq(f.lastSeq),
          })),
          nextPageToken: next === null ? null : String(next),
        };
        return page;
      }
      case "offer": {
        const results = request.offers.map((offer) => {
          const recorded = this.records.get(offer.operationId);
          if (recorded !== undefined) {
            this.repeats.push(offer);
            return recorded;
          }
          this.offers.push(offer);
          if (!this.held.has(offer.content.hash) && !this.#isLive(offer.content.hash)) {
            return {
              operationId: offer.operationId,
              outcome: "content-missing" as const,
              missingContent: [offer.content.hash],
            };
          }
          const decided = this.decide(offer);
          this.records.set(offer.operationId, decided);
          return decided;
        });
        return { ...base(this.epoch, counter), kind: "offer-result", results, seen: this.head };
      }
      default:
        throw new Error(`a reconcile sent ${request.kind}`);
    }
  }

  #isLive(hash: ContentHash): boolean {
    return this.files.some((f) => hashOf(f.content) === hash);
  }

  /** Serves downloads by revision and takes uploads whole, as one chunk. */
  transfer(request: TransferRequest, rig: Rig): Response | null {
    const head = { version: 1, epoch: this.epoch, signedEpoch: null, requestCounter: null };
    if (request.kind === "download") {
      assert.notEqual(request.coldStartId, null, "FR-095: a reconcile transfer names its ID");
      const source = request.source;
      const found =
        "revision" in source
          ? this.files.find((f) => f.revision === source.revision.revision)?.content
          : undefined;
      if (found === undefined) return { ...head, kind: "download-not-held" };
      const bytes = text(found);
      return {
        ...head,
        kind: "download",
        hash: hashOf(found),
        offset: request.offset,
        totalSize: bytes.length,
        bytes: Buffer.from(bytes.slice(request.offset, request.offset + request.length)).toString(
          "base64",
        ),
      };
    }
    if (request.kind === "upload-status") {
      return { ...head, kind: "upload-status", state: "open", receivedChunks: [] };
    }
    if (request.kind === "upload-chunk") {
      const bytes = rig.store.readStaged(request.hash);
      if (bytes !== null) this.held.set(request.hash, new TextDecoder().decode(bytes));
      this.uploads.push(request.hash);
      return {
        ...head,
        kind: "upload-chunk",
        accepted: true,
        state: "complete",
        receivedChunks: [0],
      };
    }
    return null;
  }

  /** Answers every request the device sends until it waits for nothing, or `until` holds. */
  drive(rig: Rig, until: () => boolean = () => false): void {
    rig.respondTransfer = (request) => this.transfer(request, rig);
    for (let guard = 0; guard < 2_000; guard++) {
      if (until()) return;
      if (rig.state.awaiting === null) return;
      const request = rig.lastSent();
      rig.input({ kind: "response", response: this.respond(request) });
    }
    throw new Error("the reconcile never settled");
  }
}

/** A device in the cold-start phase whose begin has been sent, from a store that was lost. */
export function lostDevice(rig: Rig): Rig {
  rig.boot();
  assert.equal(rig.state.phase.kind, "cold-start");
  return rig;
}

export function served(
  file: string,
  path: string,
  content: string,
  revision = `R-${file}`,
  lastSeq = 100,
): ServedFile {
  return {
    file: file as FileId,
    path: path as VaultPath,
    revision,
    content,
    lastSeq,
  };
}
