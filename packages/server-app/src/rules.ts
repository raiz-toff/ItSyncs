/**
 * The path rules the server runs with (specs/004-path-rules). They are the classes of
 * `@obsidockd/sync-rules`, which the plugin takes too, so a device and the server always agree on
 * which paths are one file. Everything in the server that needs the rules takes them from here.
 */
import type { ConflictCopyPathPolicy, PathPolicy } from "@obsidockd/protocol";
import { ConflictCopyPaths, VaultPaths } from "@obsidockd/sync-rules";

export interface ServerRules {
  readonly paths: PathPolicy;
  readonly conflictCopyPaths: ConflictCopyPathPolicy;
}

export function serverRules(): ServerRules {
  return { paths: new VaultPaths(), conflictCopyPaths: new ConflictCopyPaths() };
}
