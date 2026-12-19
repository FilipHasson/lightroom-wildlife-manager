import fs from "node:fs";
import path from "node:path";
import { readLwmIds } from "./lwm-id.ts";

/**
 * What's already in the export folder, read from the JPEGs themselves, so a file you delete
 * there counts as not exported again. Each export says which photo it came from in its EXIF
 * description (its LWM ID); older exports there have the species name instead, and the date
 * the photo was taken. Only reads.
 */

export interface ExportedFile {
  file: string;
  /** The LWM ID in its description, if it has one. */
  lwm: string | null;
  description: string;
  /** "2024-05-02", from the date the photo was taken, if it was kept. */
  day: string | null;
}

/** By path; read again only when a file's size or time changes. */
const cache = new Map<string, { stamp: string; info: ExportedFile }>();

export function exportedFiles(dir: string): ExportedFile[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: ExportedFile[] = [];
  for (const name of names) {
    if (!/\.jpe?g$/i.test(name)) continue;
    const file = path.join(dir, name);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const stamp = `${st.size}|${st.mtimeMs}`;
    let c = cache.get(file);
    if (c?.stamp !== stamp) {
      const { description, day } = readExif(file);
      c = { stamp, info: { file: name, lwm: readLwmIds(description)[0] ?? null, description, day } };
      cache.set(file, c);
    }
    out.push(c.info);
  }
  return out;
}

/** ImageDescription and the day from DateTimeOriginal, from a JPEG's EXIF. Empty if it has none. */
export function readExif(file: string): { description: string; day: string | null } {
  const none = { description: "", day: null };
  let buf: Buffer;
  try {
    const fd = fs.openSync(file, "r");
    try {
      buf = Buffer.alloc(256 * 1024);
      buf = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return none;
  }
  if (buf.readUInt16BE(0) !== 0xffd8) return none;
  // Find the EXIF segment (APP1, "Exif\0\0").
  let at = 2;
  while (at + 4 <= buf.length && buf[at] === 0xff) {
    const marker = buf[at + 1]!;
    const size = buf.readUInt16BE(at + 2);
    if (marker === 0xe1 && buf.toString("latin1", at + 4, at + 10) === "Exif\0\0") return tiff(buf.subarray(at + 10, at + 2 + size));
    if (marker === 0xda) break; // the picture itself: no EXIF before it
    at += 2 + size;
  }
  return none;
}

function tiff(t: Buffer): { description: string; day: string | null } {
  const out = { description: "", day: null as string | null };
  if (t.length < 8) return out;
  const le = t.toString("latin1", 0, 2) === "II";
  const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o: number) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  /** An ASCII value: inline when 4 bytes or fewer, else at its offset. */
  const text = (entry: number) => {
    const count = u32(entry + 4);
    const start = count <= 4 ? entry + 8 : u32(entry + 8);
    if (start + count > t.length) return "";
    return t.toString("utf8", start, start + count).replace(/\0+$/, "").trim();
  };
  const entries = (ifd: number, each: (tag: number, entry: number) => void) => {
    if (ifd + 2 > t.length) return;
    const n = u16(ifd);
    for (let i = 0; i < n && ifd + 2 + i * 12 + 12 <= t.length; i++) each(u16(ifd + 2 + i * 12), ifd + 2 + i * 12);
  };
  let exifIfd = 0;
  entries(u32(4), (tag, e) => {
    if (tag === 0x010e) out.description = text(e);
    if (tag === 0x8769) exifIfd = u32(e + 8);
  });
  if (exifIfd)
    entries(exifIfd, (tag, e) => {
      if (tag !== 0x9003) return;
      const m = /^(\d{4}):(\d{2}):(\d{2})/.exec(text(e));
      if (m) out.day = `${m[1]}-${m[2]}-${m[3]}`;
    });
  return out;
}
