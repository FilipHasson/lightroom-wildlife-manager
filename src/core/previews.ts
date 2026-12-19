import { createHash } from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { configDir } from "./config.ts";

/**
 * Raw files carry ready-made JPEGs. Sony ARW files hold a 160×120 thumbnail,
 * a 1616×1080 preview and, on newer bodies, a full-size 6000×4000 JPEG.
 * Reading those is a few hundred KB from the file and needs no raw decoding.
 * The photo files are only ever opened for reading.
 */

export type PreviewKind = "thumb" | "preview" | "full";

interface Embedded {
  start: number;
  length: number;
}

const TIFF_RAWS = new Set([".arw", ".nef", ".dng", ".cr2", ".tif", ".tiff", ".orf", ".pef", ".rw2"]);
const JPEGS = new Set([".jpg", ".jpeg"]);

/** Every JPEG referenced from the TIFF structure (IFD chain and SubIFDs), smallest first. */
function findJpegs(fd: number, fileSize: number): Embedded[] {
  const header = Buffer.alloc(8);
  fs.readSync(fd, header, 0, 8, 0);
  const order = header.toString("latin1", 0, 2);
  if (order !== "II" && order !== "MM") return [];
  const le = order === "II";
  const read = (offset: number, length: number): Buffer => {
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, offset);
    return buf;
  };
  const u16 = (b: Buffer, o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (b: Buffer, o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));

  const found: Embedded[] = [];
  const seen = new Set<number>();
  const walk = (start: number, depth: number) => {
    let offset = start;
    while (offset > 0 && offset + 2 < fileSize && !seen.has(offset) && seen.size < 64 && depth < 4) {
      seen.add(offset);
      const count = u16(read(offset, 2), 0);
      if (count === 0 || count > 1000) return;
      const entries = read(offset + 2, count * 12 + 4);
      let jpegStart = 0;
      let jpegLength = 0;
      const subIfds: number[] = [];
      for (let i = 0; i < count; i++) {
        const e = i * 12;
        const tag = u16(entries, e);
        const type = u16(entries, e + 2);
        const n = u32(entries, e + 4);
        const value = type === 3 && n === 1 ? u16(entries, e + 8) : u32(entries, e + 8);
        if (tag === 0x201) jpegStart = value;
        else if (tag === 0x202) jpegLength = value;
        else if (tag === 0x14a) {
          if (n === 1) subIfds.push(value);
          else if (n < 16) {
            const list = read(value, n * 4);
            for (let k = 0; k < n; k++) subIfds.push(u32(list, k * 4));
          }
        }
      }
      if (jpegStart > 0 && jpegLength > 0 && jpegStart + jpegLength <= fileSize) {
        found.push({ start: jpegStart, length: jpegLength });
      }
      for (const sub of subIfds) walk(sub, depth + 1);
      offset = u32(entries, count * 12);
    }
  };
  walk(u32(header, 4), 0);
  return found.sort((a, b) => a.length - b.length);
}

/**
 * Which embedded JPEG to use for each size. With three: thumbnail, preview,
 * full size. With two (older bodies): the larger is both preview and full size.
 */
export function pick(jpegs: Embedded[], kind: PreviewKind): Embedded | undefined {
  if (jpegs.length === 0) return undefined;
  if (kind === "thumb") return jpegs[0];
  if (kind === "full") return jpegs[jpegs.length - 1];
  return jpegs.length >= 3 ? jpegs[jpegs.length - 2] : jpegs[jpegs.length - 1];
}

/**
 * Where a preview sits in the file, [start, length], without reading it: what
 * the GPU worker is given. A plain JPEG file is the whole file.
 */
export function locatePreview(file: string, kind: PreviewKind): [number, number] | null {
  const ext = path.extname(file).toLowerCase();
  if (JPEGS.has(ext)) return [0, fs.statSync(file).size];
  if (!TIFF_RAWS.has(ext)) return null;
  const fd = fs.openSync(file, "r");
  try {
    const chosen = pick(findJpegs(fd, fs.fstatSync(fd).size), kind);
    return chosen ? [chosen.start, chosen.length] : null;
  } finally {
    fs.closeSync(fd);
  }
}

/** The JPEG bytes to show for a photo file, or null if there isn't one. */
export function readPreview(file: string, kind: PreviewKind): Buffer | null {
  const ext = path.extname(file).toLowerCase();
  if (JPEGS.has(ext)) return fs.readFileSync(file);
  if (!TIFF_RAWS.has(ext)) return null;
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const chosen = pick(findJpegs(fd, size), kind);
    if (chosen) {
      const out = Buffer.alloc(chosen.length);
      fs.readSync(fd, out, 0, chosen.length, chosen.start);
      // Must look like a JPEG; some raws reference other data with these tags.
      if (out[0] === 0xff && out[1] === 0xd8) return out;
    }
  } finally {
    fs.closeSync(fd);
  }
  // No preview inside: the one the worker decoded, if a scan has been through.
  const decoded = decodedFor(file);
  const jpeg = kind === "full" ? decoded.full : decoded.preview;
  return fs.existsSync(jpeg) ? fs.readFileSync(jpeg) : null;
}

