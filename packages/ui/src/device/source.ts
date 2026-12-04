/**
 * Where the device's screens get their facts. The plugin's adapter implements it later. The fake one
 * serves the preview page and the tests.
 *
 * The fake answers a choice only as the core would: `keep` changes nothing, so a kept item stays
 * listed, and "Remove this copy" needs the server.
 */
import type { Action } from "../tree.js";
import type { ActivityEvent } from "./activity.js";
import { coreChoices, type DeviceFacts, itemKey } from "./facts.js";

export interface DeviceDataSource {
  facts(): DeviceFacts;
  events(): readonly ActivityEvent[];
  /** Called after every change. Returns a function that ends it. */
  subscribe(listener: () => void): () => void;
  act(action: Action): void;
}

export class FakeDeviceSource implements DeviceDataSource {
  #facts: DeviceFacts;
  readonly #events: readonly ActivityEvent[];
  readonly #listeners = new Set<() => void>();
  /** Every action asked for, in order. */
  readonly asked: Action[] = [];

  constructor(facts: DeviceFacts, events: readonly ActivityEvent[] = []) {
    this.#facts = facts;
    this.#events = events;
  }

  facts(): DeviceFacts {
    return this.#facts;
  }

  events(): readonly ActivityEvent[] {
    return this.#events;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  act(action: Action): void {
    this.asked.push(action);
    const facts = this.#facts;
    const online = facts.status?.state !== "offline";
    const extras = { ...facts.host.extras };
    const mark = online ? "working" : "not-confirmed";
    let changed = false;
    const set = (key: string, choice: "working" | "not-confirmed"): void => {
      changed = true;
      extras[key] = { ...extras[key], choice };
    };
    for (const choice of coreChoices(action, facts)) {
      if (choice.choice === "keep") continue;
      if (choice.item === "missing") {
        const item = facts.missing.find((m) => m.fileId === choice.file);
        if (item !== undefined && item.holdId === null) {
          set(itemKey({ list: "missing", item }), "working");
        }
      } else {
        for (const item of facts.held) {
          if (choice.item === "held" && item.path !== choice.path) continue;
          set(itemKey({ list: "held", item }), mark);
        }
      }
    }
    if (!changed) return;
    this.#facts = { ...facts, host: { ...facts.host, extras } };
    for (const listener of this.#listeners) listener();
  }
}
