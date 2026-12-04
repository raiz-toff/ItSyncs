/**
 * The names the product had before it was called ItSyncs, and the places where they still work
 * (docs/RENAME.md). The rename script (tools/rename/itsyncs.mjs) leaves this file alone on purpose:
 * it is written so that it works both before and after the rename.
 */

/** The prefix of every setting in the environment, from the rename on. */
export const NEW_SETTING_PREFIX = "ITSYNCS_";
/** The prefix before the rename. A setting under it still works while the new name is not set. */
export const OLD_SETTING_PREFIX = "OBSIDOCKD_";

/** Device tokens begin with one of these. A token made before the rename keeps working. */
export const TOKEN_PREFIXES: readonly string[] = ["itsyncs_", "obsidockd_"];

type Env = Readonly<Record<string, string | undefined>>;

const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

/** What follows the prefix of a setting's name, or null for a name that is not a setting. */
export function settingSuffix(name: string): string | null {
  for (const prefix of [NEW_SETTING_PREFIX, OLD_SETTING_PREFIX]) {
    if (name.startsWith(prefix)) return name.slice(prefix.length);
  }
  return null;
}

/**
 * The environment with each setting under the prefix this build reads (`current`). The value comes
 * from the new name when that is set, and from the old name otherwise. Other variables stay as
 * they are.
 */
export function settingsUnderOneName(
  env: Env,
  current: string,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  const suffixes = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    const suffix = settingSuffix(name);
    if (suffix === null) out[name] = value;
    else suffixes.add(suffix);
  }
  for (const suffix of suffixes) {
    const fresh = env[`${NEW_SETTING_PREFIX}${suffix}`];
    const old = env[`${OLD_SETTING_PREFIX}${suffix}`];
    out[`${current}${suffix}`] = isSet(fresh) ? fresh : isSet(old) ? old : (fresh ?? old);
  }
  return out;
}

/**
 * One plain sentence for each setting still under its old name. There are none while this build
 * itself reads the old names, which is so before the rename.
 */
export function oldSettingWarnings(env: Env, current: string): string[] {
  if (current === OLD_SETTING_PREFIX) return [];
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith(OLD_SETTING_PREFIX) || !isSet(value)) continue;
    const fresh = `${NEW_SETTING_PREFIX}${name.slice(OLD_SETTING_PREFIX.length)}`;
    out.push(
      isSet(env[fresh])
        ? `${name} is the old name and is not used, because ${fresh} is set.`
        : `${name} is the old name; use ${fresh}.`,
    );
  }
  return out.sort();
}
