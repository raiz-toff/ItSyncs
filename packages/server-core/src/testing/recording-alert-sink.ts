import { cloneData } from "@obsidockd/protocol/testing";
import type { AlertSink, OwnerAlert } from "../ports/index.js";

/**
 * The `AlertSink` double (table-h-interfaces section 12). It records every alert once, in order, and
 * keeps its own copy. A display that fails stays inside the sink, because an alert never throws into
 * the core.
 */
export class RecordingAlertSink implements AlertSink {
  readonly #alerts: OwnerAlert[] = [];
  readonly #display: ((alert: OwnerAlert) => void) | null;
  #displayBroken = false;

  constructor(display: ((alert: OwnerAlert) => void) | null = null) {
    this.#display = display;
  }

  alert(alert: OwnerAlert): void {
    this.#alerts.push(cloneData(alert));
    try {
      if (this.#displayBroken) throw new Error("the display failed");
      this.#display?.(alert);
    } catch {
      // The alert is recorded, and the core carries on.
    }
  }

  /** Every alert received so far, in order. */
  alerts(): readonly OwnerAlert[] {
    return cloneData(this.#alerts);
  }

  /** Makes whatever shows the alerts fail from now on. */
  breakDisplay(): void {
    this.#displayBroken = true;
  }
}
