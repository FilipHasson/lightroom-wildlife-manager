import type { DatabaseSync } from "node:sqlite";
import { withCatalog } from "./catalog.ts";
import type { Photo } from "./catalog.ts";
import { below, distance, find, animalGroups, GROUP_LABELS, groupOf, keyName, keywordRoots, readKeywordTree, tripFolder } from "./keywords.ts";
import { knownBirdNames, NO_ANIMAL, NOT_ANIMALS, observationsBetween, observationsWithIds, usedSpecies } from "./labels.ts";
import type { Suggestion } from "./labels.ts";
import { lwmId } from "./lwm-id.ts";
import type { Observation } from "./inat.ts";

/**
 * What is already known about a photo, to check the model's suggestion
 * against: your iNaturalist observation of it (matched by the
 * LWM ID in its notes, else by capture time), a
 * species keyword it has in Lightroom, or the species folder it was sorted
 * into ("…/5-10-2025-tommy-thompson/Small Birds/Baltimore Oriole/").
 *
 * A name can be a species ("Baltimore Oriole") or a group ("Gulls", "Ducks",
 * "Bears"): a suggestion agrees with a group when it belongs to it.
 */

export type Source = "inat" | "keyword" | "folder";

export interface Evidence {
  source: Source;
  name: string;
  kind: "species" | "group";
  /** iNaturalist only: "research", "needs_id", "casual". */
  quality?: string;
  /** iNaturalist only: the observation id. */
  id?: number;
}

export type Verdict = "agrees" | "disagrees" | "missed" | null;

export interface Check {
  evidence: Evidence;
  /** What the model said, as Accept would label it; null if it found no animal. */
  model: string | null;
  /** agrees / disagrees; missed when the model found nothing; null when it can't be told. */
  verdict: Verdict;
  /** Whether the model has looked at this photo yet. */
  scanned: boolean;
  /** Another animal in the burst that matches, when the main suggestion doesn't (both birds in the frame). */
  also?: string;
}

/** What the model's suggestion amounts to: the same rules as the grid's (app.js). */
const NOT_BIRD = 0.35;
const WEAK = 0.15;
/** A bird guess this sure wins over another animal's score (ospreys score high for "fish"). The page uses the same line. */
const SURE_BIRD = 0.6;

export function modelName(s: Suggestion | undefined): string | null | undefined {
  if (!s) return undefined; // not scanned
  const name = s.notBird ? s.notBird.label || s.notBird.name : "";
  // A sure bird wins over another animal's score: any Osprey scores high for "fish", fish or not.
  const prey = !!s.notBird && s.notBird.p >= NOT_BIRD && !NOT_ANIMALS.has(name) && !!s.top?.length && s.top[0]!.p >= SURE_BIRD;
  if (s.notBird && s.notBird.p >= NOT_BIRD && !prey) {
    const name = s.notBird.label || s.notBird.name;
    return NOT_ANIMALS.has(name) ? null : name; // a plant or a person: no animal found
  }
  if (s.top?.length && s.top[0]!.p >= WEAK) return s.top[0]!.name;
  return null;
}

export interface Names {
  /** keyName → name, for every species known: birds in the region lists, leaf keywords, your labels. */
  species: Map<string, string>;
  /** keyName → members' keyNames, for keyword groups ("Ducks" → mallard, wood duck, …). */
  groups: Map<string, { name: string; members: Set<string> }>;
  /** keyword id → its evidence, for wildlife keywords. */
  keywords: Map<number, { name: string; kind: "species" | "group" }>;
  birds: Set<string>;
  /** Non-bird species from the region lists → keyword group ("white tailed deer" → "Mammals"). */
  animals?: Map<string, string>;
}

