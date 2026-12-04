import { PAGES, type PageName } from "../words.js";

export interface Route {
  readonly page: PageName;
  /** The file, conflict or other thing the page is about. */
  readonly id: string | null;
}

/** The part after the hash, so the page works under any path with no help from the server. */
export function parseRoute(hash: string): Route {
  const [, page = "", id] = /^#?\/?([^/]*)(?:\/(.*))?$/.exec(hash) ?? [];
  const known = Object.hasOwn(PAGES, page) ? (page as PageName) : "overview";
  let decoded: string | null = null;
  try {
    decoded = id === undefined || id === "" ? null : decodeURIComponent(id);
  } catch {
    // An address that can't be read names nothing.
  }
  return { page: known, id: decoded };
}

export function hrefOf(page: PageName, id: string | null = null): string {
  return id === null ? `#/${page}` : `#/${page}/${encodeURIComponent(id)}`;
}
