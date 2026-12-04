/**
 * Keys of a plugin's settings that look like a secret (specs/009-settings-sync, rule S12). They stay
 * on the device even when the person allowed that plugin's settings to sync. A guess by name and
 * shape: it can miss a secret under another name, which is why plugin settings are off by default.
 */
import type { Json } from "./settings-merge.mjs";

const SECRET_NAME =
  /token|secret|passw(?:or)?d|passwd|api[-_]?key|auth|credential|private|cookie|session/i;

/** Values that look like a key: known prefixes, a JWT, or a long run of letters and digits. */
function looksLikeKey(value: string): boolean {
  if (/^(?:sk-|sk_|ghp_|gho_|github_pat_|xox[abpr]-|glpat-|AKIA|AIza)/.test(value)) return true;
  if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(value)) return true;
  return /^[A-Za-z0-9+/_=-]{32,}$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value);
}

function holdsKey(value: Json): boolean {
  const stack: Json[] = [value];
  while (stack.length > 0) {
    const item = stack.pop() as Json;
    if (typeof item === "string") {
      if (looksLikeKey(item)) return true;
    } else if (Array.isArray(item)) stack.push(...item);
    else if (typeof item === "object" && item !== null) stack.push(...Object.values(item));
  }
  return false;
}

/**
 * The top-level keys of a plugin's settings that look like a secret: by the key's name, or because
 * the value (or anything inside it) looks like a key.
 */
export function secretLookingKeys(settings: Json): string[] {
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(settings)) {
    if (SECRET_NAME.test(key) || holdsKey(value)) out.push(key);
  }
  return out;
}

/**
 * The plugin list this device sends, with the plugins it cannot run or chose not to have put back
 * (rules S8 and S9). A phone's own list lacks desktop-only plugins; without this, its next change
 * would turn them off on every computer.
 */
export function listToSend(
  local: readonly string[],
  server: readonly string[],
  notHere: ReadonlySet<string>,
): string[] {
  const out = [...local];
  for (const id of server) if (notHere.has(id) && !out.includes(id)) out.push(id);
  return out;
}
