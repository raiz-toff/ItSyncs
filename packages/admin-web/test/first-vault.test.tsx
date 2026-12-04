/** The first-sync cards and the undo's list, drawn without a browser (specs/008-first-vault). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Action, Clock } from "@obsidockd/ui";
import { firstSyncCardsModel, undoListModel } from "@obsidockd/ui-admin";
import { renderToStaticMarkup } from "react-dom/server";
import { FirstSyncCards, UndoListBody } from "#src/screens/first-vault.js";

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const clock: Clock = { nowMs: NOW, offsetMinutes: 0 };
const none = (_: Action): void => {};

test("no first sync: nothing is drawn", () => {
  assert.equal(renderToStaticMarkup(<FirstSyncCards cards={[]} onAction={none} />), "");
});

test("a running first sync is told politely to screen readers, with a bar when the total is known", () => {
  const cards = firstSyncCardsModel(
    [
      {
        device: "d1",
        name: "Laptop <b>",
        state: "running",
        added: 1234,
        copies: 0,
        newestAtMs: NOW,
        heardAtMs: NOW,
        partial: false,
        canUndo: false,
        progress: { done: 1234, total: 5000 },
      },
    ],
    clock,
  );
  const html = renderToStaticMarkup(<FirstSyncCards cards={cards} onAction={none} />);
  assert.match(html, /<h2[^>]*>First syncs<\/h2>/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /Laptop &lt;b&gt; is sending its vault/);
  assert.match(html, /1,234 of 5,000 files sent/);
  assert.match(html, /role="progressbar"/);
  assert.doesNotMatch(html, /<button/);
});

test("a finished first sync shows its list button, and the undo only where it works", () => {
  const facts = {
    device: "d1",
    name: "Laptop",
    state: "done" as const,
    added: 500,
    copies: 20,
    newestAtMs: NOW - 60_000,
    heardAtMs: NOW - 60_000,
    partial: false,
    canUndo: false,
  };
  const listOnly = renderToStaticMarkup(
    <FirstSyncCards cards={firstSyncCardsModel([facts], clock)} onAction={none} />,
  );
  assert.match(listOnly, />See the list<\/button>/);
  assert.doesNotMatch(listOnly, /Undo/);
  const withUndo = renderToStaticMarkup(
    <FirstSyncCards
      cards={firstSyncCardsModel([{ ...facts, canUndo: true }], clock)}
      onAction={none}
    />,
  );
  assert.match(withUndo, />Undo this first sync<\/button>/);
});

test("the undo's list names what goes and what stays, each path as text", () => {
  const vm = undoListModel(
    "Laptop",
    "d1",
    [
      {
        remove: [{ path: "work/<script>.md", kind: "note" }],
        keep: [{ path: "work/c.md", kind: "note", why: "changed-since" }],
      },
    ],
    false,
    true,
  );
  const html = renderToStaticMarkup(<UndoListBody vm={vm} />);
  assert.match(html, /aria-label="Goes to the recycle bin"/);
  assert.match(html, /aria-label="Stays"/);
  assert.match(html, /<span>&lt;script&gt;\.md<\/span>/);
  assert.match(html, /Stays: changed by someone since/);
  assert.match(html, /Its own files stay on it, untouched\./);
  assert.match(
    html,
    /1 file it added will go to the recycle bin\. You can restore it from there\./,
  );
});
