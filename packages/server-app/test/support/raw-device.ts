/** A device spoken by hand: it builds each request itself, so a test can send any of them wrongly. */
import { randomBytes } from "node:crypto";
import {
  type ColdStartId,
  type ContentHash,
  coldStartIdFromBytes,
  decodeResponse,
  encodeRequest,
  type JournalPosition,
  type Operation,
  type OperationId,
  operationIdFromBytes,
  type Request,
  type Response,
  type RevisionRef,
  type SignedEpoch,
  type SignedLineage,
  sha256ContentHash,
  toCounter,
  toSeq,
  type VaultPath,
} from "@obsidockd/protocol";
import { type HttpAnswer, type Paired, post } from "./app.js";

const bytes16 = (): Uint8Array => Uint8Array.from(randomBytes(16));
export const newOperationId = (): OperationId => operationIdFromBytes(bytes16());

export const REPORT = {
  queueLength: 0,
  blockedCount: 0,
  heldCount: 0,
  missingCount: 0,
  lastErrorCode: null,
  protocolVersion: 1,
  softwareVersion: "test",
};

export class RawDevice {
  readonly url: string;
  readonly paired: Paired;
  epoch: SignedEpoch | null = null;
  lineage: SignedLineage | null = null;
  cursor: JournalPosition | null = null;
  counter = 0n;
  coldStart: ColdStartId | null = null;

  constructor(url: string, paired: Paired) {
    this.url = url;
    this.paired = paired;
  }

  envelope(): Record<string, unknown> {
    this.counter++;
    return {
      version: 1,
      vault: this.paired.vault,
      epoch: this.epoch,
      nonce: { lineage: this.lineage, counter: toCounter(this.counter) },
      cursor: this.cursor,
      seen: null,
      report: REPORT,
    };
  }

  transferEnvelope(): Record<string, unknown> {
    return {
      version: 1,
      vault: this.paired.vault,
      epoch: this.epoch,
      lineage: this.lineage,
      coldStartId: this.coldStart,
    };
  }

  /** The encoded body of a sequenced request, with the next counter. */
  body(kind: string, fields: Record<string, unknown>): Record<string, unknown> {
    const request = { ...this.envelope(), kind, ...fields } as unknown as Request;
    return encodeRequest(request) as Record<string, unknown>;
  }

  send(body: Record<string, unknown>): Promise<HttpAnswer> {
    return post(`${this.url}/sync/${body.kind}`, body, { token: this.paired.token });
  }

  async ask<K extends Response["kind"]>(
    kind: string,
    expected: K,
    fields: Record<string, unknown> = {},
  ): Promise<Extract<Response, { kind: K }>> {
    return this.read(await this.send(this.body(kind, fields)), expected);
  }

  async askTransfer<K extends Response["kind"]>(
    kind: string,
    expected: K,
    fields: Record<string, unknown>,
  ): Promise<Extract<Response, { kind: K }>> {
    const request = { ...this.transferEnvelope(), kind, ...fields } as unknown as Request;
    return this.read(await this.send(encodeRequest(request) as Record<string, unknown>), expected);
  }

  read<K extends Response["kind"]>(
    answer: HttpAnswer,
    expected: K,
  ): Extract<Response, { kind: K }> {
    if (answer.status !== 200) {
      throw new Error(`HTTP ${answer.status} ${JSON.stringify(answer.body)}`);
    }
    const decoded = decodeResponse(answer.body);
    if (!decoded.ok) throw new Error(decoded.reason);
    const response = decoded.value;
    if (response.kind !== expected) {
      throw new Error(`expected ${expected}, got ${JSON.stringify(answer.body)}`);
    }
    return response as Extract<Response, { kind: K }>;
  }

  async begin(): Promise<void> {
    this.coldStart = coldStartIdFromBytes(bytes16());
    const begun = await this.ask("cold-start-begin", "cold-start-begun", {
      coldStartId: this.coldStart,
      priorLineage: null,
    });
    this.lineage = begun.lineage;
    this.epoch = begun.signedEpoch;
  }

  /** The whole first sync of an empty device, ending with a pull. */
  async join(): Promise<void> {
    await this.begin();
    const page = await this.ask("manifest", "manifest-page", {
      coldStartId: this.coldStart,
      pageToken: null,
    });
    this.cursor = page.snapshot;
    await this.pull();
    this.coldStart = null;
  }

  async pull() {
    const page = await this.ask("pull", "pull-page", { memberOffset: null, pageSize: null });
    this.cursor = page.end;
    return page;
  }

  async upload(bytes: Uint8Array, chunkSize = 64 * 1024): Promise<ContentHash> {
    const hash = sha256ContentHash(bytes);
    const status = await this.askTransfer("upload-status", "upload-status", {
      hash,
      size: bytes.length,
      chunkSize,
    });
    if (status.state === "complete") return hash;
    const count = Math.max(1, Math.ceil(bytes.length / chunkSize));
    for (let index = 0; index < count; index++) {
      if (status.receivedChunks.includes(index)) continue;
      const chunk = bytes.subarray(index * chunkSize, (index + 1) * chunkSize);
      const result = await this.askTransfer("upload-chunk", "upload-chunk", {
        hash,
        index,
        chunkHash: sha256ContentHash(chunk),
        bytes: Buffer.from(chunk).toString("base64"),
      });
      if (!result.accepted) throw new Error("a chunk was not accepted");
    }
    return hash;
  }

  async push(operations: readonly Operation[]) {
    return this.ask("push", "push-result", { operations });
  }

  async create(path: string, text: string) {
    const bytes = new TextEncoder().encode(text);
    const hash = await this.upload(bytes);
    const operation = createOperation(path, hash, bytes.length);
    const response = await this.push([operation]);
    return { operation, hash, result: response.results[0], response };
  }
}

export function createOperation(path: string, hash: ContentHash, size: number): Operation {
  return {
    kind: "create",
    operationId: newOperationId(),
    envelope: null,
    path: path as VaultPath,
    content: { hash, size },
  };
}

export function editOperation(
  file: string,
  base: RevisionRef,
  hash: ContentHash,
  size: number,
): Operation {
  return {
    kind: "edit",
    operationId: newOperationId(),
    envelope: null,
    file,
    base,
    content: { hash, size },
  } as Operation;
}

export function deleteOperation(file: string, base: RevisionRef): Operation {
  return {
    kind: "delete",
    operationId: newOperationId(),
    envelope: null,
    file,
    base,
    movedOutOfSyncedSet: false,
  } as Operation;
}

export const seqOf = (value: number) => toSeq(BigInt(value));
