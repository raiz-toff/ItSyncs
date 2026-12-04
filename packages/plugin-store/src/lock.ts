/** One running copy per vault, through a Web Lock where the platform has them. */
import type { LockManagerLike } from "./environment.js";

export type WebLock =
  /** Held until `release` is called or this page dies. */
  | { readonly kind: "held"; readonly release: () => void }
  | { readonly kind: "taken" }
  /** The platform has no Web Locks, or refuses them here. The heartbeat decides instead. */
  | { readonly kind: "unsupported" };

export function takeWebLock(locks: LockManagerLike | null, name: string): Promise<WebLock> {
  if (locks === null) return Promise.resolve({ kind: "unsupported" });
  return new Promise((resolve) => {
    const refused = (): void => resolve({ kind: "unsupported" });
    try {
      locks
        .request(name, { ifAvailable: true }, (lock) => {
          if (lock === null) {
            resolve({ kind: "taken" });
            return undefined;
          }
          return new Promise<void>((release) => resolve({ kind: "held", release }));
        })
        .then(undefined, refused);
    } catch {
      refused();
    }
  });
}
