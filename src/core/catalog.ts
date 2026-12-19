import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * Read-only access to a Lightroom Classic catalog. This tool never writes to
 * the catalog: every connection is opened read-only, which is safe while
 * Lightroom has it open.
 */

export interface Folder {
  id: number;
  /** Full path with forward slashes and a trailing slash, e.g. `A:/DSLR Photos/2026/x/`. */
  path: string;
  /** Photos directly in this folder (not in subfolders). Virtual copies excluded. */
  photos: number;
}

export interface Photo {
  /** Adobe_images.id_local: what the UI and image URLs use. */
  id: number;
  /** Adobe_images.id_global: stable across catalog rebuilds; what labels are stored against. */
  global: string;
  name: string;
  /** Absolute file path with forward slashes. */
  file: string;
  /** The folder it's in, with a trailing slash. */
  folder: string;
  /** Capture time as written by Lightroom (camera local time, no zone). */
  captureTime: string | null;
  /** Milliseconds, comparing capture times only to each other. */
  time: number | null;
  /** Degrees clockwise to rotate the embedded preview so it displays upright. */
  rotate: number;
  rating: number | null;
  pick: number;
}

function open(catalogPath: string): DatabaseSync {
  if (!fs.existsSync(catalogPath)) throw new Error(`There's no catalog at ${catalogPath}.`);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(catalogPath, { readOnly: true });
  } catch (err) {
    throw new Error(`Couldn't open ${catalogPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name),
  );
  for (const t of ["AgLibraryRootFolder", "AgLibraryFolder", "AgLibraryFile", "Adobe_images"]) {
    if (!tables.has(t)) {
      db.close();
      throw new Error(`${catalogPath} doesn't look like a Lightroom Classic catalog (no ${t} table).`);
    }
  }
  return db;
}

export function withCatalog<T>(catalogPath: string, fn: (db: DatabaseSync) => T): T {
  const db = open(catalogPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Folders that hold photos directly, in path order. */
// Videos (fileFormat VIDEO) are left out of every list and count here: the app is for photos.
// Kept until the catalog (or its write-ahead log) changes: reading it takes a
// fifth of a second, and most requests check a folder against the list.
let foldersCache: { key: string; folders: Folder[] } | null = null;
const changedAt = (file: string) => {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "-";
  }
};

export function listFolders(catalogPath: string): Folder[] {
  const key = `${catalogPath}|${changedAt(catalogPath)}|${changedAt(catalogPath + "-wal")}`;
  if (foldersCache?.key === key) return foldersCache.folders;
  const folders = readFolders(catalogPath);
  foldersCache = { key, folders };
  return folders;
}

function readFolders(catalogPath: string): Folder[] {
  return withCatalog(catalogPath, (db) => {
    const rows = db
      .prepare(
        `SELECT d.id_local AS id, r.absolutePath || d.pathFromRoot AS path, COUNT(i.id_local) AS photos
           FROM AgLibraryFolder d
           JOIN AgLibraryRootFolder r ON r.id_local = d.rootFolder
           JOIN AgLibraryFile f ON f.folder = d.id_local
           JOIN Adobe_images i ON i.rootFile = f.id_local AND i.masterImage IS NULL AND i.fileFormat != 'VIDEO'
          GROUP BY d.id_local`,
      )
      .all() as unknown as Folder[];
    return rows.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
  });
}

/**
 * How many photos in each folder (by id) need no more labelling: labelled
 * (`labelled`, a set of id_global; Not wildlife counts) or rejected, by the
 * flag set here (`flags`) or else Lightroom's own.
 */
export function countLabelled(catalogPath: string, labelled: Set<string>, flags: Map<string, number>): Record<number, number> {
  return withCatalog(catalogPath, (db) => {
    const out: Record<number, number> = {};
    const rows = db
      .prepare("SELECT f.folder AS folder, i.id_global AS photo, i.pick AS pick FROM Adobe_images i JOIN AgLibraryFile f ON f.id_local = i.rootFile WHERE i.masterImage IS NULL AND i.fileFormat != 'VIDEO'")
      .all() as { folder: number; photo: string; pick: number | null }[];
    for (const r of rows) {
      if (labelled.has(r.photo) || (flags.get(r.photo) ?? Number(r.pick ?? 0)) === -1) out[r.folder] = (out[r.folder] ?? 0) + 1;
    }
    return out;
  });
}

/** How many photos in each folder (by id) are in `photos` (a set of id_global). */
export function countInFolders(catalogPath: string, photos: Set<string>): Record<number, number> {
  if (!photos.size) return {};
  return withCatalog(catalogPath, (db) => {
    const out: Record<number, number> = {};
    const rows = db
      .prepare("SELECT f.folder AS folder, i.id_global AS photo FROM Adobe_images i JOIN AgLibraryFile f ON f.id_local = i.rootFile WHERE i.masterImage IS NULL AND i.fileFormat != 'VIDEO'")
      .all() as { folder: number; photo: string }[];
    for (const r of rows) if (photos.has(r.photo)) out[r.folder] = (out[r.folder] ?? 0) + 1;
    return out;
  });
}

/** Lightroom stores orientation as a pair of corner letters; AB is upright. */
const ROTATION: Record<string, number> = { AB: 0, BC: 90, CD: 180, DA: 270 };

/** "2024-09-17T10:33:59.739" → ms, treating it as UTC (only differences matter). */
export function captureMs(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(value) ? value : `${value}Z`);
  return Number.isNaN(ms) ? null : ms;
}

