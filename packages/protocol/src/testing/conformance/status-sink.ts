import type { VaultPath } from "../../ids.js";
import { toSafeCount } from "../../numbers.js";
import type {
  MaybePromise,
  StatusDetail,
  StatusSink,
  UserMessageCode,
  UserMessageDetail,
} from "../../ports/index.js";
import { cloneData } from "../clone.js";
import { type ConformanceHarness, type KitReport, runKit, throwsOrRejects } from "./harness.js";

export type StatusState = Parameters<StatusSink["status"]>[0];

/** One call the sink received. */
export type SinkRecord =
  | { readonly kind: "status"; readonly state: StatusState; readonly detail: StatusDetail }
  | {
      readonly kind: "notify";
      readonly code: UserMessageCode;
      readonly detail: UserMessageDetail;
    };

export interface StatusSinkSubject {
  readonly sink: StatusSink;
  /** Every call received so far, in order. */
  received(): readonly SinkRecord[];
  /** Makes whatever displays the messages fail from now on. */
  breakDisplay(): MaybePromise<void>;
}

const DETAIL: StatusDetail = {
  queueLength: toSafeCount(2),
  blockedCount: toSafeCount(0),
  heldCount: toSafeCount(1),
  missingCount: toSafeCount(0),
  lastErrorCode: null,
  nextStep: null,
};
const MESSAGE: UserMessageDetail = { path: "a.md" as VaultPath, file: null, reason: null };

/** Rules of table-h-interfaces section 11 for `StatusSink`. */
export function runStatusSinkConformance(
  harness: ConformanceHarness<StatusSinkSubject>,
): Promise<KitReport> {
  const { assert } = harness;
  return runKit(harness, "StatusSink", {
    "every status and notification arrives once and in order": async () => {
      const { sink, received } = await harness.make();
      sink.status("syncing", DETAIL);
      sink.notify("code-one", MESSAGE);
      sink.status("synced", DETAIL);
      sink.notify("code-two", MESSAGE);
      assert.deepEqual(
        received(),
        [
          { kind: "status", state: "syncing", detail: DETAIL },
          { kind: "notify", code: "code-one", detail: MESSAGE },
          { kind: "status", state: "synced", detail: DETAIL },
          { kind: "notify", code: "code-two", detail: MESSAGE },
        ],
        "four calls, interleaved as sent",
      );
    },
    "a repeated status or notification is not merged away": async () => {
      const { sink, received } = await harness.make();
      sink.status("offline", DETAIL);
      sink.status("offline", DETAIL);
      sink.notify("same-code", MESSAGE);
      sink.notify("same-code", MESSAGE);
      assert.equal(received().length, 4, "all four calls are kept");
    },
    "a long run of messages is kept whole": async () => {
      const { sink, received } = await harness.make();
      const codes = Array.from({ length: 2000 }, (_, i) => `code-${i}`);
      for (const code of codes) sink.notify(code, MESSAGE);
      const seen = received().flatMap((record) => (record.kind === "notify" ? [record.code] : []));
      assert.deepEqual(seen, codes, "no message is dropped");
    },
    "the record does not change when the caller reuses its detail": async () => {
      const { sink, received } = await harness.make();
      const detail = cloneData(DETAIL) as { -readonly [K in keyof StatusDetail]: StatusDetail[K] };
      sink.status("error", detail);
      detail.lastErrorCode = "changed-later";
      assert.deepEqual(
        received(),
        [{ kind: "status", state: "error", detail: DETAIL }],
        "the status keeps the detail it was sent",
      );
    },
    "the sink never throws into the core": async () => {
      const subject = await harness.make();
      await subject.breakDisplay();
      const threw = await throwsOrRejects(() => {
        subject.sink.status("error", DETAIL);
        subject.sink.notify("code", MESSAGE);
      });
      assert.equal(threw, false, "a failing display stays inside the sink");
      assert.equal(subject.received().length, 2, "both calls still count as received");
    },
  });
}
