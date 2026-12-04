/**
 * Planted faults on devices and request handling (T251): `clear-on-timeout` and
 * `lose-latest-on-recovery` break INV-7, `record-rejected-nonce` INV-8 and `order-by-device-time`
 * INV-9 (simulation-kernel section 6, SP-266 to SP-268, SP-330).
 */

import type { DeviceInput } from "@obsidockd/device-core";
import type {
  Counter,
  ManifestPage,
  OfferRequest,
  Operation,
  OperationResult,
  PushRequest,
  Response,
  SequencedRequest,
  VaultPath,
} from "@obsidockd/protocol";
import type { DeviceRecord, ServerInput, Vault } from "@obsidockd/server-core";
import type { DeviceInner, PlantedFault } from "./registry.js";
import { PLANTED_EFFECT_ID_BASE, plantedDevice, plantedServer } from "./registry.js";
import {
  counterOf,
  type DeviceSend,
  isDeviceSend,
  SETTLE,
  type ServerCommit,
  type ServerSend,
  save,
  sendDone,
  serverResult,
  vaultOf,
} from "./shared.js";

const F = "notes/f.md";

/** A push or offer result the device would take as the server's, built from its own request. */
function answerTo(
  request: SequencedRequest,
  results: readonly OperationResult[],
  base: { readonly epoch: Response["epoch"]; readonly signedEpoch: Response["signedEpoch"] },
  kind: "push-result" | "offer-result",
  seen: NonNullable<SequencedRequest["seen"]>,
): Response {
  return {
    version: request.version,
    kind,
    epoch: base.epoch,
    signedEpoch: base.signedEpoch,
    requestCounter: request.nonce.counter,
    results: [...results],
    seen,
  } as Response;
}

// clear-on-timeout (SP-266, INV-7).

interface TimeoutState {
  /** The push of edits waiting for its result, or null. */
  readonly push: DeviceSend | null;
}

function pathOf(inner: DeviceInner, operation: Extract<Operation, { kind: "edit" }>): VaultPath {
  const binding = (inner.store?.bindings ?? []).find((b) => b.fileId === operation.file);
  return (binding?.path ?? "") as VaultPath;
}

/**
 * When a push of edits times out, by its reply timer (FR-145) or by losing its connection, the
 * device takes it as answered: each edit is cleared as `already-present` at its own base, so the
 * device holds its edited content as that revision's and a later pull overwrites it.
 */
export const CLEAR_ON_TIMEOUT: PlantedFault = {
  id: "clear-on-timeout",
  invariants: ["INV-7"],
  test: "SP-266",
  mechanism: "A timeout removes the edit and marks it synced, so a later pull overwrites it",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      save("A", F, "content one"),
      SETTLE,
      // A's push of the edit is lost, so it times out.
      {
        kind: "network-fault",
        selector: { channel: "request", from: "A", to: "server", kind: "push" },
        fault: { kind: "drop" },
      },
      save("A", F, "content two"),
      { kind: "advance", ms: 31_000 },
      save("B", F, "content three"),
      SETTLE,
    ],
  },
  device: () =>
    plantedDevice<TimeoutState>({
      initial: { push: null },
      input: (state, input, inner) => {
        const push = state.push;
        if (push === null) return { planted: state, input };
        const request = push.request as PushRequest;
        if (input.kind === "response" && input.response.requestCounter === request.nonce.counter) {
          return { planted: { push: null }, input };
        }
        const expired =
          input.kind === "connection-lost" ||
          (input.kind === "timer" && input.purpose === "reply" && input.effect === push.id);
        if (!expired || request.epoch === null) return { planted: state, input };
        const results: OperationResult[] = request.operations.flatMap((operation) =>
          operation.kind === "edit"
            ? [
                {
                  operationId: operation.operationId,
                  outcome: "already-present" as const,
                  revision: operation.base,
                  file: operation.file,
                  contentHash: operation.content.hash,
                  currentPath: pathOf(inner, operation),
                },
              ]
            : [],
        );
        const seen = request.seen ?? request.cursor;
        if (seen === null) return { planted: state, input };
        const response = answerTo(
          request,
          results,
          { epoch: request.epoch.epoch, signedEpoch: request.epoch },
          "push-result",
          seen,
        );
        return { planted: { push: null }, input: { kind: "response", response } };
      },
      effects: (state, effects) => {
        const send = effects.find(isDeviceSend);
        if (send === undefined) return { planted: state, effects };
        const request = send.request;
        const edits =
          request.kind === "push" &&
          request.operations.length > 0 &&
          request.operations.every((operation) => operation.kind === "edit");
        return { planted: { push: edits ? send : null }, effects };
      },
    }),
};

