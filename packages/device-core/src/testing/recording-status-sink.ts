import type {
  StatusDetail,
  StatusSink,
  UserMessageCode,
  UserMessageDetail,
} from "@obsidockd/protocol";
import { cloneData, type SinkRecord, type StatusState } from "@obsidockd/protocol/testing";

/** The `StatusSink` double. A failing display never reaches the core. */
export class RecordingStatusSink implements StatusSink {
  readonly #records: SinkRecord[] = [];
  #display: (record: SinkRecord) => void = () => {};

  status(state: StatusState, detail: StatusDetail): void {
    this.#record({ kind: "status", state, detail: cloneData(detail) });
  }

  notify(code: UserMessageCode, detail: UserMessageDetail): void {
    this.#record({ kind: "notify", code, detail: cloneData(detail) });
  }

  received(): readonly SinkRecord[] {
    return [...this.#records];
  }

  /** Replaces what shows each message to the user. */
  setDisplay(display: (record: SinkRecord) => void): void {
    this.#display = display;
  }

  #record(record: SinkRecord): void {
    this.#records.push(record);
    try {
      this.#display(record);
    } catch {
      // The record above is kept. A display failure is not the core's concern.
    }
  }
}
