import type { Violation } from "../report.js";
import { checkLicenceDirection } from "./licence-direction.js";
import { checkPluginSafe, type PlugSafeOptions } from "./plugin-safe.js";
import { checkSansIo } from "./sans-io.js";

export function checkBoundaries(root: string, options: PlugSafeOptions = {}): Violation[] {
  return [...checkLicenceDirection(root), ...checkPluginSafe(root, options), ...checkSansIo(root)];
}