const hasTable = (db: DatabaseSync, name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;

export function readNames(db: DatabaseSync): Names {
  const tree = hasTable(db, "AgLibraryKeyword") ? readKeywordTree(db) : { byId: new Map(), children: new Map(), rootId: -1 };
  const roots = keywordRoots(tree);
  const wildlife = find(tree, roots.animals);
  const species = new Map<string, string>();
  const groups = new Map<string, { name: string; members: Set<string> }>();
  const keywords = new Map<number, { name: string; kind: "species" | "group" }>();
  const birds = new Set<string>();
  for (const n of knownBirdNames()) {
    species.set(keyName(n), n);
    birds.add(keyName(n));
  }
  const birdTop = find(tree, [...roots.animals, "Birds"]);
  for (const k of below(tree, birdTop)) birds.add(keyName(k.name));
  for (const k of below(tree, wildlife)) {
    // "Unknown", "UnknownDucks", "0. UnknownBirb": say nothing about the species.
    if (/unknown/i.test(k.name)) continue;
    const kids = below(tree, k);
    if (kids.length) {
      groups.set(keyName(k.name), { name: k.name, members: new Set(kids.map((c) => keyName(c.name))) });
      keywords.set(k.id, { name: k.name, kind: "group" });
    } else {
      if (!species.has(keyName(k.name))) species.set(keyName(k.name), k.name);
      keywords.set(k.id, { name: k.name, kind: "species" });
    }
  }
  for (const n of usedSpecies()) if (n !== NO_ANIMAL && !species.has(keyName(n))) species.set(keyName(n), n);
  const animals = animalGroups();
  return { species, groups, keywords, birds, animals };
}

/** Other names for one species: a subspecies or an older name you may have used. */
const ALIASES: string[][] = [
  ["grizzly bear", "brown bear"], // Ursus arctos horribilis: a subspecies, named at species level
  ["american yellow warbler", "northern yellow warbler", "yellow warbler"], // Setophaga aestiva, renamed after a split
  ["rock pigeon", "feral pigeon", "rock dove"], // Columba livia: iNaturalist calls it Rock Pigeon
];
const ALIAS_OF = new Map(ALIASES.flatMap((names) => names.map((n) => [n, names[0]!])));

/** Folder words for a kind of animal whose species names don't repeat the word ("Rabbits" → "Eastern Cottontail"). */
const KIN: Record<string, string[]> = {
  rabbit: ["cottontail", "hare", "jackrabbit"],
  bunny: ["cottontail", "hare", "rabbit"],
  toad: ["toad", "frog"],
  tadpole: ["frog", "toad", "bullfrog", "peeper", "treefrog"],
  bug: ["beetle", "bug", "moth", "butterfly", "fly", "bee", "wasp", "ant", "dragonfly", "damselfly"],
};

/** The same species, allowing for plurals, grey/gray, a longer name ("American Yellow Warbler") and small typos. */
export function sameSpecies(a: string, b: string): boolean {
  const x = keyName(a);
  const y = keyName(b);
  if (!x || !y) return false;
  if (x === y || x.endsWith(` ${y}`) || y.endsWith(` ${x}`)) return true;
  if (ALIAS_OF.has(x) && ALIAS_OF.get(x) === ALIAS_OF.get(y)) return true;
  // Lengths more than 2 apart are more than 2 edits apart: no need to count.
  return x.length >= 8 && y.length >= 8 && Math.abs(x.length - y.length) <= 2 && distance(x, y) <= 2;
}

const lastWord = (name: string) => keyName(name).split(" ").pop() ?? "";

/** Folder name → evidence (or null), worked out once per name. */
const folderCache = new Map<string, Evidence | null>();

function folderName(segment: string, names: Names): Evidence | null {
  const k = keyName(segment.replace(/[-_]+/g, " "));
  if (k.length < 3) return null;
  const exact = names.species.get(k);
  if (exact) return { source: "folder", name: exact, kind: "species" };
  const group = names.groups.get(k);
  if (group) return { source: "folder", name: segment, kind: "group" };
  // A shorter or older name for a listed species ("Yellow Warbler" → Northern Yellow Warbler)
  // before any spelling slack, which would take it for "Willow Warbler".
  if (k.includes(" ")) {
    for (const [key, name] of names.species) if (key.endsWith(` ${k}`) || (ALIAS_OF.has(k) && ALIAS_OF.get(k) === ALIAS_OF.get(key))) return { source: "folder", name, kind: "species" };
  }
  if (k.length >= 8) {
    for (const [key, name] of names.species) if (key.length >= 8 && distance(key, k) <= 2) return { source: "folder", name, kind: "species" };
  }
  // One word that ends known species' names: "Gulls", "frog", "Swallows".
  if (!k.includes(" ")) for (const key of names.species.keys()) if (key.endsWith(` ${k}`)) return { source: "folder", name: segment, kind: "group" };
  // A non-bird named loosely: "Moth", "Snakes", "tadpoles".
  const loose = groupOf(segment, names.birds, names.animals);
  if (loose) return { source: "folder", name: segment, kind: "group" };
  return null;
}

/** What one folder name (no path) says, as folderEvidence reads each part. */
export function segmentEvidence(segment: string, names: Names): Evidence | null {
  if (!folderCache.has(segment)) folderCache.set(segment, folderName(segment, names));
  return folderCache.get(segment) ?? null;
}

export function folderEvidence(folder: string, names: Names): Evidence | null {
  const trip = tripFolder(folder);
  const inside = folder.slice(trip.length).replace(/\/$/, "").split("/").filter(Boolean);
  for (const segment of inside.reverse()) {
    if (!folderCache.has(segment)) folderCache.set(segment, folderName(segment, names));
    const found = folderCache.get(segment);
    if (found) return found;
  }
  return null;
}

/** The suggestion against one piece of evidence. */
export function compare(model: string | null, ev: Evidence, names: Pick<Names, "groups" | "birds" | "animals">): Verdict {
  if (model == null) return "missed";
  if (ev.kind === "species") {
    if (sameSpecies(model, ev.name)) return "agrees";
    // A non-bird is only named at a coarse level: "Crocodilian" for an American Alligator.
    // Older scans name non-birds coarsely ("Crocodilian" for an American Alligator).
    const modelGroup = groupOf(model, names.birds, names.animals);
    const evGroup = groupOf(ev.name, names.birds, names.animals);
    // A one-word name used as a species ("Rabbits", "Toads"): matched like a group folder.
    const k = keyName(ev.name);
    if (!k.includes(" ") && (KIN[k] ?? [k]).some((w) => keyName(model).split(" ").includes(w))) return "agrees";
    const coarse = GROUP_LABELS.has(model) || GROUP_LABELS.has(ev.name);
    if (coarse && modelGroup !== undefined && evGroup !== undefined) return modelGroup === evGroup ? "agrees" : "disagrees";
    return "disagrees";
  }
  // Non-birds are compared by their group: Reptiles, Mammals, Bugs.
  const modelGroup = groupOf(model, names.birds, names.animals);
  const evGroup = groupOf(ev.name, names.birds, names.animals);
  // A non-bird group folder ("Deer", "Turtles", "frog") against the model's
  // coarse name ("Deer", "Turtle", "Frog or toad"): one of its words must match.
  if (evGroup) {
    const words = keyName(model).split(" ");
    const k = keyName(ev.name);
    if (words.includes(k) || words.includes(lastWord(ev.name))) return "agrees";
    if ((KIN[k] ?? KIN[lastWord(ev.name)] ?? []).some((w) => words.includes(w))) return "agrees";
    if (names.groups.get(k)?.members.has(keyName(model))) return "agrees";
    // Insect and spider folders are named loosely ("Bugs", "Butterflies"), and
    // species names rarely repeat the folder's word ("Eastern Tiger Swallowtail").
    if ((evGroup === "Bugs" || evGroup === "Arthopods") && modelGroup === evGroup) return "agrees";
    return "disagrees";
  }
  const k = keyName(ev.name);
  const m = keyName(model);
  const group = names.groups.get(k);
  if (group?.members.has(m) || [...(group?.members ?? [])].some((x) => sameSpecies(x, model)) || lastWord(model) === k || m === k) return "agrees";
  // It disagrees only if the suggestion clearly belongs to some other group.
  for (const [key, g] of names.groups) if (key !== k && (g.members.has(m) || lastWord(model) === key)) return "disagrees";
  return null;
}

const RANK = (e: Evidence) =>
  (e.source === "inat" ? 0 : e.source === "keyword" ? 2 : 4) + (e.kind === "group" ? 1 : 0) + (e.source === "inat" && e.kind === "group" ? 4 : 0);

const ms = (local: string) => Date.parse(`${local}Z`);
const shift = (local: string, seconds: number) => new Date(ms(local) + seconds * 1000).toISOString().slice(0, 19);

/**
 * For each photo (by id_global), what is known about it and what the model
 * makes of it. Photos with nothing known are left out.
 */
export function checkPhotos(catalog: string, photos: Photo[], suggestions: Record<string, Suggestion>): Record<string, Check> {
  if (!photos.length) return {};
  return withCatalog(catalog, (db) => {
    const names = readNames(db);
    const found = new Map<string, Evidence[]>();
    const add = (global: string, e: Evidence) => {
      if (!found.has(global)) found.set(global, []);
      found.get(global)!.push(e);
    };

    // Lightroom keywords.
    const byId = new Map(photos.map((p) => [p.id, p]));
    const ids = photos.map((p) => p.id);
    const hasKeywords = hasTable(db, "AgLibraryKeywordImage");
    for (let i = 0; hasKeywords && i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = db.prepare(`SELECT image, tag FROM AgLibraryKeywordImage WHERE image IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as {
        image: number;
        tag: number;
      }[];
      for (const r of rows) {
        const k = names.keywords.get(r.tag);
        if (k) add(byId.get(r.image)!.global, { source: "keyword", name: k.name, kind: k.kind });
      }
    }

    // Species folders.
    for (const p of photos) {
      const e = folderEvidence(p.folder, names);
      if (e) add(p.global, e);
    }

    // iNaturalist: an observation with an LWM ID in its notes goes to exactly that photo.
    const observed = (global: string, o: Observation) => {
      const species = o.rank === "species" || o.rank === "subspecies" || o.rank === "hybrid";
      add(global, { source: "inat", name: o.common || o.taxon, kind: species ? "species" : "group", quality: o.quality, id: o.id });
    };
    const named = observationsWithIds();
    if (named.length) {
      const byLwm = new Map(photos.map((p) => [lwmId(p.global), p.global]));
      for (const o of named) for (const id of o.lwm) if (byLwm.has(id)) observed(byLwm.get(id)!, o);
    }
    // Any other goes to the photo taken nearest its time,
    // if that's within 2 seconds (the uploaded frame), or 90 at most.
    const timed = photos.filter((p) => p.captureTime).map((p) => ({ p, t: ms(p.captureTime!.slice(0, 19)) })).sort((a, b) => a.t - b.t);
    if (timed.length) {
      const first = new Date(timed[0]!.t).toISOString().slice(0, 19);
      const last = new Date(timed.at(-1)!.t).toISOString().slice(0, 19);
      for (const o of observationsBetween(shift(first, -90), shift(last, 90))) {
        const t = ms(o.time!);
        let best = timed[0]!;
        for (const x of timed) if (Math.abs(x.t - t) < Math.abs(best.t - t)) best = x;
        if (Math.abs(best.t - t) > 90_000) continue;
        observed(best.p.global, o);
      }
    }

    const out: Record<string, Check> = {};
    for (const [global, list] of found) {
      const evidence = list.sort((a, b) => RANK(a) - RANK(b))[0]!;
      const s = suggestions[global];
      const model = modelName(s);
      const check: Check = { evidence, model: model ?? null, verdict: model === undefined ? null : compare(model, evidence, names), scanned: model !== undefined };
      // Both in the frame: the cormorant was named first, but the eagle is there too.
      if (check.verdict === "disagrees" || check.verdict === "missed") {
        const other = s?.also?.find((g) => compare(g.name, evidence, names) === "agrees");
        if (other) {
          check.verdict = "agrees";
          check.also = other.name;
        }
      }
      out[global] = check;
    }
    return out;
  });
}
