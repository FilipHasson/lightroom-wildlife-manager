import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { labelsFile } from "./config.ts";
import { spellCountry } from "./inat.ts";
import type { Observation } from "./inat.ts";

/**
 * Species labels, kept in this tool's own database (never the catalog), keyed
 * by the photo's Lightroom global id so they survive folder renames.
 */

/** The label for a burst with no animal in it. Earlier versions said "(no bird)". */
export const NO_ANIMAL = "(no animal)";
/** What the model can see that isn't an animal: the only "not wildlife" answers it gives. */
export const NOT_ANIMALS = new Set(["Plant", "Person", "Fungus"]);

export interface Label {
  /** The main subject: what the photo's species folder is named after. */
  species: string;
  /** Other species in the photo (an eagle beside the cormorants): keyworded too, but not the folder. */
  also: string[];
  /** "you" for labels set by hand; later, the model's name. */
  source: string;
  confidence: number | null;
  updatedAt: string;
}

let db: DatabaseSync | null = null;
let dbPath = "";

function store(): DatabaseSync {
  const file = labelsFile();
  if (db && dbPath === file) return db;
  db?.close();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  dbPath = file;
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS labels (
      photo TEXT PRIMARY KEY,
      species TEXT NOT NULL,
      source TEXT NOT NULL,
      confidence REAL,
      updated_at TEXT NOT NULL
    );
    -- What the model thinks, kept apart from labels so it never overwrites yours.
    CREATE TABLE IF NOT EXISTS suggestions (
      photo TEXT PRIMARY KEY,
      bird TEXT,          -- JSON: box, score, sharpness, or null if no bird was found
      top TEXT,           -- JSON: the burst's top species, best first
      used INTEGER NOT NULL DEFAULT 0, -- 1 if this frame was one the species came from
      run_at TEXT NOT NULL
    );
    -- Which region each folder's photos were taken in, and each region's birds.
    CREATE TABLE IF NOT EXISTS folder_regions (
      folder TEXT PRIMARY KEY,   -- full folder path, as in the catalog
      region INTEGER NOT NULL    -- iNaturalist place id, or 0 for "anywhere"
    );
    -- Folders marked as holding no wildlife (1), or unmarked inside a marked one (0).
    CREATE TABLE IF NOT EXISTS folder_wildlife (
      folder TEXT PRIMARY KEY,   -- full folder path, as in the catalog
      none INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS regions (
      id INTEGER PRIMARY KEY,    -- iNaturalist place id
      name TEXT NOT NULL,
      species TEXT,              -- JSON [{species, common}], null until fetched
      fetched_at TEXT
    );
    -- Your own iNaturalist observations, to check suggestions against.
    CREATE TABLE IF NOT EXISTS inat_observations (
      id INTEGER PRIMARY KEY,    -- iNaturalist observation id
      user TEXT NOT NULL,
      time TEXT,                 -- camera local time, "2024-05-02T14:28:05"
      day TEXT,
      taxon TEXT NOT NULL,
      common TEXT NOT NULL,
      rank TEXT NOT NULL,
      iconic TEXT NOT NULL,
      quality TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS inat_observations_time ON inat_observations (time);
    CREATE TABLE IF NOT EXISTS flags (
      photo TEXT PRIMARY KEY,
      flag INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- Photos kept in the same burst as the photo before them: bursts you combined.
    -- Observations you said to keep your own name against (Corrections on the iNaturalist
    -- page), with the taxon iNaturalist had then: a different one later shows again.
    CREATE TABLE IF NOT EXISTS inat_kept (
      observation INTEGER PRIMARY KEY,
      taxon TEXT NOT NULL,
      at TEXT NOT NULL
    );
    -- Names a photo was relabelled away from by accepting iNaturalist's: the next keyword
    -- write takes that species keyword off the photo, then the row goes.
    CREATE TABLE IF NOT EXISTS replaced_labels (
      photo TEXT NOT NULL,
      name TEXT NOT NULL,
      at TEXT NOT NULL,
      PRIMARY KEY (photo, name)
    );
    CREATE TABLE IF NOT EXISTS burst_joins (
      photo TEXT PRIMARY KEY
    );
    -- Names you typed that no region list has, as iNaturalist knows them: what kind of animal
    -- each is. iconic is NULL when iNaturalist had no exact match.
    CREATE TABLE IF NOT EXISTS taxa (
      name TEXT PRIMARY KEY,     -- the name as labelled
      scientific TEXT,
      iconic TEXT,
      looked_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS species_names (
      species TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS inat_users (
      user TEXT PRIMARY KEY,
      fetched_at TEXT NOT NULL,
      count INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS edits (
      photo TEXT PRIMARY KEY,
      edit TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  // Region names saved with a country code ("Ontario, CA"): spelled out.
  for (const r of db.prepare("SELECT id, name FROM regions").all() as { id: number; name: string }[]) {
    const better = spellCountry(r.name);
    if (better !== r.name) db.prepare("UPDATE regions SET name = ? WHERE id = ?").run(better, r.id);
  }
  // Labels from before the tool covered all wildlife.
  db.prepare("UPDATE labels SET species = ? WHERE species = '(no bird)'").run(NO_ANIMAL);
  // Added after the first version: the not-a-bird verdict per burst.
  const columns = (db.prepare("PRAGMA table_info(suggestions)").all() as { name: string }[]).map((c) => c.name);
  if (!columns.includes("not_bird")) db.exec("ALTER TABLE suggestions ADD COLUMN not_bird TEXT");
  if (!columns.includes("also")) db.exec("ALTER TABLE suggestions ADD COLUMN also TEXT");
  const labelColumns = (db.prepare("PRAGMA table_info(labels)").all() as { name: string }[]).map((c) => c.name);
  if (!labelColumns.includes("also")) db.exec("ALTER TABLE labels ADD COLUMN also TEXT");
  // LWM IDs from an observation's notes, space separated; null when it has none.
  const inatColumns = (db.prepare("PRAGMA table_info(inat_observations)").all() as { name: string }[]).map((c) => c.name);
  if (!inatColumns.includes("lwm")) db.exec("ALTER TABLE inat_observations ADD COLUMN lwm TEXT");
  return db;
}

export function closeLabels(): void {
  db?.close();
  db = null;
  dbPath = "";
}

export function getLabels(photos: string[]): Record<string, Label> {
  const out: Record<string, Label> = {};
  if (photos.length === 0) return out;
  const s = store();
  // SQLite limits bound parameters; go in chunks.
  for (let i = 0; i < photos.length; i += 500) {
    const chunk = photos.slice(i, i + 500);
    const rows = s
      .prepare(
        `SELECT photo, species, also, source, confidence, updated_at AS updatedAt FROM labels WHERE photo IN (${chunk.map(() => "?").join(",")})`,
      )
      .all(...chunk) as unknown as (Omit<Label, "also"> & { photo: string; also: string | null })[];
    for (const { photo, also, ...label } of rows) out[photo] = { ...label, also: also ? (JSON.parse(also) as string[]) : [] };
  }
  return out;
}

/**
 * Sets (or, with an empty species, clears) the label on each photo. `species`
 * is the main subject; `also` the other species in the photo. Leaving `also`
 * out keeps each photo's own, minus the new main species.
 */
export function setLabels(photos: string[], species: string, source = "you", confidence: number | null = null, also?: string[]): number {
  const s = store();
  const name = species.trim();
  const at = new Date().toISOString();
  const clean = (list: string[]) => [...new Set(list.map((n) => n.trim()).filter((n) => n && n !== name && n !== NO_ANIMAL))];
  const put = s.prepare(
    `INSERT INTO labels (photo, species, also, source, confidence, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(photo) DO UPDATE SET species = excluded.species, also = excluded.also, source = excluded.source,
       confidence = excluded.confidence, updated_at = excluded.updated_at`,
  );
  const del = s.prepare("DELETE FROM labels WHERE photo = ?");
  const current = also === undefined ? getLabels(photos) : {};
  s.exec("BEGIN");
  try {
    for (const p of photos) {
      if (!name || name === NO_ANIMAL) {
        if (name) put.run(p, name, null, source, confidence, at);
        else del.run(p);
        continue;
      }
      const list = clean(also ?? current[p]?.also ?? []);
      put.run(p, name, list.length ? JSON.stringify(list) : null, source, confidence, at);
    }
    s.exec("COMMIT");
  } catch (err) {
    s.exec("ROLLBACK");
    throw err;
  }
  return photos.length;
}

/** Every species used so far, most used first. */
/** Names already looked up on iNaturalist, found or not. */
export function lookedUpTaxa(): Map<string, { scientific: string | null; iconic: string | null }> {
  const rows = store().prepare("SELECT name, scientific, iconic FROM taxa").all() as { name: string; scientific: string | null; iconic: string | null }[];
  return new Map(rows.map((r) => [r.name, { scientific: r.scientific, iconic: r.iconic }]));
}

export function saveTaxon(name: string, taxon: { scientific: string; iconic: string } | null): void {
  store()
    .prepare("INSERT OR REPLACE INTO taxa (name, scientific, iconic, looked_at) VALUES (?, ?, ?, ?)")
    .run(name, taxon?.scientific || null, taxon ? taxon.iconic || "" : null, new Date().toISOString());
}

export function usedSpecies(): string[] {
  const rows = store()
    .prepare("SELECT species, COUNT(*) AS n FROM labels WHERE species <> ? GROUP BY species ORDER BY n DESC")
    .all(NO_ANIMAL) as { species: string }[];
  return rows.map((r) => r.species);
}

export interface Guess {
  /** Common name as birders write it, e.g. "Red-tailed Hawk"; the scientific name if there is none. */
  name: string;
  species: string;
  family: string;
  p: number;
  /** For an "also": the boxes ([x0, y0, x1, y1] of the photo as stored) it was named in, by frame. */
  where?: { frame: string; box: number[] }[];
}

export interface NotBird {
  /** Share of the probability that went to other animals and plants. */
  p: number;
  /** What it most likely is, at a coarse level: "Crocodilian", "Squirrel", "Butterfly or moth". */
  name: string;
  /** How much of the non-bird probability that name holds. */
  share?: number;
  group: string;
  /** What Accept labels the burst with. */
  label?: string;
  /** Scientific name, when the name is one species ("Eastern racer" → Coluber constrictor). */
  species?: string;
}

export interface Suggestion {
  bird: { box: number[]; score: number; sharpness: number; count: number } | null;
  top: Guess[] | null;
  notBird: NotBird | null;
  /** Other species in the burst (an eagle beside the cormorant), from the other animals' crops. */
  also: Guess[];
  used: boolean;
}

export function setDetection(photo: string, bird: unknown): void {
  store()
    .prepare(
      `INSERT INTO suggestions (photo, bird, top, used, run_at) VALUES (?, ?, NULL, 0, ?)
       ON CONFLICT(photo) DO UPDATE SET bird = excluded.bird, top = NULL, not_bird = NULL, also = NULL, used = 0, run_at = excluded.run_at`,
    )
    .run(photo, bird == null ? null : JSON.stringify(bird), new Date().toISOString());
}

/** The burst's species guesses go on every photo in it; `used` marks the frames they came from. */
export function setBurstGuess(photos: string[], used: string[], top: Guess[], notBird: NotBird | null = null, also: Guess[] = []): void {
  const s = store();
  const json = JSON.stringify(top);
  const alsoJson = also.length ? JSON.stringify(also) : null;
  const notBirdJson = notBird ? JSON.stringify(notBird) : null;
  const usedSet = new Set(used);
  const put = s.prepare(
    `INSERT INTO suggestions (photo, bird, top, not_bird, also, used, run_at) VALUES (?, NULL, ?, ?, ?, ?, ?)
     ON CONFLICT(photo) DO UPDATE SET top = excluded.top, not_bird = excluded.not_bird, also = excluded.also, used = excluded.used`,
  );
  const at = new Date().toISOString();
  s.exec("BEGIN");
  try {
    for (const p of photos) put.run(p, json, notBirdJson, alsoJson, usedSet.has(p) ? 1 : 0, at);
    s.exec("COMMIT");
  } catch (err) {
    s.exec("ROLLBACK");
    throw err;
  }
}

/** Every photo the model has looked at (id_global). */
/** Labels that say a photo holds no wildlife: such photos are never scanned. */
export function holdsNoWildlife(species: string): boolean {
  return species === NO_ANIMAL || NOT_ANIMALS.has(species);
}

/** Photos a scan has nothing left to do for: scanned, or labelled No animal (never scanned). */
export function doneWithScan(): Set<string> {
  const done = scannedPhotos();
  for (const r of store().prepare("SELECT photo, species FROM labels").all() as { photo: string; species: string }[]) if (holdsNoWildlife(r.species)) done.add(r.photo);
  return done;
}

/** Every photo with a label, Not wildlife included. */
export function labelledPhotos(): Set<string> {
  return new Set((store().prepare("SELECT photo FROM labels").all() as { photo: string }[]).map((r) => r.photo));
}

/** Every flag set here and not yet in Lightroom, by photo. */
export function allFlags(): Map<string, number> {
  return new Map((store().prepare("SELECT photo, flag FROM flags").all() as { photo: string; flag: number }[]).map((r) => [r.photo, r.flag]));
}

export function scannedPhotos(): Set<string> {
  return new Set((store().prepare("SELECT photo FROM suggestions").all() as { photo: string }[]).map((r) => r.photo));
}

/**
 * Common names for a folder, by scientific name: its own region list's, then
 * yours. Never another region's: BioCLIP's taxonomy predates some splits, so
 * one scientific name can mean different birds in different lists
 * (Setophaga petechia is "Mangrove Yellow Warbler" in Florida's).
 */
export function folderNames(folder: string): Record<string, string> {
  const region = folderRegion(folder)?.region;
  const out: Record<string, string> = {};
  for (const s of (region && savedSpecies(region.id)) || []) if (s.common && s.species) out[s.species] = s.common;
  return { ...out, ...speciesNames() };
}

/** Suggestions for photos; `folderOf` (photo → folder) names them by each folder's region list. */
export function getSuggestions(photos: string[], folderOf?: Map<string, string>): Record<string, Suggestion> {
  const out: Record<string, Suggestion> = {};
  const s = store();
  const mine = speciesNames();
  const byFolder = new Map<string, Record<string, string>>();
  // Thousands of folders share a handful of regions: each region's list is read and parsed once.
  const regionOf = folderRegionIds();
  const byRegion = new Map<number, Record<string, string>>();
  const namesFor = (photo: string) => {
    const folder = folderOf?.get(photo);
    if (!folder) return mine;
    if (!byFolder.has(folder)) {
      const id = regionOf(folder);
      if (!byRegion.has(id)) {
        const out: Record<string, string> = {};
        for (const s of (id && savedSpecies(id)) || []) if (s.common && s.species) out[s.species] = s.common;
        byRegion.set(id, { ...out, ...mine });
      }
      byFolder.set(folder, byRegion.get(id)!);
    }
    return byFolder.get(folder)!;
  };
  let names = mine;
  // BioCLIP's "Eastern racer" is the region list's (iNaturalist's) "North American Racer".
  const renameNotBird = (nb: NotBird | null) => {
    if (nb?.species && names[nb.species]) nb.label = nb.name = names[nb.species]!;
    return nb;
  };
  const rename = (top: Guess[] | null) => {
    for (const g of top ?? []) if (names[g.species]) g.name = names[g.species]!;
    return top;
  };
  for (let i = 0; i < photos.length; i += 500) {
    const chunk = photos.slice(i, i + 500);
    const rows = s
      .prepare(`SELECT photo, bird, top, not_bird, also, used FROM suggestions WHERE photo IN (${chunk.map(() => "?").join(",")})`)
      .all(...chunk) as { photo: string; bird: string | null; top: string | null; not_bird: string | null; also: string | null; used: number }[];
    for (const r of rows) {
      names = namesFor(r.photo);
      out[r.photo] = {
        bird: r.bird ? JSON.parse(r.bird) : null,
        top: rename(r.top ? JSON.parse(r.top) : null),
        notBird: renameNotBird(r.not_bird ? JSON.parse(r.not_bird) : null),
        also: rename(r.also ? JSON.parse(r.also) : []) ?? [],
        used: r.used === 1,
      };
    }
  }
  return out;
}

// ---------- pick and reject flags ----------

/**
 * Flags set here and not yet written to Lightroom: 1 pick, -1 reject, 0 none,
 * as Lightroom's Adobe_images.pick. Writing them to the catalog clears them.
 */
export function getFlags(photos: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (let i = 0; i < photos.length; i += 500) {
    const chunk = photos.slice(i, i + 500);
    const rows = store().prepare(`SELECT photo, flag FROM flags WHERE photo IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as { photo: string; flag: number }[];
    for (const r of rows) out[r.photo] = r.flag;
  }
  return out;
}

/** Sets the flag to write for each photo; null forgets it (Lightroom's own stays). */
export function setFlags(photos: string[], flag: number | null): number {
  if (flag !== null && ![1, 0, -1].includes(flag)) throw new Error("A flag is 1 (pick), -1 (reject) or 0 (none).");
  const s = store();
  const at = new Date().toISOString();
  const put = s.prepare("INSERT INTO flags (photo, flag, updated_at) VALUES (?, ?, ?) ON CONFLICT(photo) DO UPDATE SET flag = excluded.flag, updated_at = excluded.updated_at");
  const del = s.prepare("DELETE FROM flags WHERE photo = ?");
  s.exec("BEGIN");
  try {
    for (const p of photos) flag === null ? del.run(p) : put.run(p, flag, at);
    s.exec("COMMIT");
  } catch (err) {
    s.exec("ROLLBACK");
    throw err;
  }
  return photos.length;
}

// ---------- regions ----------

/** The animal groups a region's list covers. Plants and fungi are never suggested, so have no list. */
export type AnimalGroup = "bird" | "mammal" | "reptile" | "amphibian" | "insect" | "arachnid" | "fish";
export const ANIMAL_GROUPS: AnimalGroup[] = ["bird", "mammal", "reptile", "amphibian", "insect", "arachnid", "fish"];

export interface RegionSpecies {
  species: string;
  common: string;
  group: AnimalGroup;
}

export interface Region {
  id: number;
  name: string;
  /** Number of bird species recorded there, or null until fetched. */
  count: number | null;
}

/**
 * The region id that applies to a folder (as folderRegion finds it; 0 for anywhere or none),
 * from one read of the folder → region table: for asking about many folders at once.
 */
export function folderRegionIds(): (folder: string) => number {
  const set = new Map((store().prepare("SELECT folder, region FROM folder_regions").all() as { folder: string; region: number }[]).map((r) => [r.folder, r.region]));
  return (folder) => {
    const parts = folder.replace(/\/$/, "").split("/");
    for (let n = parts.length; n > 0; n--) {
      const region = set.get(parts.slice(0, n).join("/") + "/");
      if (region !== undefined) return region;
    }
    return 0;
  };
}

/** The region set on this folder, or on the nearest folder above it. */
export function folderRegion(folder: string): { region: Region | null; inherited: boolean; any: boolean } | null {
  const s = store();
  const parts = folder.replace(/\/$/, "").split("/");
  for (let n = parts.length; n > 0; n--) {
    const path = parts.slice(0, n).join("/") + "/";
    const row = s.prepare("SELECT region FROM folder_regions WHERE folder = ?").get(path) as { region: number } | undefined;
    if (!row) continue;
    const inherited = n !== parts.length;
    if (row.region === 0) return { region: null, inherited, any: true };
    return { region: getRegion(row.region), inherited, any: false };
  }
  return null;
}

/**
 * Regions chosen on folders inside this one, which win over its own for the
 * photos in them: each with how many folders chose it. Anywhere is region null.
 */
/**
 * A folder renamed or moved (and everything inside it): its region and Not
 * wildlife marks follow it. Paths with trailing slashes; case doesn't matter.
 */
export function moveFolderKeys(from: string, to: string): void {
  const s = store();
  s.exec("BEGIN");
  try {
    for (const table of ["folder_regions", "folder_wildlife"]) {
      const rows = s.prepare(`SELECT folder FROM ${table}`).all() as { folder: string }[];
      const update = s.prepare(`UPDATE ${table} SET folder = ? WHERE folder = ?`);
      for (const r of rows) if (r.folder.toLowerCase().startsWith(from.toLowerCase())) update.run(to + r.folder.slice(from.length), r.folder);
    }
    s.exec("COMMIT");
  } catch (err) {
    s.exec("ROLLBACK");
    throw err;
  }
}

export function regionsBelow(folder: string): { region: Region | null; folders: number }[] {
  const rows = store()
    .prepare("SELECT region, COUNT(*) AS n FROM folder_regions WHERE folder > ? AND substr(folder, 1, length(?)) = ? GROUP BY region ORDER BY n DESC")
    .all(folder, folder, folder) as { region: number; n: number }[];
  return rows.map((r) => ({ region: r.region === 0 ? null : getRegion(r.region), folders: r.n }));
}

/** region 0 means "anywhere": no limit. null clears the folder's own choice. */
export function setFolderRegion(folder: string, region: number | null): void {
  const s = store();
  if (region == null) s.prepare("DELETE FROM folder_regions WHERE folder = ?").run(folder);
  else
    s.prepare("INSERT INTO folder_regions (folder, region) VALUES (?, ?) ON CONFLICT(folder) DO UPDATE SET region = excluded.region").run(
      folder,
      region,
    );
}

export function getRegion(id: number): Region | null {
  // Counted by SQLite: a list can be thousands of species, too big to parse just to count.
  const row = store().prepare("SELECT id, name, json_array_length(species) AS n FROM regions WHERE id = ?").get(id) as
    | { id: number; name: string; n: number | null }
    | undefined;
  if (!row) return null;
  return { id: row.id, name: row.name, count: row.n };
}

export function regionSpecies(id: number): RegionSpecies[] | null {
  const list = savedSpecies(id);
  // Lists saved before other animals were covered (birds only) are fetched again.
  return list && list.length && list.some((s) => s.group && s.group !== "bird") ? list : null;
}

/** A region's saved list as it is, even one from before other animals were covered. */
function savedSpecies(id: number): RegionSpecies[] | null {
  const row = store().prepare("SELECT species FROM regions WHERE id = ?").get(id) as { species: string | null } | undefined;
  return row?.species ? (JSON.parse(row.species) as RegionSpecies[]) : null;
}

export function saveRegion(id: number, name: string, species: RegionSpecies[] | null): void {
  store()
    .prepare(
      `INSERT INTO regions (id, name, species, fetched_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, species = COALESCE(excluded.species, regions.species),
         fetched_at = COALESCE(excluded.fetched_at, regions.fetched_at)`,
    )
    .run(id, spellCountry(name), species ? JSON.stringify(species) : null, species ? new Date().toISOString() : null);
}

/**
 * iNaturalist's common name for each bird in the region lists, by scientific
 * name ("Gavia immer" → "Common Loon"). BioCLIP's own names are often British
 * ("Great Northern Diver"), so these win wherever they're known.
 */
export function regionCommonNames(): Record<string, string> {
  const rows = store().prepare("SELECT species FROM regions WHERE species IS NOT NULL ORDER BY fetched_at").all() as { species: string }[];
  const out: Record<string, string> = {};
  for (const r of rows) for (const s of JSON.parse(r.species) as RegionSpecies[]) if (s.common && s.species) out[s.species] = s.common;
  // Your own names win ("Ursus arctos" → "Grizzly Bear").
  return { ...out, ...speciesNames() };
}

/** The names you've chosen for species, by scientific name. */
export function speciesNames(): Record<string, string> {
  const rows = store().prepare("SELECT species, name FROM species_names").all() as { species: string; name: string }[];
  return Object.fromEntries(rows.map((r) => [r.species, r.name]));
}

/**
 * Calls a species by your own name from now on (an empty name goes back to
 * iNaturalist's). Photos already labelled with the old name are relabelled.
 * Returns how many labels changed.
 */
export function setSpeciesName(species: string, name: string, oldName: string): number {
  const s = store();
  const clean = name.trim();
  if (clean) s.prepare("INSERT INTO species_names (species, name) VALUES (?, ?) ON CONFLICT(species) DO UPDATE SET name = excluded.name").run(species, clean);
  else s.prepare("DELETE FROM species_names WHERE species = ?").run(species);
  const now = clean || regionCommonNames()[species] || species;
  if (!oldName || oldName === now) return 0;
  return Number(s.prepare("UPDATE labels SET species = ?, updated_at = ? WHERE species = ?").run(now, new Date().toISOString(), oldName).changes);
}

/** Every bird's common name in the region lists downloaded so far, and typed names iNaturalist says are birds. */
export function knownBirdNames(): string[] {
  const rows = store().prepare("SELECT species FROM regions WHERE species IS NOT NULL").all() as { species: string }[];
  const names = new Set<string>();
  const mine = speciesNames();
  for (const r of rows) for (const s of JSON.parse(r.species) as RegionSpecies[]) if (s.group === "bird" && s.common) names.add(mine[s.species] ?? s.common);
  // Names you typed that iNaturalist says are birds (a hybrid no region list has).
  for (const [name, t] of lookedUpTaxa()) if (t.iconic === "Aves") names.add(name);
  return [...names];
}

/** Every non-bird animal's common name in the region lists, with its group ("White-tailed Deer" → "mammal"). */
export function regionAnimalGroups(): Map<string, AnimalGroup> {
  const rows = store().prepare("SELECT species FROM regions WHERE species IS NOT NULL").all() as { species: string }[];
  const out = new Map<string, AnimalGroup>();
  const mine = speciesNames();
  for (const r of rows) for (const s of JSON.parse(r.species) as RegionSpecies[]) if (s.group && s.group !== "bird" && s.common) out.set(mine[s.species] ?? s.common, s.group);
  return out;
}

/** Regions used before, most used first: the quick picks. */
export function knownRegions(): Region[] {
  const rows = store()
    .prepare(
      `SELECT r.id, r.name, json_array_length(r.species) AS n, COUNT(f.folder) AS uses FROM regions r
       LEFT JOIN folder_regions f ON f.region = r.id GROUP BY r.id ORDER BY uses DESC, r.name`,
    )
    .all() as { id: number; name: string; n: number | null }[];
  return rows.map((r) => ({ id: r.id, name: r.name, count: r.n }));
}

// ---------- folders with no wildlife ----------

/** Every folder's own setting: 1 marked as no wildlife, 0 unmarked inside a marked folder. */
export function wildlifeMarks(): { folder: string; none: boolean }[] {
  return (store().prepare("SELECT folder, none FROM folder_wildlife ORDER BY folder").all() as { folder: string; none: number }[]).map(
    (r) => ({ folder: r.folder, none: r.none === 1 }),
  );
}

/** Whether a folder holds no wildlife: its own mark, or the nearest folder above it. */
export function hasNoWildlife(folder: string, marks = wildlifeMarks()): boolean {
  let best: { folder: string; none: boolean } | null = null;
  for (const m of marks) if (folder.startsWith(m.folder) && (!best || m.folder.length > best.folder.length)) best = m;
  return best?.none ?? false;
}

/**
 * Marks a folder, and everything inside it, as holding no wildlife (or not).
 * Marks on folders inside it are cleared, so the whole folder follows.
 */
export function setNoWildlife(folder: string, none: boolean): void {
  const s = store();
  s.exec("BEGIN");
  try {
    for (const m of wildlifeMarks()) if (m.folder.startsWith(folder)) s.prepare("DELETE FROM folder_wildlife WHERE folder = ?").run(m.folder);
    // Only stored when it differs from what the folder would get from above.
    if (hasNoWildlife(folder) !== none) s.prepare("INSERT INTO folder_wildlife (folder, none) VALUES (?, ?)").run(folder, none ? 1 : 0);
    s.exec("COMMIT");
  } catch (err) {
    s.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Marks only the photos directly in a folder, or undoes that: the folders
 * inside it (`children`, one level down) keep whatever they had, by getting
 * a mark of their own where the folder's new one would change them. Marks
 * deeper down are left alone.
 */
export function setOwnNoWildlife(folder: string, none: boolean, children: string[]): void {
  const s = store();
  const before = new Map(children.map((c) => [c, hasNoWildlife(c)]));
  s.exec("BEGIN");
  try {
    s.prepare("DELETE FROM folder_wildlife WHERE folder = ?").run(folder);
    if (hasNoWildlife(folder) !== none) s.prepare("INSERT INTO folder_wildlife (folder, none) VALUES (?, ?)").run(folder, none ? 1 : 0);
    for (const c of children) {
      if (hasNoWildlife(c) === before.get(c)) continue;
      // Its own mark may now be the same as what it inherits; otherwise it needs one.
      s.prepare("DELETE FROM folder_wildlife WHERE folder = ?").run(c);
      if (hasNoWildlife(c) !== before.get(c)) s.prepare("INSERT INTO folder_wildlife (folder, none) VALUES (?, ?)").run(c, before.get(c) ? 1 : 0);
    }
    s.exec("COMMIT");
  } catch (err) {
    s.exec("ROLLBACK");
    throw err;
  }
}

// ---------- your iNaturalist observations ----------

/** Replaces everything kept for this user with a fresh download. */
export function saveObservations(user: string, observations: Observation[]): void {
  const s = store();
  s.exec("BEGIN");
  try {
    s.prepare("DELETE FROM inat_observations WHERE user = ?").run(user);
    const put = s.prepare("INSERT OR REPLACE INTO inat_observations (id, user, time, day, taxon, common, rank, iconic, quality, lwm) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const o of observations) put.run(o.id, user, o.time, o.day, o.taxon, o.common, o.rank, o.iconic, o.quality, o.lwm?.join(" ") || null);
    s.prepare("INSERT INTO inat_users (user, fetched_at, count) VALUES (?, ?, ?) ON CONFLICT(user) DO UPDATE SET fetched_at = excluded.fetched_at, count = excluded.count").run(
      user,
      new Date().toISOString(),
      observations.length,
    );
    s.exec("COMMIT");
  } catch (err) {
    s.exec("ROLLBACK");
    throw err;
  }
}

export function inatUsers(): { user: string; fetchedAt: string; count: number }[] {
  return (store().prepare("SELECT user, fetched_at AS fetchedAt, count FROM inat_users ORDER BY fetched_at DESC").all() as { user: string; fetchedAt: string; count: number }[]).map((r) => ({ ...r }));
}

/** Every downloaded observation, for one user or all of them. */
export function allObservations(user?: string): (Observation & { user: string })[] {
  const sql = "SELECT id, user, time, day, taxon, common, rank, iconic, quality, lwm FROM inat_observations" + (user ? " WHERE user = ?" : "");
  return (store().prepare(sql).all(...(user ? [user] : [])) as unknown as (Omit<Observation, "lwm"> & { user: string; lwm: string | null })[]).map((r) => ({
    ...r,
    lwm: r.lwm ? r.lwm.split(" ") : [],
  }));
}

/** Observations you kept your own name against, with the taxon iNaturalist had then. */
export function keptObservations(): Map<number, string> {
  const rows = store().prepare("SELECT observation, taxon FROM inat_kept").all() as { observation: number; taxon: string }[];
  return new Map(rows.map((r) => [r.observation, r.taxon]));
}

export function keepObservation(observation: number, taxon: string): void {
  store().prepare("INSERT OR REPLACE INTO inat_kept (observation, taxon, at) VALUES (?, ?, ?)").run(observation, taxon, new Date().toISOString());
}

/** For these photos, the names they were relabelled away from that may still be keywords on them. */
export function replacedNames(photos: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < photos.length; i += 500) {
    const chunk = photos.slice(i, i + 500);
    const rows = store().prepare(`SELECT photo, name FROM replaced_labels WHERE photo IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as { photo: string; name: string }[];
    for (const r of rows) out.set(r.photo, [...(out.get(r.photo) ?? []), r.name]);
  }
  return out;
}

export function addReplaced(photos: string[], name: string): void {
  const s = store();
  const put = s.prepare("INSERT OR REPLACE INTO replaced_labels (photo, name, at) VALUES (?, ?, ?)");
  const at = new Date().toISOString();
  for (const p of photos) put.run(p, name, at);
}

/** Done with: the keyword is off the photo, or the photo is that species again. */
export function clearReplaced(pairs: { photo: string; name: string }[]): void {
  const del = store().prepare("DELETE FROM replaced_labels WHERE photo = ? AND name = ?");
  for (const p of pairs) del.run(p.photo, p.name);
}

/** Every label, by photo. */
/**
 * Changes made to the app's data since it opened (SQLite's count on its one connection, which
 * every write goes through): a different number means labels, marks, scans or observations changed.
 */
export function labelsVersion(): number {
  return (store().prepare("SELECT total_changes() AS n").get() as { n: number }).n - editChanges;
}

export function allLabels(): Map<string, Label> {
  const rows = store().prepare("SELECT photo, species, also, source, confidence, updated_at FROM labels").all() as {
    photo: string;
    species: string;
    also: string | null;
    source: string;
    confidence: number | null;
    updated_at: string;
  }[];
  return new Map(rows.map((r) => [r.photo, { species: r.species, also: r.also ? JSON.parse(r.also) : [], source: r.source, confidence: r.confidence, updatedAt: r.updated_at }]));
}

/** Scientific names by common name (lowercase), from every region list. */
export function scientificNames(): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of store().prepare("SELECT species FROM regions WHERE species IS NOT NULL").all() as { species: string }[]) {
    for (const s of JSON.parse(r.species) as RegionSpecies[]) if (s.common && !out.has(s.common.toLowerCase())) out.set(s.common.toLowerCase(), s.species);
  }
  for (const [species, common] of Object.entries(speciesNames())) out.set(common.toLowerCase(), species);
  for (const [name, t] of lookedUpTaxa()) if (t.scientific && !out.has(name.toLowerCase())) out.set(name.toLowerCase(), t.scientific);
  return out;
}

/** Observations whose notes name the exact photos they were made from. */
export function observationsWithIds(): (Observation & { user: string; lwm: string[] })[] {
  const rows = store().prepare("SELECT id, user, time, day, taxon, common, rank, iconic, quality, lwm FROM inat_observations WHERE lwm IS NOT NULL").all() as unknown as (Observation & { user: string; lwm: string })[];
  return rows.map((r) => ({ ...r, lwm: r.lwm.split(" ") }));
}

/** Observations with no LWM ID and a time between two camera-local times ("2024-05-02T14:00:00"), in time order. */
export function observationsBetween(from: string, to: string): (Observation & { user: string })[] {
  return store()
    .prepare("SELECT id, user, time, day, taxon, common, rank, iconic, quality FROM inat_observations WHERE time >= ? AND time <= ? AND lwm IS NULL ORDER BY time")
    .all(from, to) as unknown as (Observation & { user: string })[];
}

// ---------- bursts you combined ----------

/** Of these photos, the ones kept in the same burst as the photo before them. */
export function burstJoins(photos: string[]): Set<string> {
  const out = new Set<string>();
  const s = store();
  for (let i = 0; i < photos.length; i += 500) {
    const chunk = photos.slice(i, i + 500);
    for (const r of s.prepare(`SELECT photo FROM burst_joins WHERE photo IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as { photo: string }[]) out.add(r.photo);
  }
  return out;
}

/**
 * Combines a run of photos (in capture order) into one burst: each after the
 * first stays with the one before it. With `join` false, splits them back to
 * the bursts their times make.
 */
export function setBurstJoins(photos: string[], join: boolean): void {
  const s = store();
  s.exec("BEGIN");
  try {
    if (join) for (const p of photos.slice(1)) s.prepare("INSERT OR IGNORE INTO burst_joins (photo) VALUES (?)").run(p);
    else for (const p of photos) s.prepare("DELETE FROM burst_joins WHERE photo = ?").run(p);
    s.exec("COMMIT");
  } catch (err) {
    s.exec("ROLLBACK");
    throw err;
  }
}

/** Each photo's crop (and light and colour, from the photo editor on the `editor` branch), by id_global: the app's own catalog of edits. Photo files are never changed. */
export function getEdits(photos: string[]): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  const s = store();
  for (let i = 0; i < photos.length; i += 500) {
    const chunk = photos.slice(i, i + 500);
    const rows = s.prepare(`SELECT photo, edit FROM edits WHERE photo IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as { photo: string; edit: string }[];
    for (const r of rows) out[r.photo] = JSON.parse(r.edit);
  }
  return out;
}

/** Saves (or, with null, clears) photos' edits. */
export function setEdits(edits: Record<string, Record<string, unknown> | null>): void {
  const s = store();
  const at = new Date().toISOString();
  const before = labelsVersion() + editChanges;
  s.exec("BEGIN");
  try {
    for (const [photo, edit] of Object.entries(edits)) {
      if (edit) s.prepare("INSERT INTO edits (photo, edit, updated_at) VALUES (?, ?, ?) ON CONFLICT(photo) DO UPDATE SET edit = excluded.edit, updated_at = excluded.updated_at").run(photo, JSON.stringify(edit), at);
      else s.prepare("DELETE FROM edits WHERE photo = ?").run(photo);
    }
    s.exec("COMMIT");
  } catch (err) {
    s.exec("ROLLBACK");
    throw err;
  } finally {
    // Edits say nothing about what's in a photo: they don't count as a change to labels.
    editChanges += labelsVersion() + editChanges - before;
  }
}
let editChanges = 0;
