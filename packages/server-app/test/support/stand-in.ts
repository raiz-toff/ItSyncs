/**
 * The path rules servers and devices ran before the real ones (specs/004-path-rules, rule 13): a key
 * was the path in NFC and lower case, as the running engine makes them. Kept for tests of an update
 * alone: a test plays an older server or an older device with them.
 */

import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CanonicalKey, PathPolicy, VaultPath } from "@obsidockd/protocol";
import { ConflictCopyPaths, standInKey } from "@obsidockd/sync-rules";
import type { ServerRules } from "#src/rules.js";

const MAX_PATH = 1024;
const MAX_NAME_BYTES = 255;

function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 32 || unit === 127) return true;
  }
  return false;
}

export class StandInPaths implements PathPolicy {
  check(at: VaultPath): { ok: true } | { ok: false; reason: string } {
    if (at === "") return { ok: false, reason: "empty-path" };
    if (at.length > MAX_PATH) return { ok: false, reason: "path-too-long" };
    if (hasControl(at)) return { ok: false, reason: "control-character" };
    if (at.includes("\\") || /^[A-Za-z]:/.test(at)) return { ok: false, reason: "escapes-vault" };
    for (const name of at.split("/")) {
      if (name === "" || name === "." || name === "..") {
        return { ok: false, reason: "escapes-vault" };
      }
      if (Buffer.byteLength(name, "utf8") > MAX_NAME_BYTES) {
        return { ok: false, reason: "name-too-long" };
      }
    }
    return { ok: true };
  }

  canonicalKey(at: VaultPath): CanonicalKey {
    return standInKey(at) as CanonicalKey;
  }

  sameKey(a: VaultPath, b: VaultPath): boolean {
    return standInKey(a) === standInKey(b);
  }

  isAncestor(ancestor: VaultPath, descendant: VaultPath): boolean {
    return standInKey(descendant).startsWith(`${standInKey(ancestor)}/`);
  }

  inSyncedSet(at: VaultPath): boolean {
    return this.check(at).ok;
  }
}

/** What an older server and an older device ran with. A copy's name is no part of any key. */
export function standInRules(): ServerRules {
  return { paths: new StandInPaths(), conflictCopyPaths: new ConflictCopyPaths() };
}

/**
 * Makes a data folder that a server with stand-in rules has written say so: the journal as version 3
 * had it, which knew nothing of key rules. The next server that opens it converts its keys.
 */
export function asJournal3(directory: string): void {
  const journal = new DatabaseSync(path.join(directory, "db", "obsidockd.sqlite"));
  try {
    journal.exec("BEGIN");
    journal.exec("DROP TABLE key_rules");
    journal.exec("DROP TABLE name_clashes");
    journal.exec("PRAGMA user_version = 3");
    journal.exec("COMMIT");
  } finally {
    journal.close();
  }
}
