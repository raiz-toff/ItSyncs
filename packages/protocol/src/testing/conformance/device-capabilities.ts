import type { VaultPath } from "../../ids.js";
import type {
  DeviceCapabilities,
  DeviceCapabilitiesSource,
  MaybePromise,
  SelectiveSyncRules,
} from "../../ports/index.js";
import { cloneData } from "../clone.js";
import { type ConformanceHarness, type KitReport, runKit } from "./harness.js";

export interface DeviceCapabilitiesSubject {
  readonly capabilities: DeviceCapabilities;
  readonly source: DeviceCapabilitiesSource;
  /** Changes the rules the device currently holds. */
  setRules(rules: SelectiveSyncRules): MaybePromise<void>;
  /** Paths and sizes to probe, including at least one of each answer the subject can give. */
  readonly paths: readonly VaultPath[];
  readonly sizes: readonly number[];
}

const path = (text: string): VaultPath => text as VaultPath;
const EXCLUDE_ARCHIVE: SelectiveSyncRules = { excludedFolders: [path("archive")] };
const EXCLUDE_DRAFTS: SelectiveSyncRules = { excludedFolders: [path("drafts")] };

function answers(subject: DeviceCapabilitiesSubject): unknown {
  const { capabilities, paths, sizes } = subject;
  return {
    represent: paths.map((p) => capabilities.canRepresent(p)),
    fits: sizes.map((size) => capabilities.fitsOnDevice(size)),
    archive: paths.map((p) => capabilities.inSelectiveSync(EXCLUDE_ARCHIVE, p)),
    drafts: paths.map((p) => capabilities.inSelectiveSync(EXCLUDE_DRAFTS, p)),
  };
}

/** Rules of table-h-interfaces section 11 for `DeviceCapabilities` and its source. */
export function runDeviceCapabilitiesConformance(
  harness: ConformanceHarness<DeviceCapabilitiesSubject>,
): Promise<KitReport> {
  const { assert } = harness;
  return runKit(harness, "DeviceCapabilities", {
    "the same arguments always give the same answer": async () => {
      const subject = await harness.make();
      const first = answers(subject);
      assert.deepEqual(answers(subject), first, "a second pass gives the same answers");
    },
    "an answer depends on its arguments and not on the rules currently held": async () => {
      const subject = await harness.make();
      await subject.setRules(EXCLUDE_ARCHIVE);
      const first = answers(subject);
      await subject.setRules(EXCLUDE_DRAFTS);
      assert.deepEqual(answers(subject), first, "changing the held rules changes no answer");
    },
    "a file inside an excluded folder is outside selective sync": async () => {
      const { capabilities } = await harness.make();
      const inSync = (p: string): boolean => capabilities.inSelectiveSync(EXCLUDE_ARCHIVE, path(p));
      assert.equal(inSync("archive/a.md"), false, "directly inside");
      assert.equal(inSync("archive/deep/a.md"), false, "further down");
      assert.equal(inSync("notes/a.md"), true, "another folder");
      assert.equal(inSync("archived/a.md"), true, "a folder that only shares the prefix");
    },
    "selectiveSyncRules returns the rules current when it is called": async () => {
      const subject = await harness.make();
      await subject.setRules(EXCLUDE_ARCHIVE);
      const first = await subject.source.selectiveSyncRules();
      assert.deepEqual(first, EXCLUDE_ARCHIVE, "the first rules");
      const kept = cloneData(first);
      await subject.setRules(EXCLUDE_DRAFTS);
      assert.deepEqual(await subject.source.selectiveSyncRules(), EXCLUDE_DRAFTS, "the new rules");
      assert.deepEqual(first, kept, "an earlier answer does not change");
    },
  });
}
