import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** The smallest bytes a browser would call a JPEG, padded to `size`, tagged with `mark`. */
export function fakeJpeg(size: number, mark: number): Buffer {
  const buf = Buffer.alloc(size, mark);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[size - 2] = 0xff;
  buf[size - 1] = 0xd9;
  return buf;
}

/**
 * A little-endian TIFF laid out like a Sony ARW: IFD0 holds the preview,
 * IFD1 the thumbnail, and IFD0 points at a SubIFD with the full-size JPEG.
 */
export function fakeRaw(jpegs: { thumb: Buffer; preview: Buffer; full?: Buffer }): Buffer {
  const ifd = (entries: [number, number, number, number][], next: number) => {
    const b = Buffer.alloc(2 + entries.length * 12 + 4);
    b.writeUInt16LE(entries.length, 0);
    entries.forEach(([tag, type, count, value], i) => {
      const o = 2 + i * 12;
      b.writeUInt16LE(tag, o);
      b.writeUInt16LE(type, o + 2);
      b.writeUInt32LE(count, o + 4);
      b.writeUInt32LE(value, o + 8);
    });
    b.writeUInt32LE(next, 2 + entries.length * 12);
    return b;
  };
  const ifd0At = 8;
  const ifd0Size = 2 + 3 * 12 + 4;
  const ifd1At = ifd0At + ifd0Size;
  const ifd1Size = 2 + 2 * 12 + 4;
  const subAt = ifd1At + ifd1Size;
  const subSize = 2 + 2 * 12 + 4;
  const previewAt = subAt + subSize;
  const thumbAt = previewAt + jpegs.preview.length;
  const fullAt = thumbAt + jpegs.thumb.length;
  const header = Buffer.from([0x49, 0x49, 0x2a, 0x00, ifd0At, 0, 0, 0]);
  const ifd0 = ifd(
    [
      [0x14a, 4, 1, jpegs.full ? subAt : 0],
      [0x201, 4, 1, previewAt],
      [0x202, 4, 1, jpegs.preview.length],
    ],
    ifd1At,
  );
  const ifd1 = ifd(
    [
      [0x201, 4, 1, thumbAt],
      [0x202, 4, 1, jpegs.thumb.length],
    ],
    0,
  );
  const sub = ifd(
    [
      [0x201, 4, 1, jpegs.full ? fullAt : 0],
      [0x202, 4, 1, jpegs.full?.length ?? 0],
    ],
    0,
  );
  return Buffer.concat([header, ifd0, ifd1, sub, jpegs.preview, jpegs.thumb, jpegs.full ?? Buffer.alloc(0)]);
}

export interface Fixture {
  dir: string;
  catalog: string;
  folderId: number;
  cleanup: () => void;
}

/** Capture times (seconds after 07:00:00) of the photos in the test folder. */
export const SHOTS = [0, 1, 2, 3, 30, 31, 120, 400, 401, 402];

/**
 * A catalog with the columns this tool reads from Lightroom Classic's tables,
 * one folder of ARW files on disk, and one virtual copy (which must be ignored).
 */
export function makeFixture(): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lbm-test-"));
  const photos = path.join(dir, "DSLR Photos", "2026", "5-18-2026-tommy-thompson");
  fs.mkdirSync(photos, { recursive: true });
  const catalog = path.join(dir, "Main Catalog.lrcat");
  const db = new DatabaseSync(catalog);
  db.exec(`
    CREATE TABLE AgLibraryRootFolder (id_local INTEGER PRIMARY KEY, id_global UNIQUE NOT NULL, absolutePath UNIQUE NOT NULL DEFAULT '', name NOT NULL DEFAULT '');
    CREATE TABLE AgLibraryFolder (id_local INTEGER PRIMARY KEY, id_global UNIQUE NOT NULL, parentId INTEGER, pathFromRoot NOT NULL DEFAULT '', rootFolder INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE AgLibraryFile (id_local INTEGER PRIMARY KEY, id_global UNIQUE NOT NULL, baseName NOT NULL DEFAULT '', extension NOT NULL DEFAULT '', folder INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE Adobe_images (id_local INTEGER PRIMARY KEY, id_global UNIQUE NOT NULL, captureTime, masterImage INTEGER, orientation, pick NOT NULL DEFAULT 0, rating, rootFile INTEGER NOT NULL DEFAULT 0);
  `);
  const root = `${path.join(dir, "DSLR Photos").replaceAll("\\", "/")}/`;
  db.prepare("INSERT INTO AgLibraryRootFolder VALUES (1, 'R1', ?, 'DSLR Photos')").run(root);
  db.prepare("INSERT INTO AgLibraryFolder VALUES (10, 'F10', NULL, '2026/', 1)").run();
  db.prepare("INSERT INTO AgLibraryFolder VALUES (11, 'F11', 10, '2026/5-18-2026-tommy-thompson/', 1)").run();
  SHOTS.forEach((s, i) => {
    const name = `A930${String(i + 1).padStart(4, "0")}`;
    fs.writeFileSync(
      path.join(photos, `${name}.ARW`),
      fakeRaw({ thumb: fakeJpeg(40, 1), preview: fakeJpeg(200, 2), full: fakeJpeg(900, 3) }),
    );
    const t = new Date(Date.UTC(2026, 4, 18, 7, 0, s)).toISOString().slice(0, 19);
    db.prepare("INSERT INTO AgLibraryFile VALUES (?, ?, ?, 'ARW', 11)").run(100 + i, `FILE${i}`, name);
    db.prepare("INSERT INTO Adobe_images VALUES (?, ?, ?, NULL, 'AB', 0, NULL, ?)").run(1000 + i, `IMG-${i}`, t, 100 + i);
  });
  // A virtual copy of the first photo.
  db.prepare("INSERT INTO Adobe_images VALUES (2000, 'IMG-copy', ?, 1000, 'AB', 0, NULL, 100)").run("2026-05-18T07:00:00");
  // Lightroom's file kind; a video in the folder is never shown or scanned.
  db.exec("ALTER TABLE Adobe_images ADD COLUMN fileFormat NOT NULL DEFAULT 'RAW'");
  db.prepare("INSERT INTO AgLibraryFile VALUES (990, 'FILE-video', 'C0001', 'MP4', 11)").run();
  db.prepare("INSERT INTO Adobe_images VALUES (9000, 'VID-1', '2026-05-18T07:00:03', NULL, 'AB', 0, NULL, 990, 'VIDEO')").run();
  db.close();
  return { dir, catalog, folderId: 11, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