const PHOTO_SQL = `SELECT i.id_local AS id, i.id_global AS global, f.baseName || '.' || f.extension AS name,
       r.absolutePath || d.pathFromRoot || f.baseName || '.' || f.extension AS file,
       r.absolutePath || d.pathFromRoot AS folder,
       i.captureTime AS captureTime, i.orientation AS orientation, i.rating AS rating, i.pick AS pick
  FROM Adobe_images i
  JOIN AgLibraryFile f ON f.id_local = i.rootFile
  JOIN AgLibraryFolder d ON d.id_local = f.folder
  JOIN AgLibraryRootFolder r ON r.id_local = d.rootFolder`;

interface PhotoRow {
  id: number;
  global: string;
  name: string;
  file: string;
  folder: string;
  captureTime: string | null;
  orientation: string | null;
  rating: number | null;
  pick: number | null;
}

function toPhoto(row: PhotoRow): Photo {
  return {
    id: row.id,
    global: row.global,
    name: row.name,
    file: row.file,
    folder: row.folder,
    captureTime: row.captureTime,
    time: captureMs(row.captureTime),
    rotate: ROTATION[row.orientation ?? "AB"] ?? 0,
    rating: row.rating,
    pick: row.pick ?? 0,
  };
}

const byTime = (a: Photo, b: Photo) => (a.time ?? 0) - (b.time ?? 0) || a.name.localeCompare(b.name, undefined, { numeric: true });

/**
 * Photos in a folder and every folder inside it, in capture order, as
 * Lightroom shows a folder with "Show photos in subfolders" on. `folder` is a
 * full path with a trailing slash; it needn't hold photos itself (a year).
 */
export function listPhotosUnder(catalogPath: string, folder: string): Photo[] {
  return withCatalog(catalogPath, (db) => {
    const rows = db
      .prepare(`${PHOTO_SQL} WHERE substr(r.absolutePath || d.pathFromRoot, 1, ?) = ? AND i.masterImage IS NULL AND i.fileFormat != 'VIDEO'`)
      .all(folder.length, folder) as unknown as PhotoRow[];
    return rows.map(toPhoto).sort(byTime);
  });
}