// ---------- files with no preview inside ----------
//
// Some files carry no JPEG at all: linear DNGs from denoisers (Topaz Photo,
// DxO), raw DNGs from Lightroom Mobile, TIFFs saved from Photoshop. The worker
// decodes those once and keeps the JPEGs in the app's own folder (never next
// to the photo, which is only ever read), named for the file's path, size and
// time, so a file saved again is decoded again.

/** Files the worker can decode when they have no preview inside. */
const DECODABLE = new Set([".dng", ".tif", ".tiff"]);

/** Where the worker keeps a decoded file's JPEGs: about 1600 px, and full size. */
export function decodedFor(file: string): { preview: string; full: string } {
  let stamp = "";
  try {
    const st = fs.statSync(file);
    stamp = `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    // Missing file: nothing will be found under this name.
  }
  const id = createHash("sha1").update(`${path.resolve(file)}|${stamp}`).digest("hex").slice(0, 24);
  const dir = path.join(configDir(), "decoded", id.slice(0, 2));
  return { preview: path.join(dir, `${id}-preview.jpg`), full: path.join(dir, `${id}.jpg`) };
}

/** A JPEG the worker can read for a photo: inside the file, or decoded earlier. */
export interface PreviewSource {
  file: string;
  span: [number, number];
}

export function previewSource(file: string, kind: PreviewKind): PreviewSource | null {
  const span = locatePreview(file, kind);
  if (span) return { file, span };
  const decoded = decodedFor(file);
  const jpeg = kind === "full" ? decoded.full : decoded.preview;
  return fs.existsSync(jpeg) ? { file: jpeg, span: [0, fs.statSync(jpeg).size] } : null;
}

/** Whether the worker can make a preview for a file that has none. */
export function canDecode(file: string): boolean {
  return DECODABLE.has(path.extname(file).toLowerCase());
}

// ---------- Lightroom's own previews ----------
//
// For a file with no preview inside that hasn't been decoded yet (a DNG or
// TIFF no scan has reached), the preview Lightroom made of it: plain JPEGs at
// a few sizes next to the catalog, in "<catalog> Previews.lrdata". Read only.
// They are rendered with Lightroom's edits and crop but stored unturned, with
// the turn they need beside them; many are only 320 px across: fine for a
// tile until a scan decodes the file.

const TURN: Record<string, number> = { AB: 0, BC: 90, CD: 180, DA: 270 };

/** The largest preview Lightroom has of a photo (by catalog id) and the turn (degrees clockwise) it needs, or null. */
export function lightroomPreview(catalogPath: string, imageId: number): { jpeg: Buffer; rotate: number } | null {
  const dir = catalogPath.replace(/\.lrcat$/i, "") + " Previews.lrdata";
  const index = path.join(dir, "previews.db");
  if (!fs.existsSync(index)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(index, { readOnly: true });
    const row = db
      .prepare(
        `SELECT e.uuid AS uuid, e.digest AS digest, e.orientation AS orientation, l.longDimension AS side FROM ImageCacheEntry e
           LEFT JOIN PyramidLevel l ON l.uuid = e.uuid AND l.digest = e.digest
          WHERE e.imageId = ? ORDER BY l.longDimension DESC LIMIT 1`,
      )
      .get(imageId) as { uuid: string; digest: string; orientation: string | null; side: number | null } | undefined;
    if (!row) return null;
    const turned = (jpeg: Buffer | null) => (jpeg ? { jpeg, rotate: TURN[row.orientation ?? "AB"] ?? 0 } : null);
    const folder = path.join(dir, row.uuid[0]!, row.uuid.slice(0, 4));
    // Lightroom Classic 13 and later: one JPEG per size.
    if (row.side) {
      const level = path.join(folder, `${row.uuid}-${row.digest}_${row.side}`);
      if (fs.existsSync(level)) return turned(jpegOrNull(fs.readFileSync(level)));
    }
    // Before that: one .lrprev file of "AgHg" sections, the last the largest.
    const old = path.join(folder, `${row.uuid}-${row.digest}.lrprev`);
    return fs.existsSync(old) ? turned(largestSection(fs.readFileSync(old))) : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

const jpegOrNull = (b: Buffer) => (b[0] === 0xff && b[1] === 0xd8 ? b : null);

function largestSection(b: Buffer): Buffer | null {
  let best: Buffer | null = null;
  for (let at = b.indexOf("AgHg"); at >= 0 && at + 24 <= b.length; ) {
    const header = b.readUInt16BE(at + 4);
    const length = Number(b.readBigUInt64BE(at + 8));
    const padding = Number(b.readBigUInt64BE(at + 16));
    const data = jpegOrNull(b.subarray(at + header, at + header + length));
    if (data && (!best || data.length > best.length)) best = data;
    const next = at + header + length + padding;
    at = next > at ? b.indexOf("AgHg", next) : -1;
  }
  return best;
}
