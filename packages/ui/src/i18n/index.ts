/**
 * Texts in other languages (specs/010-languages). The plugin and the admin page use the same parts:
 *
 *   const choice = pluginLocale({ obsidian: getLanguage(), system: navigator.languages }, AVAILABLE);
 *   const tr = createTranslator({ choice, translations: TRANSLATIONS });
 *   tr.t(DEMO.sendingLine, { n: 3 });
 */
export * from "./catalog.js";
export * from "./formats.js";
export * from "./locale.js";
export {
  argumentsOf,
  formatParts,
  MessageSyntaxError,
  type MessageValue,
  MessageValueError,
  type MessageValues,
  PLURAL_FORMS,
  type PluralForm,
  parseMessage,
  printParts,
} from "./message.js";
export * from "./pseudo.js";
export * from "./registry.js";
export * from "./translator.js";
