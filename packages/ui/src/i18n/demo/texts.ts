/**
 * The English texts of the demo status card (specs/010-languages, section 6). The card shows the
 * parts that break most often in other languages: plural forms, a choice by kind, a number put into
 * a sentence, a size, a percent, a date, "5 minutes ago", a list, and a file name in a sentence.
 *
 * The words follow the plugin's status texts as they were when this was written
 * (`device/text.ts`). They are a demo: the real texts move over after their rewrite.
 */
import { message } from "../catalog.js";

export const DEMO = {
  title: message(
    "demo.title",
    "Sync",
    "Demo status card: its heading. The name of the plugin's view.",
  ),
  syncedLabel: message(
    "demo.synced.label",
    "Synced",
    "Demo status card: the state when nothing is waiting. One or two words.",
  ),
  syncedChecked: message<{ when: string }>(
    "demo.synced.checked",
    "Checked {when}.",
    'Demo status card, under "Synced". {when} is a time such as "5 minutes ago" or "yesterday", already in your language.',
  ),
  sendingLine: message<{ n: number }>(
    "demo.sending.line",
    "{n, plural, one {# change to send, kept here.} other {# changes to send, kept here.}}",
    "Demo status card, while changes wait to be sent. {n} is how many; # writes it.",
  ),
  offlineLabel: message(
    "demo.offline.label",
    "Offline",
    "Demo status card: the state when the server does not answer. One word if you can.",
  ),
  offlineLine: message<{ n: number }>(
    "demo.offline.line",
    "{n, plural, =0 {What you write is saved here.} one {# change waits on this device.} other {# changes wait on this device.}}",
    'Demo status card, under "Offline". {n} is how many changes wait; =0 is the text for none.',
  ),
  checking: message<{ done: number; total: number }>(
    "demo.checking",
    "Checking files, {done, number} of {total, number}",
    "Demo status card: the progress of a check of all files. {done} files of {total} are checked.",
  ),
  transfer: message<{ direction: "upload" | "download"; name: string; percent: string }>(
    "demo.transfer",
    "{direction, select, upload {Uploading {name}, {percent}} other {Downloading {name}, {percent}}}",
    'Demo status card: one large file on its way. {name} is the file\'s name; {percent} is already written, such as "45%".',
  ),
  diskFull: message<{ size: string }>(
    "demo.diskFull",
    "Free at least {size}: empty the trash, or remove files or apps you do not need.",
    'Demo status card, when the device is full. {size} is already written, such as "2.5 GB".',
  ),
  needsAttention: message<{ n: number }>(
    "demo.needsAttention",
    "{n, plural, one {# item needs attention} other {# items need attention}}",
    "Demo status card: the state when the person must decide something. A short label.",
  ),
  removeAll: message<{ n: number }>(
    "demo.removeAll",
    "{n, plural, =1 {Remove the copy} other {Remove all # copies}}",
    'Demo status card: a button. =1 is for exactly one copy, which is not the same as "one": in some languages 21 uses the "one" form.',
  ),
  skipped: message<{ folders: string }>(
    "demo.skipped",
    "Skipped here: {folders}.",
    'Demo status card: folders that are not synced on this device. {folders} is a list already written in your language, such as "Archive, Media and Old".',
  ),
  lastSynced: message<{ date: string }>(
    "demo.lastSynced",
    "Last synced: {date}.",
    "Demo status card, at the bottom. {date} is a date and time already written in your language.",
  ),
  kept: message<{ kind: "file" | "folder"; name: string }>(
    "demo.kept",
    "{kind, select, file {The file {name} is kept.} folder {The folder {name} is kept.} other {{name} is kept.}}",
    'Demo status card. {kind} is "file" or "folder", so languages with gender can write each its own way. {name} is the name.',
  ),
  syncNow: message("demo.syncNow", "Sync now", "Demo status card: a button. A verb first."),
  language: message<{ language: string }>(
    "demo.language",
    "Language: {language}",
    "Demo status card, at the top: the language this card is in. {language} is its own name.",
  ),
  draft: message(
    "demo.draft",
    "This translation is a draft.",
    "Demo status card, at the top, for a language that nobody has reviewed yet.",
  ),
} as const;