// lose-latest-on-recovery (SP-330, INV-7).

interface RecoveryState {
  /** The files of the manifest the reconcile read, and the last page, for its epoch and snapshot. */
  readonly files: ManifestPage["files"];
  readonly page: ManifestPage | null;
}

/**
 * While a device recovers from a destroyed store, an offer of local content that differs from the
 * server's file at the same path never leaves the device: the device is answered at once that the
 * server holds it in history (`matched-history`), so it takes the server's current content over
 * its latest version. Only an offer request whose every offer is such a file is answered so.
 */
export const LOSE_LATEST_ON_RECOVERY: PlantedFault = {
  id: "lose-latest-on-recovery",
  invariants: ["INV-7"],
  test: "SP-330",
  mechanism: "Discards a file's latest version while a device recovers from a destroyed store",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      save("A", F, "content one"),
      SETTLE,
      // A's latest version, then its store is destroyed before it is sent. The user does nothing
      // more before A restarts, so no exemption of INV-7 covers it (decision E).
      save("A", F, "content two"),
      { kind: "wipe-device", device: "A" },
      { kind: "restart", node: "A" },
      SETTLE,
    ],
  },
  device: () =>
    plantedDevice<RecoveryState>({
      initial: { files: [], page: null },
      input: (state, input) => {
        if (input.kind !== "response" || input.response.kind !== "manifest-page") {
          return { planted: state, input };
        }
        const page = input.response;
        return { planted: { files: [...state.files, ...page.files], page }, input };
      },
      effects: (state, effects) => {
        const page = state.page;
        const [send] = effects;
        if (
          page === null ||
          effects.length !== 1 ||
          send === undefined ||
          !isDeviceSend(send) ||
          send.request.kind !== "offer"
        ) {
          return { planted: state, effects };
        }
        const request = send.request as OfferRequest;
        const results: OperationResult[] = [];
        for (const offer of request.offers) {
          const server = state.files.find(
            (file) => file.path === offer.path && file.hash !== offer.content.hash,
          );
          if (server === undefined) return { planted: state, effects };
          results.push({
            operationId: offer.operationId,
            outcome: "matched-history",
            revision: server.revision,
            contentHash: server.hash,
            file: server.file,
            currentPath: server.path,
          });
        }
        const response = answerTo(request, results, page, "offer-result", page.snapshot);
        const feed: DeviceInput[] = [sendDone(send), { kind: "response", response }];
        return { planted: state, effects: [], feed };
      },
    }),
};

// record-rejected-nonce (SP-267, INV-8).

interface NonceState {
  readonly body: unknown;
  readonly device: DeviceRecord | null;
  readonly vault: Vault | null;
  /** The commit of the rejected counter, and the rejection it holds back until it lands. */
  readonly held: { readonly commit: number; readonly send: ServerSend } | null;
  readonly next: number;
}

/**
 * Before a rejection is sent, the server commits the rejected request's counter to the device's
 * nonce record, as if it had accepted it. The schedule restores device A from an old backup of its
 * store, so its next request carries a counter below the one recorded and is `nonce-regressed`.
 */
