/**
 * Deutsch. One file for the language: every text has its id, a note that says where it is shown,
 * and the English text it translates. A text missing here is shown in English.
 *
 * Draft: written by the project, not yet read by a second person whose first language is German.
 * It speaks to nobody directly (no "du", no "Sie"), until the reviewers choose the form Obsidian's
 * own German uses.
 */
import type { Translation } from "../catalog.js";

export const de: Translation = {
  locale: "de",
  name: "Deutsch",
  status: "draft",
  messages: {
    // Demo status card: its heading. The name of the plugin's view.
    // en: Sync
    "demo.title": "Sync",
    // Demo status card: the state when nothing is waiting. One or two words.
    // en: Synced
    "demo.synced.label": "Synchronisiert",
    // Demo status card, under "Synced". {when} is a time such as "5 minutes ago" or "yesterday", already in your language.
    // en: Checked {when}.
    "demo.synced.checked": "Zuletzt geprüft: {when}.",
    // Demo status card, while changes wait to be sent. {n} is how many; # writes it.
    // en: {n, plural, one {# change to send, kept here.} other {# changes to send, kept here.}}
    "demo.sending.line":
      "{n, plural, one {# Änderung zu senden, hier gespeichert.} other {# Änderungen zu senden, hier gespeichert.}}",
    // Demo status card: the state when the server does not answer. One word if you can.
    // en: Offline
    "demo.offline.label": "Offline",
    // Demo status card, under "Offline". {n} is how many changes wait; =0 is the text for none.
    // en: {n, plural, =0 {What you write is saved here.} one {# change waits on this device.} other {# changes wait on this device.}}
    "demo.offline.line":
      "{n, plural, =0 {Was geschrieben wird, bleibt hier gespeichert.} one {# Änderung wartet auf diesem Gerät.} other {# Änderungen warten auf diesem Gerät.}}",
    // Demo status card: the progress of a check of all files. {done} files of {total} are checked.
    // en: Checking files, {done, number} of {total, number}
    "demo.checking": "Dateien werden geprüft: {done, number} von {total, number}",
    // Demo status card: one large file on its way. {name} is the file's name; {percent} is already written, such as "45%".
    // en: {direction, select, upload {Uploading {name}, {percent}} other {Downloading {name}, {percent}}}
    "demo.transfer":
      "{direction, select, upload {{name} wird hochgeladen, {percent}} other {{name} wird heruntergeladen, {percent}}}",
    // Demo status card, when the device is full. {size} is already written, such as "2.5 GB".
    // en: Free at least {size}: empty the trash, or remove files or apps you do not need.
    "demo.diskFull":
      "Mindestens {size} freigeben: den Papierkorb leeren oder nicht benötigte Dateien oder Apps entfernen.",
    // Demo status card: the state when the person must decide something. A short label.
    // en: {n, plural, one {# item needs attention} other {# items need attention}}
    "demo.needsAttention":
      "{n, plural, one {# Eintrag braucht Aufmerksamkeit} other {# Einträge brauchen Aufmerksamkeit}}",
    // Demo status card: a button. =1 is for exactly one copy, which is not the same as "one": in some languages 21 uses the "one" form.
    // en: {n, plural, =1 {Remove the copy} other {Remove all # copies}}
    "demo.removeAll": "{n, plural, =1 {Kopie entfernen} other {Alle # Kopien entfernen}}",
    // Demo status card: folders that are not synced on this device. {folders} is a list already written in your language, such as "Archive, Media and Old".
    // en: Skipped here: {folders}.
    "demo.skipped": "Hier übersprungen: {folders}.",
    // Demo status card, at the bottom. {date} is a date and time already written in your language.
    // en: Last synced: {date}.
    "demo.lastSynced": "Zuletzt synchronisiert: {date}.",
    // Demo status card. {kind} is "file" or "folder", so languages with gender can write each its own way. {name} is the name.
    // en: {kind, select, file {The file {name} is kept.} folder {The folder {name} is kept.} other {{name} is kept.}}
    "demo.kept":
      "{kind, select, file {Die Datei {name} bleibt erhalten.} folder {Der Ordner {name} bleibt erhalten.} other {{name} bleibt erhalten.}}",
    // Demo status card: a button. A verb first.
    // en: Sync now
    "demo.syncNow": "Jetzt synchronisieren",
    // Demo status card, at the top: the language this card is in. {language} is its own name.
    // en: Language: {language}
    "demo.language": "Sprache: {language}",
    // Demo status card, at the top, for a language that nobody has reviewed yet.
    // en: This translation is a draft.
    "demo.draft": "Diese Übersetzung ist ein Entwurf.",
  },
};
