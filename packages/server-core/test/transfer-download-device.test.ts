/**
 * P3-C1 across components: the real server's "not held" answer, run through the real device.
 *
 * The device's own tests answer downloads with a double. Here every request the real device
 * machine sends goes, through the real codec, to the real server machine, and every answer comes
 * back the same way. When the server does not hold what a download names, the device must keep its
 * file, record a blocked item and still pass the entry (FR-049, FR-053, FR-136).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type DeviceEffect, type DeviceInput, deviceMachine } from "@obsidockd/device-core";
import {
  InMemoryDeviceStore,
  LocalVaultDouble,
  ScriptedDeviceCapabilities,
  Sha256ContentHasher,
} from "@obsidockd/device-core/testing";
import {
  type Binding,
  type ContentHash,
  type Counter,
  decodeResponse,
  defaultVersionRegistry,
  encodeResponse,
  type FileId,
  type Response,
  type RevisionId,
  type SequencedRequest,
  sha256ContentHash,
  type TransferRequest,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { RevisionSuffixCopyPath, ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import { type Device, Harness } from "./support/harness.js";
import { createOp, E1, editOp, opId, VAULT, wire } from "./support/requests.js";

const A_MD = "a.md" as VaultPath;
const C1 = "content one";
const C2 = "content two";
const text = (value: string) => utf8Encode(value);
const hashOf = (value: string) => sha256ContentHash(text(value));

/** What crosses the wire: encoded, through JSON, and decoded again. */
function overTheWire(response: Response): Response {
  const decoded = decodeResponse(
    JSON.parse(
      JSON.stringify(encodeResponse(response), (_k, v) => (typeof v === "bigint" ? `${v}` : v)),
    ),
  );
  assert.ok(decoded.ok, decoded.ok ? "" : decoded.reason);
  return decoded.value;
}

/**
 * The vault cannot serve this content's bytes: reads report it not held until the returned
 * function is called.
 */
function lose(h: Harness, hash: ContentHash): () => void {
  const store = h.store;
  const read = store.readOpFacts;
  store.readOpFacts = (query) => {
    const facts = read.call(store, query);
    return { ...facts, heldSizes: facts.heldSizes?.filter((entry) => entry.hash !== hash) };
  };
  return () => {
    store.readOpFacts = read;
  };
}

/** The real device machine over the device doubles, talking to the real server as `as`. */
class RealDevice {
  readonly store = new InMemoryDeviceStore();
  readonly vault = new LocalVaultDouble({ staged: (hash) => this.store.readStaged(hash) });
  readonly hasher = new Sha256ContentHasher();
  readonly downloads: { source: TransferRequest; answer: string }[] = [];
  readonly notices: string[] = [];
  readonly #config: Parameters<typeof deviceMachine.start>[0];
  #state: ReturnType<typeof deviceMachine.start>;
  #open: DeviceEffect | null = null;
  #inbox: DeviceInput[] = [];
  #random = 0;

  readonly h: Harness;
  readonly as: Device;

  constructor(h: Harness, as: Device) {
    this.h = h;
    this.as = as;
    const config = {
      paths: new ScriptedPathPolicy(),
      conflictCopyPaths: new RevisionSuffixCopyPath(),
      versions: defaultVersionRegistry(),
      capabilities: new ScriptedDeviceCapabilities({}),
      vault: VAULT,
      chunkSize: 4,
    };
    this.#config = config;
    this.#state = deviceMachine.start(this.#config);
  }

  /** The device is synced to the server's current position, holding `bindings`. */
  seed(bindings: readonly Binding[]): void {
    this.store.commit({
      state: {
        storeStamp: new Uint8Array(16).fill(7),
        epoch: this.as.sign.epoch(),
        lineage: this.as.sign.lineage(this.as.lineage),
        counter: this.as.counter as Counter,
        cursor: this.as.cursor,
        seen: this.as.seen,
        outstanding: null,
        lastPull: null,
        firstPullPending: false,
        coldStart: null,
      },
      putBindings: bindings,
    });
  }

  #step(input: DeviceInput): void {
    const out = deviceMachine.step(this.#state, input, {
      random: (bytes) => {
        this.#random++;
        const value = new Uint8Array(bytes);
        value[0] = this.#random & 255;
        value[1] = (this.#random >> 8) & 255;
        return value;
      },
    });
    this.#state = out.state;
    assert.ok(out.effects.length <= 1, "the device runs one lane");
    this.#open = out.effects[0] ?? null;
  }

  #perform(effect: DeviceEffect): unknown {
    switch (effect.kind) {
      case "load-durable":
        return this.store.load();
      case "read-capabilities":
        return new ScriptedDeviceCapabilities({}).selectiveSyncRules();
      case "device-commit":
        this.store.commit(effect.transaction);
        return null;
      case "stage-content":
        this.store.stage(effect.hash, effect.bytes);
        return null;
      case "hash-content":
        return this.hasher.hash(effect.bytes);
      case "vault-read":
        return this.vault.read(effect.path);
      case "vault-hash":
        return this.vault.hash(effect.path);
      case "vault-list":
        return this.vault.list();
      case "read-staged":
        return effect.range === null
          ? this.store.readStaged(effect.hash)
          : this.store.readStaged(effect.hash, effect.range);
      case "vault-apply":
        return this.vault.applyIntent(effect.intent);
      case "send": {
        const answers = this.h.request(wire(effect.request as SequencedRequest), this.as.token);
        for (const answer of answers) {
          this.#inbox.push({ kind: "response", response: overTheWire(answer) });
        }
        return null;
      }
      case "transfer": {
        const request = effect.request as TransferRequest;
        const answers = this.h.request(wire(request), this.as.token);
        assert.equal(answers.length, 1, "one answer per transfer");
        const answer = overTheWire(answers[0] as Response);
        this.downloads.push({
          source: request,
          answer: answer.kind === "rejection" ? `rejection ${answer.code}` : answer.kind,
        });
        return answer;
      }
      case "notify-user":
        this.notices.push(effect.code);
        return null;
      case "report-status":
      case "schedule-timer":
      case "request-held-choice":
        return null;
      default:
        throw new Error(`this test does not perform ${effect.kind}`);
    }
  }

  /** Runs until the device is quiet and no answer is waiting for it. */
  run(input: DeviceInput = { kind: "start" }): void {
    this.#step(input);
    for (let guard = 0; guard < 10_000; guard++) {
      const effect = this.#open;
      if (effect === null) {
        const next = this.#inbox.shift();
        if (next === undefined) return;
        this.#step(next);
        continue;
      }
      const value = this.#perform(effect);
      this.#step({
        kind: "effect-result",
        id: effect.id,
        result: { effect: effect.kind, value } as never,
      });
    }
    assert.fail("the device never became quiet");
  }

  snapshot() {
    const loaded = this.store.load();
    assert.ok(!("kind" in loaded), "the store is lost");
    return loaded;
  }
}