export const RECORD_REJECTED_NONCE: PlantedFault = {
  id: "record-rejected-nonce",
  invariants: ["INV-8"],
  test: "SP-267",
  mechanism: "Writes the counter of a rejected request",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      save("A", F, "content one"),
      SETTLE,
      { kind: "save-device-store", device: "A", label: "backup" },
      save("A", F, "content two"),
      SETTLE,
      { kind: "crash", node: "A" },
      { kind: "restore-device-store", device: "A", label: "backup" },
      { kind: "restart", node: "A" },
      SETTLE,
    ],
  },
  server: () =>
    plantedServer<NonceState>({
      initial: { body: null, device: null, vault: null, held: null, next: 0 },
      input: (state, input: ServerInput) => {
        if (input.kind === "request") {
          return { planted: { ...state, body: input.body, device: null, vault: null }, input };
        }
        const facts = serverResult(input, "read-request-facts");
        if (facts !== null) {
          return {
            planted: { ...state, device: facts.facts.device, vault: facts.facts.vault },
            input,
          };
        }
        const held = state.held;
        if (held !== null && input.kind === "effect-result" && input.id === held.commit) {
          return { planted: { ...state, held: null }, input: null, emit: [held.send] };
        }
        return { planted: state, input };
      },
      effects: (state, effects) => {
        const [send] = effects;
        const counter = counterOf(state.body);
        const vault = vaultOf(state.body);
        if (
          effects.length !== 1 ||
          send === undefined ||
          send.kind !== "send" ||
          send.message.to !== "connection" ||
          send.message.response.kind !== "rejection" ||
          state.device === null ||
          state.vault === null ||
          counter === null ||
          vault === null ||
          counter === state.device.lastCounter
        ) {
          return { planted: state, effects };
        }
        const commit: ServerCommit = {
          id: PLANTED_EFFECT_ID_BASE + state.next,
          kind: "commit",
          lane: send.lane,
          transaction: {
            vault: vault as Vault["vaultId"],
            expect: { head: state.vault.head, files: [] },
            device: { ...state.device, lastCounter: counter as Counter },
          },
        };
        return {
          planted: { ...state, held: { commit: commit.id, send }, next: state.next + 1 },
          effects: [commit],
        };
      },
    }),
};

// order-by-device-time (SP-268, INV-9).

interface ClockState {
  /** The modification time each path's last vault event carried, as the device's clock read it. */
  readonly times: readonly { readonly path: VaultPath; readonly ms: number }[];
}

/**
 * The device orders the creates of a push by the modification times its vault reported, which come
 * from the device's own clock. With true clocks that is the order they were recorded in; the twin
 * run's clocks differ (one runs backwards), so the server commits them in another order.
 */
export const ORDER_BY_DEVICE_TIME: PlantedFault = {
  id: "order-by-device-time",
  invariants: ["INV-9"],
  test: "SP-268",
  mechanism: "Orders two operations using the device clock, so the twin run differs",
  schedule: {
    devices: ["A", "B"],
    steps: [
      SETTLE,
      save("A", "notes/1.md", "content one"),
      { kind: "advance", ms: 1 },
      save("A", "notes/2.md", "content two"),
      SETTLE,
    ],
  },
  device: () =>
    plantedDevice<ClockState>({
      initial: { times: [] },
      input: (state, input) => {
        if (input.kind !== "vault-event" || input.event.kind === "delete") {
          return { planted: state, input };
        }
        const path = input.event.kind === "rename" ? input.event.toPath : input.event.path;
        const times = [
          ...state.times.filter((time) => time.path !== path),
          { path, ms: input.event.modifiedMs },
        ];
        return { planted: { times }, input };
      },
      effects: (state, effects) => {
        const at = (operation: Operation): number =>
          operation.kind === "create"
            ? (state.times.find((time) => time.path === operation.path)?.ms ?? 0)
            : 0;
        return {
          planted: state,
          effects: effects.map((effect) => {
            if (effect.kind !== "send" || effect.request.kind !== "push") return effect;
            const operations = effect.request.operations;
            if (operations.length < 2 || !operations.every((o) => o.kind === "create")) {
              return effect;
            }
            const ordered = [...operations].sort((a, b) => at(a) - at(b));
            return { ...effect, request: { ...effect.request, operations: ordered } };
          }),
        };
      },
    }),
};

export const DEVICE_FAULTS: readonly PlantedFault[] = [
  CLEAR_ON_TIMEOUT,
  LOSE_LATEST_ON_RECOVERY,
  RECORD_REJECTED_NONCE,
  ORDER_BY_DEVICE_TIME,
];
