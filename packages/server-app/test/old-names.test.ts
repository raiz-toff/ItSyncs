/**
 * The product's old name still works where a user wrote it (docs/RENAME.md): settings in the
 * environment and the tokens of devices paired before the rename. The rename script leaves this
 * file alone, so it says the same before and after the rename.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { EpochId } from "@obsidockd/protocol";
import { ConfigError, loadConfig, settingWarnings } from "#src/config.js";
import {
  NEW_SETTING_PREFIX,
  OLD_SETTING_PREFIX,
  oldSettingWarnings,
  settingSuffix,
  settingsUnderOneName,
} from "#src/old-names.js";
import { DeviceTokens, type TokenRecords } from "#src/tokens.js";

test("a setting is read under its new name and under its old name, and the new name wins", () => {
  assert.equal(loadConfig({ ITSYNCS_LISTEN: "127.0.0.1:1001" }).port, 1001);
  assert.equal(loadConfig({ OBSIDOCKD_LISTEN: "127.0.0.1:1002" }).port, 1002);
  const both = { OBSIDOCKD_LISTEN: "127.0.0.1:1003", ITSYNCS_LISTEN: "127.0.0.1:1004" };
  assert.equal(loadConfig(both).port, 1004);
  // An empty value counts as not set, as it does for every setting.
  assert.equal(loadConfig({ OBSIDOCKD_LISTEN: "127.0.0.1:1005", ITSYNCS_LISTEN: "" }).port, 1005);
  const url = "https://notes.example.com";
  assert.equal(loadConfig({ OBSIDOCKD_PUBLIC_URL: url }).publicUrl, url);
  assert.equal(loadConfig({ ITSYNCS_PUBLIC_URL: url }).publicUrl, url);
  assert.equal(loadConfig({ OBSIDOCKD_TEST_SERVER: "yes" }).testServer, true);
  assert.equal(loadConfig({ ITSYNCS_TEST_SERVER: "yes" }).testServer, true);
});

test("an unknown setting is refused under either name, and named as it was written", () => {
  for (const name of ["ITSYNCS_LISTENN", "OBSIDOCKD_LISTENN"]) {
    assert.throws(() => loadConfig({ [name]: "x" }), new ConfigError(`unknown setting ${name}`));
  }
  assert.throws(() => loadConfig({ ITSYNCS_LISTEN: "8080" }), ConfigError);
});

test("the old names are mapped onto the names the build reads, and nothing else is touched", () => {
  assert.equal(settingSuffix("ITSYNCS_PUBLIC_URL"), "PUBLIC_URL");
  assert.equal(settingSuffix("OBSIDOCKD_PUBLIC_URL"), "PUBLIC_URL");
  assert.equal(settingSuffix("HOME"), null);
  const env = {
    HOME: "/home/a",
    OBSIDOCKD_VAULTS: "a",
    ITSYNCS_VAULTS: "b",
    OBSIDOCKD_LISTEN: "x",
  };
  for (const current of [NEW_SETTING_PREFIX, OLD_SETTING_PREFIX]) {
    assert.deepEqual(settingsUnderOneName(env, current), {
      HOME: "/home/a",
      [`${current}VAULTS`]: "b",
      [`${current}LISTEN`]: "x",
    });
  }
});

test("each old name in use gets one plain sentence, and none before the rename", () => {
  const env = {
    OBSIDOCKD_PUBLIC_URL: "https://notes.example.com",
    OBSIDOCKD_VAULTS: "a",
    ITSYNCS_VAULTS: "b",
    OBSIDOCKD_LOG_LEVEL: "",
    HOME: "/home/a",
  };
  assert.deepEqual(oldSettingWarnings(env, NEW_SETTING_PREFIX), [
    "OBSIDOCKD_PUBLIC_URL is the old name; use ITSYNCS_PUBLIC_URL.",
    "OBSIDOCKD_VAULTS is the old name and is not used, because ITSYNCS_VAULTS is set.",
  ]);
  assert.deepEqual(oldSettingWarnings(env, OLD_SETTING_PREFIX), []);
  assert.deepEqual(oldSettingWarnings({ ITSYNCS_VAULTS: "b" }, NEW_SETTING_PREFIX), []);
  // The server says exactly one of these two, by the names it reads.
  const said = settingWarnings(env);
  assert.ok(said.length === 0 || said.length === 2, JSON.stringify(said));
});

test("a device token keeps working under the product's old prefix and its new one", () => {
  const body = "A".repeat(43);
  const hash = (token: string): Buffer => createHash("sha256").update(token).digest();
  const rows = ["obsidockd_", "itsyncs_"].map((prefix, at) => ({
    device: `device-${at}`,
    vault: "notes",
    name: "Phone",
    platform: "android",
    pluginVersion: "0.0.1",
    pairedAtMs: 0,
    hash: hash(`${prefix}${body}`),
    issuedUnderEpoch: "epoch-1" as EpochId,
    revoked: false,
  }));
  const records = {
    tokens: () => rows,
    lineages: () => [],
    addToken: () => {},
    revokeToken: () => {},
    bindLineage: () => {},
  } as unknown as TokenRecords;
  const tokens = new DeviceTokens(records);
  assert.equal(tokens.identify(`obsidockd_${body}`)?.device, "device-0");
  assert.equal(tokens.identify(`itsyncs_${body}`)?.device, "device-1");
  assert.equal(tokens.identify(`other_${body}`), null);
  assert.equal(tokens.identify(`obsidockd_${body}x`), null);
});
