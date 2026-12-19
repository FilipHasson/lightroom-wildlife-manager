/**
 * Which species in your photos aren't on your iNaturalist yet: everything the
 * app knows a photo shows (your labels, Lightroom species keywords, species
 * folders, and what a scan named with confidence), against the observations
 * downloaded from iNaturalist. Reads only; never writes the catalog.
 */
import { listPhotosUnder, withCatalog } from "./catalog.ts";
import type { Photo } from "./catalog.ts";
import { folderEvidence, modelName, readNames, sameSpecies } from "./evidence.ts";
import type { Evidence } from "./evidence.ts";
import type { ExportedFile } from "./exported.ts";
import { lwmId } from "./lwm-id.ts";
import { distance, GROUP_LABELS, groupOf, keyName } from "./keywords.ts";

/** "common raccoon" → "Common Raccoon", for names only known in lowercase. */
const titleCase = (s: string) => s.replace(/\b[a-z]/g, (c) => c.toUpperCase());
import { allLabels, allObservations, getSuggestions, hasNoWildlife, wildlifeMarks, NO_ANIMAL, NOT_ANIMALS, scannedPhotos, scientificNames } from "./labels.ts";
import type { Suggestion } from "./labels.ts";

/** How a species is known to be in a photo, strongest first. */
export type GapSource = "label" | "keyword" | "folder" | "scan";
const ORDER: GapSource[] = ["label", "keyword", "folder", "scan"];

/** A scan's name counts here only when it was this sure. */
export const SURE_SCAN = 0.8;

export interface LibrarySpecies {
  name: string;
  scientific: string | null;
  /** "Birds", "Mammals", "Reptiles", … */
  group: string;
  photos: number;
  /** Photos by the strongest way each was known. */
  sources: Partial<Record<GapSource, number>>;
  /** True when only a scan names it: check before uploading. */
  scanOnly: boolean;
  first: string | null;
  last: string | null;
  /** Folders with the most photos of it, most first (the top few). */
  folders: { path: string; photos: number }[];
  /** Every folder with a photo of it. */
  allFolders: string[];
  /** Every name its photos go by on the Catalog page ("Racoons", "Common Raccoon"). */
  names: string[];
  /** Photos to show, best first (a pick, from the strongest source); the page uses the first that has a preview. */
  covers: { id: number; folder: string; rotate: number }[];
  /** Your iNaturalist observations of it. */
  observed: number;
  /** Files in the export folder made from its photos (set by markExported). */
  exported?: number;
  /** Each day you photographed it (a sighting), newest first. */
  days: Sighting[];
}

/** One species on one day: whether your iNaturalist has it that day. */
export interface Sighting {
  day: string;
  photos: number;
  folders: string[];
  /** The one or two folders with the most of that day's photos, most first. */
  topFolders: { path: string; photos: number }[];
  covers: { id: number; folder: string; rotate: number }[];
  /** Your observations of it on that day. */
  observed: number;
  scanOnly: boolean;
  /** Files in the export folder made from that day's photos (set by markExported). */
  exported?: number;
}

export interface GapsReport {
  species: LibrarySpecies[];
  /** Observations downloaded, and for whom. */
  observations: number;
  users: string[];
  /** Photos looked at. */
  photos: number;
  /** LWM ID → the species and day of the photo it was made from, to find exports by (never sent to the page). */
  byLwm?: Map<string, { name: string; day: string | null }[]>;
}

/** How sure a scan was of the name it gives, as the tile shows it. */
function scanName(s: Suggestion): string | null {
  const name = modelName(s);
  if (!name) return null;
  const nb = s.notBird ? s.notBird.label || s.notBird.name : "";
  const p = name === nb ? s.notBird!.p : (s.top?.[0]?.p ?? 0);
  return p >= SURE_SCAN ? name : null;
}

/** The folders that come up most, given each photo's folder. */
function topFolders(of: string[], max: number): { path: string; photos: number }[] {
  const count = new Map<string, number>();
  for (const f of of) count.set(f, (count.get(f) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1]).slice(0, max).map(([path, photos]) => ({ path, photos }));
}

