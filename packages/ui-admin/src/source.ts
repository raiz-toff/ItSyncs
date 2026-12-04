/**
 * Where the server's pages get their facts. The server's runtime implements it later. The fake one
 * serves the preview page and the tests, and answers only as the core would: while sync is paused
 * it refuses everything but the three actions that end a pause.
 */
import type { Action } from "@obsidockd/ui";
import { deleteGroupKey } from "./decisions.js";
import type { DeleteHoldState, ServerFacts } from "./facts.js";

export type AdminAnswer =
  | { readonly kind: "done" }
  | { readonly kind: "refused"; readonly reason: string };

export interface ServerDataSource {
  facts(): ServerFacts;
  subscribe(listener: () => void): () => void;
  act(action: Action): AdminAnswer;
}

/** `server-core` `HELD_OWNER_ACTIONS`. */
export const ACTIONS_WHILE_HELD = [
  "confirm-restore",
  "adopt-volume",
  "confirm-device-list",
] as const;

export class FakeServerSource implements ServerDataSource {
  #facts: ServerFacts;
  readonly #listeners = new Set<() => void>();

  constructor(facts: ServerFacts) {
    this.#facts = facts;
  }

  facts(): ServerFacts {
    return this.#facts;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  act(action: Action): AdminAnswer {
    const { hold } = this.#facts;
    const allowed = (ACTIONS_WHILE_HELD as readonly string[]).includes(action.kind);
    if (hold !== null && !allowed) return { kind: "refused", reason: "server-held" };
    switch (action.kind) {
      case "accept-hold":
        return this.#decide(action.target, "accepted");
      case "restore-hold":
        return this.#decide(action.target, "restored");
      case "confirm-restore":
        return hold?.reason === "restore-suspected" ? this.#endHold() : notHeld;
      case "adopt-volume":
        return hold?.reason === "wrong-volume" ? this.#endHold() : notHeld;
      case "confirm-device-list":
        return this.#set({
          ...this.#facts,
          devicesWait: false,
          devices: this.#facts.devices.map((d) => ({ ...d, suspended: false })),
        });
      default:
        return { kind: "refused", reason: "not-implemented" };
    }
  }

  #endHold(): AdminAnswer {
    return this.#set({ ...this.#facts, hold: null, phase: "starting", devicesWait: true });
  }

  #decide(target: string | undefined, state: DeleteHoldState): AdminAnswer {
    const chosen = this.#facts.holds.filter(
      (hold) => hold.holdId === target || deleteGroupKey(hold) === target,
    );
    if (chosen.length === 0) return { kind: "refused", reason: "unknown-target" };
    if (chosen.every((hold) => hold.state !== "pending")) {
      return { kind: "refused", reason: "not-pending" };
    }
    return this.#set({
      ...this.#facts,
      holds: this.#facts.holds.map((hold) =>
        chosen.includes(hold) && hold.state === "pending" ? { ...hold, state } : hold,
      ),
    });
  }

  #set(facts: ServerFacts): AdminAnswer {
    this.#facts = facts;
    for (const listener of this.#listeners) listener();
    return { kind: "done" };
  }
}

const notHeld: AdminAnswer = { kind: "refused", reason: "not-held" };