function bindingFor(file: FileId, revision: RevisionId, content: string, seq: bigint): Binding {
  return {
    fileId: file,
    path: A_MD,
    canonicalKey: A_MD as never,
    base: { revision, epoch: E1 },
    baseHash: hashOf(content),
    heldContentSeq: seq as never,
    lastAck: null,
    appliedSeq: seq as never,
    needsCurrent: false,
    pending: null,
  };
}

test("P3-C1, SP-047: the real server's not-held answers leave B's file and record a blocked item", () => {
  const h = new Harness({ chunkSize: 4 }).start();
  const a = h.device();
  const b = h.device("device-b");
  const created = a.push([createOp(opId(1), A_MD, h.hold(text(C1)), C1.length)]).results[0];
  const file = created?.file as FileId;
  const r1 = created?.revision?.revision as RevisionId;
  b.pullAll();
  const device = new RealDevice(h, b);
  device.seed([bindingFor(file, r1, C1, b.cursor.seq)]);
  device.vault.seedFile(A_MD, text(C1));

  // A commits C2, and the server then loses C2: the named content and the current revision.
  const c2 = h.hold(text(C2));
  a.push([editOp(opId(2), file, r1, c2, C2.length)]);
  lose(h, c2);
  device.run();

  assert.deepEqual(
    device.downloads.map((d) => [
      "current" in (d.source as { source: object }).source ? "current" : "revision",
      d.answer,
    ]),
    [
      ["revision", "download-not-held"],
      ["revision", "download-not-held"],
      ["revision", "download-not-held"],
      ["current", "download-not-held"],
    ],
  );
  assert.deepEqual(device.vault.read(A_MD), text(C1), "the local file is kept");
  const snapshot = device.snapshot();
  const kept = snapshot.bindings.find((x) => x.fileId === file);
  assert.deepEqual(kept?.base, { revision: r1, epoch: E1 }, "the base names content B holds");
  assert.equal(kept?.baseHash, hashOf(C1));
  assert.equal(kept?.needsCurrent, true, "the current revision is still needed");
  assert.deepEqual(
    snapshot.blocked.map((x) => [x.fileId, x.reason]),
    [[file, "verification-failed"]],
  );
  assert.equal(snapshot.state?.cursor?.seq, h.store.loadBoot().vaults[0]?.head, "B passes it");
  assert.ok(device.notices.includes("blocked-item"), "the error is reported");
});

test("P3-C1, SP-285: a not-held fetch of the current revision keeps the file until it is served", () => {
  const h = new Harness({ chunkSize: 4 }).start();
  const a = h.device();
  const b = h.device("device-b");
  const c1 = h.hold(text(C1));
  const created = a.push([createOp(opId(1), A_MD, c1, C1.length)]).results[0];
  const file = created?.file as FileId;
  const r1 = created?.revision?.revision as RevisionId;
  b.pullAll();
  const device = new RealDevice(h, b);
  device.seed([{ ...bindingFor(file, r1, C1, b.cursor.seq), needsCurrent: true }]);
  device.vault.seedFile(A_MD, text(C1));

  const restore = lose(h, c1);
  device.run();
  assert.deepEqual(
    device.downloads.map((d) => d.answer),
    ["download-not-held"],
  );
  assert.deepEqual(device.vault.read(A_MD), text(C1), "the local file is kept");
  const blocked = device.snapshot();
  assert.equal(blocked.bindings[0]?.needsCurrent, true);
  assert.deepEqual(
    blocked.blocked.map((x) => [x.fileId, x.reason]),
    [[file, "verification-failed"]],
  );

  // The server can serve the content again, and B's next sync fetches it and clears the item.
  restore();
  device.run({ kind: "hint", hint: { kind: "hint", vault: VAULT, epoch: E1, head: b.seen.seq } });
  assert.equal(device.downloads.at(-1)?.answer, "download");
  assert.deepEqual(device.vault.read(A_MD), text(C1));
  const cleared = device.snapshot();
  assert.equal(cleared.bindings[0]?.needsCurrent, false);
  assert.deepEqual(cleared.blocked, []);
});