export function libraryGaps(catalog: string): GapsReport {
  // Rejected photos and folders you marked Not wildlife (pets, people) don't count.
  const marks = wildlifeMarks();
  const tame = new Map<string, boolean>();
  const isTame = (folder: string) => {
    if (!tame.has(folder)) tame.set(folder, hasNoWildlife(folder, marks));
    return tame.get(folder)!;
  };
  const photos = listPhotosUnder(catalog, "").filter((p) => p.pick !== -1 && !isTame(p.folder));
  const byGlobal = new Map(photos.map((p) => [p.global, p]));
  // photo global → species name → how it was named, and whether you'd said there's an animal there.
  const found = new Map<string, Map<string, { source: GapSource; checked: boolean }>>();
  const add = (p: Photo, raw: unknown, source: GapSource, checked = true) => {
    // A keyword can be stored as a number ("2019").
    const name = typeof raw === "string" ? raw.trim() : "";
    // A family or order from a scan ("Gerridae"), not a species.
    if (source === "scan" && /^[A-Z][a-z]+(idae|inae|aceae|oidea|formes)$/.test(name)) return;
    if (!name || name === NO_ANIMAL || NOT_ANIMALS.has(name) || GROUP_LABELS.has(name) || /unknown/i.test(name)) return;
    if (!found.has(p.global)) found.set(p.global, new Map());
    const m = found.get(p.global)!;
    if (!m.has(name)) m.set(name, { source, checked });
  };

  // What you said in Lightroom: species keywords and folders by name, and any
  // wildlife keyword or folder (a species or a group like "Gulls") as "an animal is here".
  const yours = new Map<string, Map<string, GapSource>>();
  const marked = new Set<string>();
  const say = (p: Photo, name: string | null, source: GapSource) => {
    marked.add(p.global);
    if (!name) return;
    if (!yours.has(p.global)) yours.set(p.global, new Map());
    if (!yours.get(p.global)!.has(name)) yours.get(p.global)!.set(name, source);
  };
  const names = withCatalog(catalog, (db) => {
    const names = readNames(db);
    const ids = new Map(photos.map((p) => [p.id, p]));
    const hasKeywords = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'AgLibraryKeywordImage'").get() != null;
    const rows = hasKeywords ? (db.prepare("SELECT image, tag FROM AgLibraryKeywordImage").all() as { image: number; tag: number }[]) : [];
    for (const r of rows) {
      const k = names.keywords.get(r.tag);
      const p = ids.get(r.image);
      if (k && p) say(p, k.kind === "species" ? k.name : null, "keyword");
    }
    return names;
  });
  const folderOf = new Map<string, string>();
  const folderSays = new Map<string, Evidence | null>();
  for (const p of photos) {
    folderOf.set(p.global, p.folder);
    if (!folderSays.has(p.folder)) folderSays.set(p.folder, folderEvidence(p.folder, names));
    const e = folderSays.get(p.folder);
    if (e) say(p, e.kind === "species" ? e.name : null, "folder");
  }

  const scanned = [...scannedPhotos()].filter((g) => byGlobal.has(g));
  const suggestions = getSuggestions(scanned, folderOf);
  // Scientific names the scans gave, for names no region list has.
  const scanScientific = new Map<string, string>();
  for (const s of Object.values(suggestions)) {
    if (s.notBird?.species) scanScientific.set((s.notBird.label || s.notBird.name).toLowerCase(), s.notBird.species);
    for (const t of [...(s.top ?? []), ...(s.also ?? [])]) if (t.species.includes(" ")) scanScientific.set(t.name.toLowerCase(), t.species);
  }

  // Each photo is named as the Catalog page names it: your label; else the
  // scan's guess, as the tile shows it (Accept labels it that); else, when the
  // scan found nothing, the name your keyword or folder gives it.
  const labels = allLabels();
  for (const p of photos) {
    const label = labels.get(p.global);
    if (label) {
      for (const n of [label.species, ...label.also]) add(p, n, "label");
      continue;
    }
    const checked = marked.has(p.global);
    const s = suggestions[p.global];
    // Where you said there's an animal, the tile's guess; elsewhere only a sure one.
    const guess = s ? (checked ? modelName(s) : scanName(s)) : null;
    if (guess) {
      add(p, guess, "scan", checked);
      for (const a of s!.also ?? []) add(p, a.name, "scan", checked);
      continue;
    }
    for (const [n, source] of yours.get(p.global) ?? []) add(p, n, source);
  }

  const scientific = scientificNames();
  // "Mallards" → Anas platyrhynchos, as "Mallard".
  // Every common name known, by keyName, for loose matches.
  const known = new Map<string, { name: string; sci: string }>();
  for (const map of [scientific, scanScientific]) for (const [common, sci] of map) if (!known.has(keyName(common))) known.set(keyName(common), { name: titleCase(common), sci });
  const looked = new Map<string, { name: string; sci: string } | null>();
  const lookup = (name: string): { name: string; sci: string } | null => {
    if (looked.has(name)) return looked.get(name)!;
    let found: { name: string; sci: string } | null = null;
    for (const n of [name, name.replace(/s$/, ""), name.replace(/es$/, "")]) {
      const sci = scientific.get(n.toLowerCase()) ?? scanScientific.get(n.toLowerCase());
      if (sci) {
        found = { name: n, sci };
        break;
      }
    }
    // A keyword or folder name that is plural, misspelled or shortened
    // ("Racoons" → Common Raccoon): taken only when it fits one species.
    if (!found) {
      const k = keyName(name);
      const last = k.split(" ").pop()!;
      // Also the last word alone ("Eastern racer" → North American Racer), when only one species ends in it.
      const near = (w: string) => Math.abs(w.length - last.length) <= 1 && distance(w, last) <= 1;
      const fits = [...known].filter(([key]) => sameSpecies(key, k) || (last.length >= 5 && near(key.split(" ").pop()!)));
      const species = new Set(fits.map(([, v]) => v.sci));
      if (species.size === 1) found = fits[0]![1];
    }
    looked.set(name, found);
    return found;
  };
  // One entry per species, however it was spelled.
  const entries: { name: string; names: Set<string>; photos: { p: Photo; source: GapSource; checked: boolean }[] }[] = [];
  const byKey = new Map<string, (typeof entries)[number]>();
  const entryFor = (name: string) => {
    const k = keyName(name);
    const known = lookup(name);
    // The same scientific name under two common names is one species.
    let e = byKey.get(k) ?? entries.find((x) => sameSpecies(x.name, name) || (!!known && lookup(x.name)?.sci === known.sci));
    if (!e) {
      e = { name: known?.name ?? name, names: new Set(), photos: [] };
      entries.push(e);
    } else if (known && !lookup(e.name)) e.name = known.name; // the listed spelling wins
    byKey.set(k, e);
    e.names.add(name);
    return e;
  };
  for (const [global, m] of found) for (const [name, { source, checked }] of m) entryFor(name).photos.push({ p: byGlobal.get(global)!, source, checked });

  const observations = allObservations();
  const atSpecies = observations.filter((o) => o.rank === "species" || o.rank === "subspecies" || o.rank === "variety" || o.rank === "hybrid");

  const species = entries.map((e): LibrarySpecies => {
    const sources: Partial<Record<GapSource, number>> = {};
    for (const x of e.photos) sources[x.source] = (sources[x.source] ?? 0) + 1;
    const sci = lookup(e.name)?.sci ?? null;
    const mine = atSpecies.filter(
      (o) => (sci && (o.taxon === sci || o.taxon.startsWith(sci + " "))) || (o.common && sameSpecies(o.common, e.name)),
    );
    const observed = mine.length;
    const observedOn = new Map<string, number>();
    for (const o of mine) if (o.day) observedOn.set(o.day, (observedOn.get(o.day) ?? 0) + 1);
    const dates = e.photos.map((x) => x.p.captureTime?.slice(0, 10)).filter((d): d is string => !!d).sort();
    const ranked = [...e.photos].sort(
      (a, b) => ORDER.indexOf(a.source) - ORDER.indexOf(b.source) || b.p.pick - a.p.pick || (b.p.rating ?? 0) - (a.p.rating ?? 0),
    );
    // From different folders where possible, in case one folder's previews are missing.
    const covers: { id: number; folder: string; rotate: number }[] = [];
    const seen = new Set<string>();
    for (const x of ranked) if (covers.length < 6 && !seen.has(x.p.folder)) (seen.add(x.p.folder), covers.push({ id: x.p.id, folder: x.p.folder, rotate: x.p.rotate }));
    for (const x of ranked) if (covers.length < 6 && !covers.some((c) => c.id === x.p.id)) covers.push({ id: x.p.id, folder: x.p.folder, rotate: x.p.rotate });
    // Sightings: its photos by the day they were taken (photos with no date aren't one).
    const byDay = new Map<string, typeof ranked>();
    for (const x of ranked) {
      const day = x.p.captureTime?.slice(0, 10);
      if (!day) continue;
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day)!.push(x);
    }
    const days: Sighting[] = [...byDay]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([day, xs]) => ({
        day,
        photos: xs.length,
        folders: [...new Set(xs.map((x) => x.p.folder))].sort(),
        topFolders: topFolders(xs.map((x) => x.p.folder), 2),
        covers: xs.slice(0, 4).map((x) => ({ id: x.p.id, folder: x.p.folder, rotate: x.p.rotate })),
        observed: observedOn.get(day) ?? 0,
        scanOnly: xs.every((x) => x.source === "scan" && !x.checked),
      }));
    const group = groupOf(e.name, names.birds, names.animals) ?? (names.birds.has(keyName(e.name)) ? "Birds" : "Other animals");
    return {
      name: e.name,
      scientific: sci,
      group,
      photos: e.photos.length,
      sources,
      // Named by a scan where you hadn't said there was an animal at all: check before uploading.
      scanOnly: e.photos.every((x) => x.source === "scan" && !x.checked),
      first: dates[0] ?? null,
      last: dates.at(-1) ?? null,
      folders: topFolders(e.photos.map((x) => x.p.folder), 4),
      allFolders: [...new Set(e.photos.map((x) => x.p.folder))].sort(),
      names: [...e.names],
      covers,
      observed,
      days,
    };
  });
  species.sort((a, b) => Number(a.scanOnly) - Number(b.scanOnly) || b.photos - a.photos);
  const byLwm = new Map<string, { name: string; day: string | null }[]>();
  for (const e of entries)
    for (const x of e.photos) {
      const id = lwmId(x.p.global);
      if (!byLwm.has(id)) byLwm.set(id, []);
      byLwm.get(id)!.push({ name: e.name, day: x.p.captureTime?.slice(0, 10) ?? null });
    }
  return { byLwm, species, observations: observations.length, users: [...new Set(observations.map((o) => o.user))], photos: photos.length };
}

