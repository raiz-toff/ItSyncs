import type { DeviceIdentityPort } from "@obsidockd/protocol";

export interface IdentityScope {
  readonly user: string;
  readonly vault: string;
}

/** The device's token storage, kept outside every vault (FR-064). */
export type DeviceKeychain = Map<string, string>;

function keyOf(scope: IdentityScope): string {
  return JSON.stringify([scope.user, scope.vault]);
}

/** The `DeviceIdentityPort` double. A token belongs to one user and one vault. */
export class InMemoryDeviceIdentity implements DeviceIdentityPort {
  readonly scope: IdentityScope;
  readonly #keychain: DeviceKeychain;

  constructor(scope: IdentityScope, keychain: DeviceKeychain = new Map()) {
    this.scope = scope;
    this.#keychain = keychain;
  }

  token(): string | null {
    return this.#keychain.get(keyOf(this.scope)) ?? null;
  }

  pair(token: string): void {
    this.#keychain.set(keyOf(this.scope), token);
  }

  /** The same device's identity for another user or vault. */
  forScope(scope: IdentityScope): InMemoryDeviceIdentity {
    return new InMemoryDeviceIdentity(scope, this.#keychain);
  }

  /** The identity after a restart. The keychain is durable. */
  reopen(): InMemoryDeviceIdentity {
    return new InMemoryDeviceIdentity(this.scope, this.#keychain);
  }
}
