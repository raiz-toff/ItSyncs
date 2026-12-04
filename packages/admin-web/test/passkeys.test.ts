/** Passkeys on the page: the name a new one begins with, and what the page says where none can work. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { passkeyReason } from "#src/components/passkeys.js";
import type { PasskeysFacts } from "#src/data/facts.js";
import { browserProblem, deviceName } from "#src/lib/passkeys.js";
import { PASSKEYS } from "#src/words.js";

const UA = {
  chromeWindows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  edgeWindows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  safariMac:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  safariPhone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  chromePhone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
  safariPad:
    "Mozilla/5.0 (iPad; CPU OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.7 Mobile/15E148 Safari/604.1",
  chromeAndroid:
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  firefoxLinux: "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
  firefoxMac:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
  chromebook:
    "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

test("a new passkey's name begins with what the browser says it is", () => {
  assert.equal(deviceName(UA.chromeWindows), "Chrome on Windows");
  assert.equal(deviceName(UA.edgeWindows), "Edge on Windows");
  assert.equal(deviceName(UA.safariMac), "Safari on Mac");
  assert.equal(deviceName(UA.safariPhone), "Safari on iPhone");
  assert.equal(deviceName(UA.chromePhone), "Chrome on iPhone");
  assert.equal(deviceName(UA.safariPad), "Safari on iPad");
  assert.equal(deviceName(UA.chromeAndroid), "Chrome on Android");
  assert.equal(deviceName(UA.firefoxLinux), "Firefox on Linux");
  assert.equal(deviceName(UA.firefoxMac), "Firefox on Mac");
  assert.equal(deviceName(UA.chromebook), "Chrome on Chromebook");
  assert.equal(
    deviceName(UA.chromeWindows.replace("Chrome/", "HeadlessChrome/")),
    "Chrome on Windows",
  );
  // What says nothing that is known gets no made-up name.
  assert.equal(deviceName(""), null);
  assert.equal(deviceName("curl/8.9.1"), null);
  assert.equal(deviceName("Mozilla/5.0 (Windows NT 10.0) Something/1.0"), "Windows");
});

test("where no passkey can work, the page has one sentence that says why", () => {
  const facts = (over: Partial<PasskeysFacts>): PasskeysFacts => ({
    here: true,
    address: "https://notes.example.com",
    proved: false,
    most: 20,
    list: [],
    ...over,
  });
  // Here there is no browser at all, which is the first thing the page looks at.
  assert.equal(browserProblem(), "browser");
  assert.equal(passkeyReason(facts({})), PASSKEYS.unavailable.browser);
  const page = { isSecureContext: true };
  const world = globalThis as { window?: unknown; PublicKeyCredential?: unknown };
  world.window = page;
  world.PublicKeyCredential = function passkeysOfTheBrowser() {};
  try {
    assert.equal(browserProblem(), null);
    assert.equal(passkeyReason(facts({})), null);
    assert.equal(
      passkeyReason(facts({ here: false })),
      "Passkeys work only at https://notes.example.com, and this page was opened at another address.",
    );
    assert.equal(
      passkeyReason(facts({ here: false, address: null })),
      PASSKEYS.unavailable.noAddress,
    );
    // Over plain http the browser offers nothing, whatever the server says.
    page.isSecureContext = false;
    assert.equal(browserProblem(), "plain");
    assert.equal(passkeyReason(facts({})), PASSKEYS.unavailable.plain);
  } finally {
    delete world.window;
    delete world.PublicKeyCredential;
  }
});