/**
 * The report's species with how many files in the export folder came from each, and from each
 * sighting. A file with an LWM ID goes to exactly its photo's species and day; an older one, by
 * the species name in its description and the day it was taken. Leaves the report as it was.
 */
export function markExported(report: GapsReport, files: ExportedFile[]): LibrarySpecies[] {
  const count = new Map<string, { all: number; days: Map<string, number> }>();
  const add = (name: string, day: string | null) => {
    if (!count.has(name)) count.set(name, { all: 0, days: new Map() });
    const c = count.get(name)!;
    c.all++;
    if (day) c.days.set(day, (c.days.get(day) ?? 0) + 1);
  };
  for (const f of files) {
    const known = f.lwm ? report.byLwm?.get(f.lwm) : undefined;
    if (known) {
      for (const k of exportedFor(known, f.file)) add(k.name, k.day);
      continue;
    }
    const name = f.description && !f.lwm ? report.species.find((s) => s.names.some((n) => sameSpecies(n, f.description)) || sameSpecies(s.name, f.description)) : undefined;
    if (name) add(name.name, f.day);
  }
  return report.species.map((s) => {
    const c = count.get(s.name);
    return c ? { ...s, exported: c.all, days: s.days.map((d) => (c.days.has(d.day) ? { ...d, exported: c.days.get(d.day) } : d)) } : s;
  });
}

/**
 * Of the species in an exported photo, the one it was exported for: the one its file name
 * names (the name pattern always has {species}), the longest if several fit ("Glaucous Gull"
 * over "Gull"). A photo of one species, or a file renamed past telling, counts for all of them.
 */
function exportedFor<T extends { name: string }>(species: T[], file: string): T[] {
  if (species.length < 2) return species;
  const words = ` ${keyName(file.replace(/\.[^.]+$/, ""))} `;
  const named = species.filter((s) => words.includes(` ${keyName(s.name)} `));
  if (!named.length) return species;
  const longest = Math.max(...named.map((s) => keyName(s.name).length));
  return named.filter((s) => keyName(s.name).length === longest);
}
