/**
 * नेपाली (Nepali). One file for the language: every text has its id, a note that says where it is
 * shown, and the English text it translates. A text missing here is shown in English.
 *
 * Draft: written by the project, not yet read by a second person whose first language is Nepali.
 * Numbers are written in Devanagari digits (१२३), as the runtime does for "ne"; sentences end with
 * the purna biram (।).
 */
import type { Translation } from "../catalog.js";

export const ne: Translation = {
  locale: "ne",
  name: "नेपाली",
  status: "draft",
  messages: {
    // Demo status card: its heading. The name of the plugin's view.
    // en: Sync
    "demo.title": "सिङ्क",
    // Demo status card: the state when nothing is waiting. One or two words.
    // en: Synced
    "demo.synced.label": "सिङ्क भयो",
    // Demo status card, under "Synced". {when} is a time such as "5 minutes ago" or "yesterday", already in your language.
    // en: Checked {when}.
    "demo.synced.checked": "{when} जाँच गरियो।",
    // Demo status card, while changes wait to be sent. {n} is how many; # writes it.
    // en: {n, plural, one {# change to send, kept here.} other {# changes to send, kept here.}}
    "demo.sending.line":
      "{n, plural, one {पठाउन बाँकी # परिवर्तन यहीँ राखिएको छ।} other {पठाउन बाँकी # परिवर्तनहरू यहीँ राखिएका छन्।}}",
    // Demo status card: the state when the server does not answer. One word if you can.
    // en: Offline
    "demo.offline.label": "अफलाइन",
    // Demo status card, under "Offline". {n} is how many changes wait; =0 is the text for none.
    // en: {n, plural, =0 {What you write is saved here.} one {# change waits on this device.} other {# changes wait on this device.}}
    "demo.offline.line":
      "{n, plural, =0 {तपाईंले लेखेको कुरा यहीँ सेभ हुन्छ।} one {# परिवर्तन यस डिभाइसमा पर्खिरहेको छ।} other {# परिवर्तनहरू यस डिभाइसमा पर्खिरहेका छन्।}}",
    // Demo status card: the progress of a check of all files. {done} files of {total} are checked.
    // en: Checking files, {done, number} of {total, number}
    "demo.checking": "फाइलहरू जाँच हुँदै, {total, number} मध्ये {done, number}",
    // Demo status card: one large file on its way. {name} is the file's name; {percent} is already written, such as "45%".
    // en: {direction, select, upload {Uploading {name}, {percent}} other {Downloading {name}, {percent}}}
    "demo.transfer":
      "{direction, select, upload {{name} अपलोड हुँदै, {percent}} other {{name} डाउनलोड हुँदै, {percent}}}",
    // Demo status card, when the device is full. {size} is already written, such as "2.5 GB".
    // en: Free at least {size}: empty the trash, or remove files or apps you do not need.
    "demo.diskFull":
      "कम्तीमा {size} ठाउँ खाली गर्नुहोस्: रद्दी टोकरी खाली गर्नुहोस्, वा नचाहिने फाइल वा एप हटाउनुहोस्।",
    // Demo status card: the state when the person must decide something. A short label.
    // en: {n, plural, one {# item needs attention} other {# items need attention}}
    "demo.needsAttention": "{n, plural, one {# कुरामा ध्यान दिनुपर्छ} other {# कुराहरूमा ध्यान दिनुपर्छ}}",
    // Demo status card: a button. =1 is for exactly one copy, which is not the same as "one": in some languages 21 uses the "one" form.
    // en: {n, plural, =1 {Remove the copy} other {Remove all # copies}}
    "demo.removeAll": "{n, plural, =1 {प्रतिलिपि हटाउनुहोस्} other {सबै # प्रतिलिपिहरू हटाउनुहोस्}}",
    // Demo status card: folders that are not synced on this device. {folders} is a list already written in your language, such as "Archive, Media and Old".
    // en: Skipped here: {folders}.
    "demo.skipped": "यहाँ छोडिएका फोल्डरहरू: {folders}।",
    // Demo status card, at the bottom. {date} is a date and time already written in your language.
    // en: Last synced: {date}.
    "demo.lastSynced": "पछिल्लो पटक सिङ्क: {date}।",
    // Demo status card. {kind} is "file" or "folder", so languages with gender can write each its own way. {name} is the name.
    // en: {kind, select, file {The file {name} is kept.} folder {The folder {name} is kept.} other {{name} is kept.}}
    "demo.kept":
      "{kind, select, file {फाइल {name} राखिएको छ।} folder {फोल्डर {name} राखिएको छ।} other {{name} राखिएको छ।}}",
    // Demo status card: a button. A verb first.
    // en: Sync now
    "demo.syncNow": "अहिले सिङ्क गर्नुहोस्",
    // Demo status card, at the top: the language this card is in. {language} is its own name.
    // en: Language: {language}
    "demo.language": "भाषा: {language}",
    // Demo status card, at the top, for a language that nobody has reviewed yet.
    // en: This translation is a draft.
    "demo.draft": "यो अनुवाद मस्यौदा हो।",
  },
};
