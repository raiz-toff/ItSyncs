/**
 * The merge policy (constitution VI): notes are merged line by line, and only where the two changes
 * are clearly apart. Everything else is opaque and becomes a second copy. Every merge is validated:
 * frontmatter, code fences and tables must still be whole, or the two versions are both kept.
 *
 * It is the same code on the device, which merges, and on the server, which validates.
 */
import {
  type MergeInput,
  type MergePolicy,
  type MergeResult,
  utf8Encode,
  type ValidationResult,
  type VaultPath,
} from "@obsidockd/protocol";
import { mergeLines } from "./diff.js";
import { utf8Text } from "./utf8.js";

export const MERGE_MAX_BYTES = 1024 * 1024;
export const MERGE_MAX_LINES = 20_000;

const conflict = (reason: string): MergeResult => ({ kind: "conflict", reason });
const rejected = (reason: string): ValidationResult => ({ kind: "rejected", reason });

const lineText = (line: string): string => (line.endsWith("\r") ? line.slice(0, -1) : line);

/** Where the frontmatter ends: the index after its closing line. 0 is none, null is not closed. */
export function frontmatterEnd(lines: readonly string[]): number | null {
  if (lineText(lines[0] ?? "") !== "---") return 0;
  for (let i = 1; i < lines.length; i++) {
    const line = lineText(lines[i] as string);
    if (line === "---" || line === "...") return i + 1;
  }
  return null;
}

function keysRepeat(lines: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const line of lines) {
    const key = /^([^\s#:'"[\]{}-][^:]*):(?:\s|$)/.exec(lineText(line))?.[1]?.trimEnd();
    if (key === undefined) continue;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/** The lines outside of code, or null when a fence is not closed. */
function outsideCode(lines: readonly string[]): string[] | null {
  const out: string[] = [];
  let fence: { readonly mark: string; readonly length: number } | null = null;
  for (const raw of lines) {
    // A fence may stand in a quote or a callout.
    const line = lineText(raw).replace(/^(?: {0,3}> ?)+/, "");
    const found = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    const run = found?.[1] ?? "";
    const rest = found?.[2] ?? "";
    if (fence === null) {
      if (run !== "" && !(run.startsWith("`") && rest.includes("`"))) {
        fence = { mark: run.charAt(0), length: run.length };
      } else out.push(line);
    } else if (run.startsWith(fence.mark) && run.length >= fence.length && rest.trim() === "") {
      fence = null;
    }
  }
  return fence === null ? out : null;
}

const DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function cells(line: string): number {
  const bare = line
    .trim()
    .replace(/\\\|/g, "")
    .replace(/\[\[[^\]]*\]\]/g, "")
    .replace(/`[^`]*`/g, "");
  return bare.replace(/^\|/, "").replace(/\|$/, "").split("|").length;
}

function tableBroken(lines: readonly string[]): boolean {
  for (let i = 1; i < lines.length; i++) {
    const rule = lines[i] as string;
    const header = lines[i - 1] as string;
    if (!rule.includes("|") || !DELIMITER.test(rule) || !header.includes("|")) continue;
    const columns = cells(rule);
    if (cells(header) !== columns) return true;
    for (let row = i + 1; row < lines.length; row++) {
      const line = lines[row] as string;
      if (line.trim() === "" || !line.includes("|")) break;
      if (DELIMITER.test(line) || cells(line) > columns) return true;
    }
  }
  return false;
}

/** Why a note's structure is not whole, or null. */
export function noteProblem(lines: readonly string[]): string | null {
  const end = frontmatterEnd(lines);
  if (end === null) return "frontmatter-open";
  if (end > 0 && keysRepeat(lines.slice(1, end - 1))) return "frontmatter-key-twice";
  const body = outsideCode(lines.slice(end));
  if (body === null) return "code-fence-open";
  if (tableBroken(body)) return "table-broken";
  if (body.some((line) => /^(<{7}|>{7}|\|{7})(\s|$)/.test(line))) return "conflict-markers";
  return null;
}

export class NoteMerge implements MergePolicy {
  readonly id = "note-lines-1";

  mergeability(path: VaultPath): "mergeable" | "opaque" {
    const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
    if (!name.endsWith(".md") || name.endsWith(".excalidraw.md")) return "opaque";
    return "mergeable";
  }

  merge(input: MergeInput): MergeResult {
    if (this.mergeability(input.path) === "opaque") return conflict("opaque-file-type");
    const texts = [input.base, input.device, input.server].map(textToMerge);
    const [base, device, server] = texts;
    if (base == null || device == null || server == null) return conflict("not-mergeable-text");
    if (device.join("\n") === server.join("\n")) {
      return { kind: "merged", content: Uint8Array.from(input.server) };
    }
    // A note's properties belong together: two changes to them are for a person to combine.
    const head = [base, device, server].map(frontmatterOf);
    if (head.includes(null)) return conflict("frontmatter-open");
    if (head[0] !== head[1] && head[0] !== head[2] && head[1] !== head[2]) {
      return conflict("frontmatter-both");
    }
    const merged = mergeLines(base, device, server);
    if (merged === null) return conflict("changes-touch");
    const problem = noteProblem(merged);
    if (problem !== null) return conflict(problem);
    const content = utf8Encode(merged.join("\n"));
    return content.length > MERGE_MAX_BYTES
      ? conflict("not-mergeable-text")
      : { kind: "merged", content };
  }

  validate({ path, content }: { path: VaultPath; content: Uint8Array }): ValidationResult {
    if (this.mergeability(path) === "opaque") return rejected("opaque-file-type");
    const lines = textToMerge(content);
    if (lines === null) return rejected("not-mergeable-text");
    const problem = noteProblem(lines);
    return problem === null ? { kind: "accepted" } : rejected(problem);
  }
}

function textToMerge(bytes: Uint8Array): string[] | null {
  if (bytes.length > MERGE_MAX_BYTES) return null;
  const text = utf8Text(bytes);
  if (text === null || text.includes("\0")) return null;
  const lines = text.split("\n");
  return lines.length > MERGE_MAX_LINES ? null : lines;
}

function frontmatterOf(lines: readonly string[]): string | null {
  const end = frontmatterEnd(lines);
  return end === null ? null : lines.slice(0, end).join("\n");
}