/**
 * Photos under any of `folders` (each a path prefix, as listPhotosUnder takes), in capture
 * order, in one pass: the matching folders are found in the (small) folder table first, so
 * the catalog's photos are read once however many folders there are, not once per folder.
 */
export function listPhotosUnderAll(catalogPath: string, folders: string[]): Photo[] {
  if (!folders.length) return [];
  return withCatalog(catalogPath, (db) => {
    const all = db.prepare("SELECT d.id_local AS id, r.absolutePath || d.pathFromRoot AS path FROM AgLibraryFolder d JOIN AgLibraryRootFolder r ON r.id_local = d.rootFolder").all() as { id: number; path: string }[];
    const ids = all.filter((f) => folders.some((p) => f.path.startsWith(p))).map((f) => f.id);
    if (!ids.length) return [];
    const rows = db
      .prepare(`${PHOTO_SQL} WHERE f.folder IN (SELECT value FROM json_each(?)) AND i.masterImage IS NULL AND i.fileFormat != 'VIDEO'`)
      .all(JSON.stringify(ids)) as unknown as PhotoRow[];
    return rows.map(toPhoto).sort(byTime);
  });
}

/** Photos directly in one folder, in capture order. Virtual copies are left out. */
export function listPhotos(catalogPath: string, folderId: number): Photo[] {
  return withCatalog(catalogPath, (db) => {
    const rows = db
      .prepare(`${PHOTO_SQL} WHERE f.folder = ? AND i.masterImage IS NULL AND i.fileFormat != 'VIDEO'`)
      .all(folderId) as unknown as PhotoRow[];
    return rows
      .map(toPhoto)
      .sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  });
}

export function getPhoto(catalogPath: string, photoId: number): Photo | null {
  return withCatalog(catalogPath, (db) => {
    const row = db.prepare(`${PHOTO_SQL} WHERE i.id_local = ?`).get(photoId) as unknown as PhotoRow | undefined;
    return row ? toPhoto(row) : null;
  });
}

/** The location Lightroom read from each photo, for those that have one. */
export function gpsFor(catalogPath: string, ids: number[]): Map<number, { lat: number; lon: number }> {
  return withCatalog(catalogPath, (db) => {
    const out = new Map<number, { lat: number; lon: number }>();
    const q = db.prepare("SELECT gpsLatitude AS lat, gpsLongitude AS lon FROM AgHarvestedExifMetadata WHERE image = ? AND hasGPS = 1");
    for (const id of ids) {
      const r = q.get(id) as { lat: number | null; lon: number | null } | undefined;
      if (r && r.lat != null && r.lon != null) out.set(id, { lat: r.lat, lon: r.lon });
    }
    return out;
  });
}

/** Each photo's Lightroom develop settings text, with its stored size and turn to upright. Read only. */
export function developFor(catalogPath: string, ids: number[]): Map<number, { text: string | null; w: number; h: number; rotate: number }> {
  return withCatalog(catalogPath, (db) => {
    const out = new Map<number, { text: string | null; w: number; h: number; rotate: number }>();
    const q = db.prepare(
      "SELECT d.text AS text, i.fileWidth AS w, i.fileHeight AS h, i.orientation AS o FROM Adobe_images i LEFT JOIN Adobe_imageDevelopSettings d ON d.image = i.id_local WHERE i.id_local = ?",
    );
    for (const id of ids) {
      const r = q.get(id) as { text: string | null; w: number | null; h: number | null; o: string | null } | undefined;
      if (r?.w && r.h) out.set(id, { text: r.text, w: r.w, h: r.h, rotate: ROTATION[r.o ?? "AB"] ?? 0 });
    }
    return out;
  });
}

/** The catalog's top folders (where photos live), with forward slashes. */
export function photoRoots(catalogPath: string): string[] {
  return withCatalog(catalogPath, (db) => (db.prepare("SELECT absolutePath AS p FROM AgLibraryRootFolder").all() as { p: string }[]).map((r) => r.p.replaceAll("\\", "/")));
}
