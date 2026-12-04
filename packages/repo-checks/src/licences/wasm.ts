import { createHash } from "node:crypto";
import { exists, isRecord, readJson } from "../fs-util.js";
import { CheckError, type Violation } from "../report.js";
import { evaluateLicence } from "./spdx.js";

const MAGIC = [0x00, 0x61, 0x73, 0x6d];
const HEADER = [...MAGIC, 0x01, 0x00, 0x00, 0x00];

/** Base64 text that a WASM module header produces at each of the three byte alignments. */
function base64Needles(): string[] {
  const needles = new Set<string>(["AGFzbQ"]);
  for (let pad = 0; pad < 3; pad++) {
    const b64 = Buffer.from([...new Array<number>(pad).fill(0), ...HEADER]).toString("base64");
    const start = Math.ceil((8 * pad) / 6);
    const end = Math.floor((8 * (pad + HEADER.length)) / 6);
    const needle = b64.slice(start, end);
    needles.add(needle);
    needles.add(needle.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return [...needles];
}
const BASE64_NEEDLES = base64Needles();

const HEX_BYTE = (hex: string): string => `(?:0x|\\\\x|\\\\u00)?${hex}`;
const SEP = "[\\s,:;_\\-]*";
const HEX_FORM = new RegExp(["00", "61", "73", "6d"].map(HEX_BYTE).join(SEP), "i");
const ESCAPED_ASM = /(?:\\0|\\x00|\\u0000|\\u\{0+\})asm/i;
const NUMERIC_ARRAY = /(?<![\d.])0\s*,\s*97\s*,\s*115\s*,\s*109(?!\d)/;
const WEBASSEMBLY = /\bWebAssembly\b/;

/** Returns the reasons a file needs a manifest entry. An empty list means the file is not WASM. */
export function detectWasm(content: Uint8Array): string[] {
  const reasons: string[] = [];
  if (content.length >= 4 && MAGIC.every((v, i) => content[i] === v)) {
    reasons.push("begins with the WASM magic bytes 00 61 73 6D");
  }
  const text = Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString(
    "latin1",
  );
  if (BASE64_NEEDLES.some((n) => text.includes(n)))
    reasons.push("contains the WASM module header in base64");
  if (HEX_FORM.test(text)) reasons.push("contains the WASM module header as hex or escaped bytes");
  if (ESCAPED_ASM.test(text)) reasons.push("contains the WASM module header as an escaped string");
  if (NUMERIC_ARRAY.test(text)) reasons.push("contains the WASM module header as a numeric array");
  if (WEBASSEMBLY.test(text)) reasons.push("names the WebAssembly identifier");
  return reasons;
}

export interface ManifestComponent {
  name: string;
  licence: string;
}

export interface ManifestEntry {
  package: string;
  file: string;
  sha256: string;
  sourceRepository: string;
  sourceRevision: string;
  components: ManifestComponent[];
}

/** Reads `licences/wasm-manifest.json`: `{ "entries": [ ... ] }`. */
export function loadManifest(file: string): ManifestEntry[] {
  if (!exists(file)) throw new CheckError(`${file} is missing`);
  const json = readJson(file);
  if (!isRecord(json) || !Array.isArray(json.entries)) {
    throw new CheckError(`${file} must be an object with an entries array`);
  }
  return json.entries.map((e, i) => {
    if (!isRecord(e)) throw new CheckError(`${file}: entry ${i} is not an object`);
    const str = (k: string): string => (typeof e[k] === "string" ? (e[k] as string) : "");
    const components = Array.isArray(e.components)
      ? e.components.map((c) => ({
          name: isRecord(c) && typeof c.name === "string" ? c.name : "",
          licence: isRecord(c) && typeof c.licence === "string" ? c.licence : "",
        }))
      : [];
    return {
      package: str("package"),
      file: str("file"),
      sha256: str("sha256"),
      sourceRepository: str("sourceRepository"),
      sourceRevision: str("sourceRevision"),
      components,
    };
  });
}

export const sha256Hex = (data: Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

/** Checks one file against the manifest. `location` is used in messages. */
export function checkWasmFile(
  pkg: string,
  file: string,
  content: Uint8Array,
  manifest: readonly ManifestEntry[],
  location: string,
): Violation[] {
  const reasons = detectWasm(content);
  if (reasons.length === 0) return [];
  const mk = (reason: string): Violation => ({ file: location, rule: "wasm", reason });
  const entry = manifest.find((e) => e.package === pkg && e.file === file);
  if (!entry) {
    return [
      mk(`${reasons.join("; ")}, and licences/wasm-manifest.json has no entry for ${pkg} ${file}`),
    ];
  }
  const out: Violation[] = [];
  const hash = sha256Hex(content);
  if (entry.sha256.toLowerCase() !== hash) {
    out.push(
      mk(
        `sha256 ${hash} differs from the manifest entry (${entry.sha256}); review the entry again`,
      ),
    );
  }
  if (entry.sourceRepository === "") out.push(mk("manifest entry has no sourceRepository"));
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(entry.sourceRevision)) {
    out.push(mk("manifest entry needs an exact sourceRevision, a full commit hash"));
  }
  if (entry.components.length === 0) {
    out.push(mk("manifest entry lists no statically linked components and their licences"));
  }
  for (const c of entry.components) {
    const r = evaluateLicence(c.licence);
    if (!r.ok) out.push(mk(`component ${c.name || "(unnamed)"}: ${r.reason}`));
  }
  return out;
}
