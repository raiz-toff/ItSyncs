import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listToSend, secretLookingKeys } from "../src/secrets.mjs";
import { mergeSettings } from "../src/settings-merge.mjs";

// Every value here is made up.
describe("settings that look like a secret stay on the device", () => {
  it("by the key's name, in any case", () => {
    const settings = {
      apiKey: "",
      OpenAI_API_KEY: "x",
      githubToken: "x",
      password: "x",
      authHeader: "x",
      model: "gpt",
      fontSize: 14,
    };
    assert.deepEqual(secretLookingKeys(settings), [
      "apiKey",
      "OpenAI_API_KEY",
      "githubToken",
      "password",
      "authHeader",
    ]);
  });

  it("by the shape of the value, also deep inside", () => {
    const settings = {
      model: "gpt",
      endpoint: { url: "https://example.org", key: "sk-made-up-0000000000000000" },
      jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
      blob: "TWFkZVVwVmFsdWVGb3JUZXN0czEyMzQ1Njc4OTBhYmNkZWY=",
      folder: "Journal/Daily/2026",
      longWords: "a sentence with many words that is long but has spaces in it",
    };
    assert.deepEqual(secretLookingKeys(settings), ["endpoint", "jwt", "blob"]);
  });

  it("a file that is not an object has none", () => {
    assert.deepEqual(secretLookingKeys(["token"]), []);
    assert.deepEqual(secretLookingKeys(null), []);
  });

  it("used as device keys, a secret never reaches the other device", () => {
    const base = JSON.stringify({ apiKey: "", model: "a" });
    const laptop = JSON.stringify({ apiKey: "sk-laptop-0000000000000000", model: "a" });
    const server = JSON.stringify({ apiKey: "sk-other-00000000000000000", model: "b" });
    const r = mergeSettings(base, laptop, server, {
      localKeys: secretLookingKeys(JSON.parse(laptop)),
    });
    assert.equal(r.kind, "merged");
    if (r.kind !== "merged") return;
    assert.deepEqual(JSON.parse(r.text), { apiKey: "sk-laptop-0000000000000000", model: "b" });
  });
});

describe("a phone never removes the plugins it cannot run", () => {
  it("desktop-only plugins are put back before the merge", () => {
    const base = JSON.stringify(["dataview", "webpage-html-export"]);
    // The phone has no desktop-only plugin in its own list, and turns on Calendar.
    const phone = ["dataview", "calendar"];
    const sent = listToSend(phone, JSON.parse(base), new Set(["webpage-html-export"]));
    const r = mergeSettings(base, JSON.stringify(sent), base, { rootIsSet: true });
    assert.equal(r.kind, "merged");
    if (r.kind !== "merged") return;
    assert.deepEqual(JSON.parse(r.text), ["dataview", "webpage-html-export", "calendar"]);
    // Without it, the plugin would be turned off on every computer.
    const naive = mergeSettings(base, JSON.stringify(phone), base, { rootIsSet: true });
    assert.equal(naive.kind === "merged" && naive.text.includes("webpage-html-export"), false);
  });
});
