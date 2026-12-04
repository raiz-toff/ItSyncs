/**
 * What users wrote and have not replaced or deleted themselves. Every such text must be on the
 * server once everything is quiet, at whatever path: no acknowledged edit is ever lost (Principle I).
 * Every text a test writes is unique, so a text names one save.
 */
import type { TestDevice } from "./test-device.js";
import type { TestServer } from "./test-server.js";

export class Oracle {
  readonly #live = new Set<string>();

  /** The user, or a program, replaces whatever the device holds at the path. */
  save(device: TestDevice, path: string, text: string, how: "user" | "outside" = "user"): void {
    const held = device.io.text(path);
    if (held !== null) this.#live.delete(held);
    this.#live.add(text);
    if (how === "user") device.io.userSave(path, text);
    else device.io.outsideWrite(path, text);
  }

  delete(device: TestDevice, path: string): void {
    const held = device.io.text(path);
    if (held !== null) this.#live.delete(held);
    device.io.userDelete(path);
  }

  /** A text the test put in place some other way. */
  wrote(text: string, replacing: string | null = null): void {
    if (replacing !== null) this.#live.delete(replacing);
    this.#live.add(text);
  }

  /** The texts that should be on the server and are not. */
  lost(server: TestServer): string[] {
    const held = new Set(Object.values(server.files()));
    return [...this.#live].filter((text) => !held.has(text));
  }
}
