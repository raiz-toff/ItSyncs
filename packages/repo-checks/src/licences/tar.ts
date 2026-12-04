import { gunzipSync } from "node:zlib";

export interface TarFile {
  /** Path inside the archive. */
  path: string;
  data: Uint8Array;
}

function cstring(b: Uint8Array, start: number, end: number): string {
  let e = start;
  while (e < end && b[e] !== 0) e++;
  return new TextDecoder().decode(b.subarray(start, e));
}

/** Reads the regular files of a gzip-compressed tar archive, such as an npm package tarball. */
export function readTarball(gz: Uint8Array): TarFile[] {
  const b = gunzipSync(gz);
  const files: TarFile[] = [];
  let pos = 0;
  let longName: string | undefined;
  let paxPath: string | undefined;
  while (pos + 512 <= b.length) {
    const header = b.subarray(pos, pos + 512);
    if (header.every((x) => x === 0)) break;
    const name = cstring(header, 0, 100);
    const size = Number.parseInt(cstring(header, 124, 136).trim() || "0", 8);
    const type = String.fromCharCode(header[156] ?? 0);
    const prefix = cstring(header, 345, 500);
    const dataStart = pos + 512;
    const data = b.subarray(dataStart, dataStart + size);
    pos = dataStart + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = cstring(data, 0, data.length);
    } else if (type === "x") {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(new TextDecoder().decode(data));
      paxPath = m?.[1];
    } else if (type === "0" || type === "\0") {
      const full = longName ?? paxPath ?? (prefix ? `${prefix}/${name}` : name);
      files.push({ path: full, data: new Uint8Array(data) });
      longName = undefined;
      paxPath = undefined;
    }
  }
  return files;
}
