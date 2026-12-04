/** Every state of every page is drawn without a browser, so a state that breaks is found in seconds. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FAKE_CODES, FakeAdminClient } from "#demo/fake.js";
import { ALL_SCENES, SIGNED_OUT_WITH_APP, scene } from "#demo/scenes.js";
import { App } from "#src/app.js";
import { AppProvider } from "#src/app-state.js";
import { codesFile } from "#src/components/recovery-codes.js";
import { SignInSettings } from "#src/screens/sign-in-settings.js";

const draw = (name: string): string =>
  renderToStaticMarkup(<App client={new FakeAdminClient(scene(name).snapshot)} />);

test("every state is drawn, and says something", () => {
  for (const s of ALL_SCENES) {
    const html = draw(s.name);
    assert.match(html, /<h1[^>]*>[^<]+/, s.name);
  }
});

test("the overview says one thing first", () => {
  assert.match(draw("fine"), /<h1[^>]*>Nothing needs attention\./);
  assert.match(draw("needs"), /<h1[^>]*>3 things need attention\./);
  assert.match(draw("empty"), /<h1[^>]*>Your server is ready\./);
  assert.match(draw("starting"), /<h1[^>]*>The server is starting\./);
});

test("the picture of the devices is hidden from screen readers, and its words are there", () => {
  const html = draw("needs");
  assert.match(
    html,
    /<p class="sr-only">Away too long: 1\. 100 to 999 changes behind: 1\.[^<]*Up to date: 3\.<\/p>/,
  );
  assert.match(html, /<div aria-hidden="true"[^>]*><div[^>]*data-step="away"/);
});

test("a name is only ever text", () => {
  const s = scene("one").snapshot;
  const facts = s.facts;
  assert.ok(facts !== null);
  const vault = facts.server.vaults[0];
  assert.ok(vault !== undefined);
  const evil = { ...vault, name: '<img src=x onerror="alert(1)">' };
  const html = renderToStaticMarkup(
    <App
      client={
        new FakeAdminClient({
          ...s,
          facts: { ...facts, server: { ...facts.server, vaults: [evil] } },
        })
      }
    />,
  );
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;img"));
});

test("where the server tells nothing, nothing is claimed", () => {
  const html = draw("little known");
  assert.match(html, /This server does not report where its devices stand\./);
  assert.doesNotMatch(html, /does not tell this page/);
  assert.doesNotMatch(html, /had every change|Where each device stands/);
});

test("without saved recovery codes the step is all there is, and it makes no code by itself", () => {
  const html = draw("save codes");
  assert.match(html, /<h1[^>]*>Save your recovery codes<\/h1>/);
  assert.match(html, /Show my recovery codes/);
  assert.match(html, /Devices sync on while you do this\./);
  assert.doesNotMatch(html, /<nav|data-codes|Nothing needs you/);
  assert.match(html, /Sign out/, "nobody is held in it");
});

test("the sign-in page has a way back in, and asks for no code before it is chosen", () => {
  const html = draw("signed out");
  assert.match(html, /<h1[^>]*>Sign in<\/h1>/);
  assert.match(html, /Forgot password\?/);
  assert.doesNotMatch(html, /name="code"|reset-code/);
});

test("with the authenticator app lost the page says so before anything else, and offers three ways on", () => {
  const html = draw("authenticator lost").replaceAll("<!-- -->", "");
  assert.match(html, /<h1[^>]*>Your authenticator app is still on<\/h1>/);
  assert.match(html, /That code is used up\. 9 of 10 recovery codes are left\./);
  for (const button of ["Set it up again", "Turn it off", "Keep it as it is"]) {
    assert.match(html, new RegExp(`<button[^>]*>${button}</button>`), button);
  }
  assert.doesNotMatch(html, /<nav|Nothing needs you/);
});

test("the second step of a sign-in is not there before the password was right", () => {
  const html = draw(SIGNED_OUT_WITH_APP);
  assert.match(html, /<h1[^>]*>Sign in<\/h1>/);
  assert.doesNotMatch(html, /one-time-code|authenticator|6-digit/);
  assert.equal(html, draw("signed out"), "the page looks the same with the app on or off");
});

test("Settings says whether the authenticator app is on, in words", () => {
  const settings = (name: string): string =>
    renderToStaticMarkup(
      <AppProvider client={new FakeAdminClient(scene(name).snapshot)}>
        <SignInSettings />
      </AppProvider>,
    );
  const on = settings("authenticator on");
  assert.match(
    on,
    /Authenticator app<\/span><span[^>]*data-tone="good"[^>]*>.*?Status: <\/span><span[^>]*>On</,
  );
  assert.match(
    on,
    /Signing in asks for your password, and then for the 6-digit code the app shows\. It is on since \d/,
  );
  assert.match(on, /Use another app or phone…/);
  assert.match(on, /Turn it off…/);
  const off = settings("fine");
  assert.match(off, /Status: <\/span><span[^>]*>Off</);
  assert.match(off, /Set up an authenticator app…/);
  assert.doesNotMatch(off, /Turn it off…/);
});

test("the file of the codes says what they are, when they were made and how to use one", () => {
  const text = codesFile(FAKE_CODES, "2 Dec 2026, 14:05", "https://home.example.net");
  const lines = text.split("\n");
  assert.equal(lines[0], "ItSyncs recovery codes, made on 2 Dec 2026, 14:05");
  assert.equal(lines[1], "https://home.example.net");
  assert.deepEqual(lines.slice(3, 13), [...FAKE_CODES]);
  assert.match(text, /Each code works once\./);
  assert.ok(text.endsWith("\n"));
  assert.doesNotMatch(codesFile(FAKE_CODES, "now", null), /null/);
  assert.match(text, /If the authenticator app is on and you can't use it: type your password/);
});
