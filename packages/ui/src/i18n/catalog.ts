/**
 * How texts are written down (specs/010-languages, section 4).
 *
 * The English text is the source. It lives in code, next to a short note that says where the text
 * is shown, so a translator knows what it is for. Each other language is one file of its own that
 * maps a text's id to the translated text. A text a language lacks is shown in English: a person
 * never sees an id.
 */
import type { MessageValues } from "./message.js";

export type NoValues = Readonly<Record<never, never>>;

export interface Message<V extends MessageValues = NoValues> {
  /** Stable, and never shown: "area.screen.what". A changed meaning gets a new id. */
  readonly id: string;
  /** The English text, in ICU MessageFormat (see `message.ts`). */
  readonly text: string;
  /** For translators: where the text is shown, and what each `{value}` holds. */
  readonly where: string;
  /** Only for the type checker: the values the text needs. */
  readonly values?: V;
}

/** One English text. `V` names its values: `message<{ n: number }>(…)`. */
export function message<V extends MessageValues = NoValues>(
  id: string,
  text: string,
  where: string,
): Message<V> {
  return { id, text, where };
}

/** Every text of one area, for the check and for the translators' files. */
export interface Catalog {
  /** The first part of each id. */
  readonly area: string;
  /** The file the English texts are in, from the repository's root. */
  readonly file: string;
  /** The name the texts are exported under, as `t(NAME.key)` reads them. */
  readonly exportName: string;
  readonly messages: Readonly<Record<string, Message<MessageValues>>>;
}

/** The texts of one language. */
export interface Translation {
  /** A BCP 47 tag: "de", "ne", "pt-BR". */
  readonly locale: string;
  /** The language's own name, as the language list shows it: "Deutsch", "नेपाली". */
  readonly name: string;
  /**
   * "draft": written, and not yet read by a second person who speaks the language. The admin page
   * can mark such a language in its list.
   */
  readonly status: "draft" | "reviewed";
  /** id → text. An id this language lacks is shown in English. */
  readonly messages: Readonly<Record<string, string>>;
}
