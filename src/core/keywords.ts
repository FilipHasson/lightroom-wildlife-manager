import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { listPhotosUnder } from "./catalog.ts";
import type { Photo } from "./catalog.ts";
import { configDir, loadSettings, saveSettings } from "./config.ts";
import { folderRegion, getFlags, getLabels, getRegion, knownBirdNames, lookedUpTaxa, regionAnimalGroups, replacedNames, clearReplaced, NO_ANIMAL, NOT_ANIMALS, setFlags } from "./labels.ts";

/**
 * Writing labels into the catalog as keywords: species under an animals keyword, grouped
 * (Birds, Mammals, Bugs, …), and places under a places keyword. Where those two are is a
 * setting (keywordRoots), for example:
 *
 *   Wildlife › Birds › Hawks › Red-tailed Hawk
 *   Places › Canada › Ontario › Toronto › Tommy Thompson Park
 *
 * Keywords the species need (the animals keyword, a group, the species) are created; place
 * keywords are only ever ones already in the catalog.
 *
 * The catalog is only written with Lightroom closed. A keyword is a row in
 * AgLibraryKeyword; giving it to a photo is a row in AgLibraryKeywordImage.
 * Lightroom keeps no other copy of a photo's keywords (not in its stored XMP,
 * not in the search index), and new ids come from Adobe_entityIDCounter.
 * Checked against catalog version 1504001 (Lightroom Classic 14, Dec 2026).
 */

export const KNOWN_DB_VERSIONS = ["1504001"];
/** The layout of the catalog this tool was first written for: used when it's there and nothing was chosen. */
const LEGACY = { animals: ["2. WHAT", "Animals", "Wildlife"], places: ["1. WHERE"] };
/** A new catalog's. */
export const DEFAULT_ROOTS = { animals: ["Wildlife"], places: ["Places"] };

export interface KeywordRoots {
  /** The keyword species go under, from the top: ["Wildlife"]. */
  animals: string[];
  /** The keyword place keywords are under; empty for no place keywords. */
  places: string[];
}

/** "2. WHAT > Animals > Wildlife" (or with ›) → its names. */
export const splitPath = (text: string): string[] =>
  text
    .split(/[>›]/)
    .map((s) => s.trim())
    .filter(Boolean);
export const joinPath = (names: string[]): string => names.join(" › ");

/**
 * Where keywords go: your setting, or the catalog's own layout if it has the one this tool was
 * first written for, or DEFAULT_ROOTS.
 */
export function keywordRoots(tree?: KeywordTree): KeywordRoots {
  const set = loadSettings().keywords;
  if (set?.animals !== undefined) return { animals: splitPath(set.animals), places: splitPath(set.places ?? "") };
  if (tree && find(tree, LEGACY.animals)) return { animals: [...LEGACY.animals], places: find(tree, LEGACY.places) ? [...LEGACY.places] : [] };
  return { animals: [...DEFAULT_ROOTS.animals], places: [...DEFAULT_ROOTS.places] };
}

export function saveKeywordRoots(next: { animals: string; places: string }): KeywordRoots {
  const animals = splitPath(String(next.animals ?? ""));
  if (!animals.length) throw new Error("Choose a keyword for species to go under, like Wildlife.");
  const places = splitPath(String(next.places ?? ""));
  const s = loadSettings();
  saveSettings({ ...s, keywords: { animals: joinPath(animals), places: joinPath(places) } });
  return { animals, places };
}

/** The deepest keyword that exists along a path from the top, and the names below it still missing. */
export function reach(tree: KeywordTree, names: string[]): { at: Keyword | null; missing: string[] } {
  let at: Keyword | null = tree.byId.get(tree.rootId) ?? null;
  for (const [i, n] of names.entries()) {
    const next = find(tree, names.slice(0, i + 1));
    if (!next) return { at, missing: names.slice(i) };
    at = next;
  }
  return { at, missing: [] };
}

/** Labels that aren't wildlife: never keyworded. */
const NOT_WILDLIFE = new Set([NO_ANIMAL, ...NOT_ANIMALS, "Not an animal"]);

/** The Wildlife group a non-bird's coarse label (from the worker) belongs in. */
const NON_BIRD_GROUPS: Record<string, string[]> = {
  Reptiles: ["Crocodilian", "Turtle", "Snake", "Lizard", "Reptile"],
  Amphibians: ["Frog or toad", "Salamander", "Amphibian"],
  Mammals: [
    "Squirrel", "Beaver", "Porcupine", "Rabbit or hare", "Deer", "Bovid", "Pig", "Horse", "Bear", "Canid", "Cat",
    "Mustelid", "Raccoon", "Skunk", "Sea lion", "Seal", "Walrus", "Dolphin", "Porpoise", "Whale", "Opossum", "Monkey",
    "Ape", "Kangaroo", "Red panda", "Mongoose", "Civet", "Elephant", "Giraffe", "Rhinoceros", "Hippopotamus", "Camel",
    "Mole", "Shrew", "Hedgehog", "Armadillo", "Rodent", "Carnivore", "Hoofed mammal", "Primate", "Bat", "Shrew or mole",
    "Marsupial", "Mammal",
  ],
  Bugs: [
    "Butterfly or moth", "Dragonfly or damselfly", "Bee, wasp or ant", "Beetle", "Fly", "True bug",
    "Grasshopper or cricket", "Mantis", "Mayfly", "Cockroach or termite", "Insect",
  ],
  Arthopods: ["Spider", "Arachnid", "Crustacean"],
  // No group of their own in the tree: straight under Wildlife.
  "": ["Snail", "Clam"],
  Fish: ["Fish"],
};
/** The coarse non-bird labels older scans gave ("Deer", "Turtle", "Butterfly or moth"). */
export const GROUP_LABELS = new Set(Object.values(NON_BIRD_GROUPS).flat());
const GROUP_OF = new Map(Object.entries(NON_BIRD_GROUPS).flatMap(([group, labels]) => labels.map((l) => [l, group])));

/** The keyword group for each kind of animal in a region list. */
const TREE_GROUP: Record<string, string> = { mammal: "Mammals", reptile: "Reptiles", amphibian: "Amphibians", insect: "Bugs", arachnid: "Arthopods", fish: "Fish" };

/** Non-bird species from the region lists, by keyName, with their keyword group ("white tailed deer" → "Mammals"). */
export function animalGroups(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, group] of regionAnimalGroups()) out.set(keyName(name), TREE_GROUP[group]!);
  // Names you typed, as iNaturalist knows them: a slug or a fly isn't taken for a bird, and
  // neither is a name iNaturalist doesn't know at all.
  for (const [name, t] of lookedUpTaxa()) {
    if (t.iconic === "Aves" || out.has(keyName(name))) continue;
    out.set(keyName(name), ICONIC_GROUP[t.iconic ?? ""] ?? OTHER_ANIMALS);
  }
  return out;
}

/** Any other animal (a slug, a snail): no group keyword of its own, so it goes straight under Wildlife. */
export const OTHER_ANIMALS = "Other animals";

/** The keyword group for iNaturalist's iconic taxa. */
const ICONIC_GROUP: Record<string, string> = {
  Mammalia: "Mammals",
  Reptilia: "Reptiles",
  Amphibia: "Amphibians",
  Insecta: "Bugs",
  Arachnida: "Arthopods",
  Actinopterygii: "Fish",
};

/** Words in a typed name that say which group a non-bird is in ("American Alligator" → Reptiles). */
const GROUP_WORDS: Record<string, string[]> = {
  Reptiles: ["alligator", "crocodile", "caiman", "snake", "watersnake", "garter", "rattlesnake", "lizard", "iguana", "anole", "gecko", "skink", "turtle", "tortoise", "terrapin", "slider", "cooter"],
  Amphibians: ["frog", "toad", "bullfrog", "peeper", "salamander", "newt", "tadpole"],
  Mammals: [
    "deer", "moose", "elk", "caribou", "bear", "fox", "coyote", "wolf", "squirrel", "chipmunk", "beaver", "muskrat", "otter", "mink",
    "weasel", "marten", "fisher", "raccoon", "rabbit", "hare", "cottontail", "seal", "lion", "whale", "dolphin", "manatee", "monkey",
    "bat", "mouse", "rat", "vole", "porcupine", "skunk", "opossum", "bobcat", "lynx", "cougar", "bison", "sheep", "goat", "coati",
    "groundhog", "woodchuck", "marmot", "armadillo",
  ],
  Bugs: ["butterfly", "moth", "dragonfly", "damselfly", "bee", "wasp", "hornet", "beetle", "ladybug", "cicada", "grasshopper", "cricket", "mantis", "caterpillar"],
  Arthopods: ["spider", "crab", "lobster", "crayfish", "scorpion"],
  Fish: ["fish", "salmon", "trout", "bass", "carp", "shark", "ray", "pike", "gar"],
};

/**
 * Which Wildlife group a label belongs in: undefined for a bird, "" for one
 * that goes straight under Wildlife, otherwise the group's keyword name.
 */
export function groupOf(label: string, birds: Set<string>, animals: Map<string, string> = new Map()): string | undefined {
  const coarse = GROUP_OF.get(label);
  if (coarse !== undefined) return coarse;
  const listed = animals.get(keyName(label));
  if (listed !== undefined) return listed;
  if (birds.has(keyName(label))) return undefined;
  const words = keyName(label).split(" ");
  for (const [group, list] of Object.entries(GROUP_WORDS)) if (list.some((w) => words.includes(keyName(w)))) return group;
  return undefined;
}

/**
 * Where a new species keyword goes, next to its relatives already in the tree:
 * "Ring-billed Gull" goes inside "Gulls"; "Little Blue Heron" goes next to
 * "Great Blue Heron". Falls back to `top`.
 */
export function placeNew(label: string, within: Keyword[], top: Keyword | null, byId: Map<number, Keyword>): Keyword | null {
  const last = keyName(label).split(" ").pop();
  if (!last) return top;
  const kin = within.filter((k) => keyName(k.name).split(" ").pop() === last);
  const group = kin.find((k) => keyName(k.name) === last);
  if (group) return group;
  const parents = new Map<number, number>();
  for (const k of kin) if (k.parent != null) parents.set(k.parent, (parents.get(k.parent) ?? 0) + 1);
  const best = [...parents.entries()].sort((a, b) => b[1] - a[1])[0];
  return best ? (byId.get(best[0]) ?? top) : top;
}

export interface Keyword {
  id: number;
  name: string;
  parent: number | null;
  genealogy: string;
  /** Names from the top, e.g. ["2. WHAT", "Animals", …, "Bald Eagle"]. */
  path: string[];
}

export interface KeywordTree {
  byId: Map<number, Keyword>;
  children: Map<number, Keyword[]>;
  rootId: number;
}

export function readKeywordTree(db: DatabaseSync): KeywordTree {
  const rows = db.prepare("SELECT id_local AS id, name, parent, genealogy FROM AgLibraryKeyword").all() as {
    id: number;
    name: string | null;
    parent: number | null;
    genealogy: string;
  }[];
  const byId = new Map<number, Keyword>();
  const children = new Map<number, Keyword[]>();
  let rootId = -1;
  for (const r of rows) {
    const k: Keyword = { id: r.id, name: r.name ?? "", parent: r.parent, genealogy: r.genealogy, path: [] };
    byId.set(k.id, k);
    if (r.parent == null) rootId = r.id;
  }
  for (const k of byId.values()) {
    if (k.parent == null) continue;
    if (!children.has(k.parent)) children.set(k.parent, []);
    children.get(k.parent)!.push(k);
  }
  const fill = (k: Keyword, above: string[]) => {
    k.path = k.parent == null ? [] : [...above, k.name];
    for (const c of children.get(k.id) ?? []) fill(c, k.path);
  };
  const root = byId.get(rootId);
  if (root) fill(root, []);
  return { byId, children, rootId };
}

export function find(tree: KeywordTree, names: string[]): Keyword | null {
  let id = tree.rootId;
  let found: Keyword | null = null;
  for (const n of names) {
    found = (tree.children.get(id) ?? []).find((k) => k.name.toLowerCase() === n.toLowerCase()) ?? null;
    if (!found) return null;
    id = found.id;
  }
  return found;
}

export function below(tree: KeywordTree, top: Keyword | null): Keyword[] {
  if (!top) return [];
  const out: Keyword[] = [];
  const walk = (id: number) => {
    for (const c of tree.children.get(id) ?? []) {
      out.push(c);
      walk(c.id);
    }
  };
  walk(top.id);
  return out;
}

/** For matching names: case, grey/gray, punctuation and a plural "s" don't matter. */
export function keyName(name: string): string {
  // The same few thousand names are matched over and over: each is worked out once.
  let k = keyNames.get(name);
  if (k === undefined) {
    if (keyNames.size > 100_000) keyNames.clear();
    keyNames.set(name, (k = makeKeyName(name)));
  }
  return k;
}
const keyNames = new Map<string, string>();
function makeKeyName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\bgrey\b/g, "gray")
    .replace(/['’]/g, "")
    .replace(/[^a-z]+/g, " ")
    .trim()
    .split(" ")
    .map((w) => (w.length > 3 && w.endsWith("es") && !w.endsWith("ses") ? w.slice(0, -1) : w))
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w))
    .join(" ");
}

/** Edit distance (insert, delete, change one letter), two rows at a time. */
export function distance(a: string, b: string): number {
  let prev = new Int32Array(b.length + 1);
  let row = new Int32Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    row[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (ca === b.charCodeAt(j - 1) ? 0 : 1));
    [prev, row] = [row, prev];
  }
  return prev[b.length]!;
}

/**
 * The keyword already in the tree for a label: same name (allowing plurals,
 * grey/gray, a typo or two in longer names, as in "Hooded Mergaser"), or a
 * longer name ending in it ("American Yellow Warbler" for "Yellow Warbler").
 */
export function matchKeyword(label: string, candidates: Keyword[]): Keyword | null {
  const want = keyName(label);
  if (!want) return null;
  const named = candidates.map((k) => ({ k, n: keyName(k.name) }));
  const exact = named.find((c) => c.n === want);
  if (exact) return exact.k;
  if (want.length >= 8) {
    const close = named.filter((c) => c.n.length >= 8 && distance(c.n, want) <= 2).sort((a, b) => distance(a.n, want) - distance(b.n, want));
    if (close[0]) return close[0].k;
  }
  if (want.includes(" ")) {
    const longer = named.find((c) => c.n.endsWith(` ${want}`));
    if (longer) return longer.k;
  }
  return null;
}

// ---------- the plan ----------

export interface KeywordRef {
  id: number;
  path: string[];
}

export interface SpeciesItem {
  label: string;
  photos: number;
  /** Already in the tree, or null when it will be created. */
  keyword: KeywordRef | null;
  /** Where a new keyword goes (a choice can override it). */
  parent: KeywordRef | null;
  /** Keywords to create under parent first, the species going in the last: ["Wildlife", "Birds"]. */
  create?: string[];
  /** Photos that already have it. */
  already: number;
}

export interface PlaceItem {
  /** The trip folder: the root folder, the year, then the day. */
  folder: string;
  photos: number;
  keyword: KeywordRef | null;
  /** Where the choice came from. */
  source: "chosen" | "folder" | "region" | "none";
  already: number;
}

export interface KeywordPlan {
  catalog: string;
  lightroomOpen: boolean;
  dbVersion: string;
  /** Labelled wildlife photos in what's shown. */
  photos: number;
  species: SpeciesItem[];
  places: PlaceItem[];
  /** Labels not written: "(no animal)", Plant, Person. */
  skipped: { label: string; photos: number }[];
  /** Flags to write to Lightroom, by what they become. */
  flags: { picks: number; rejects: number; clears: number };
  /** Old species keywords taken off photos relabelled since (a correction accepted from iNaturalist). */
  removes: { label: string; keyword: KeywordRef; photos: number }[];
  /** Rows the apply would add. */
  adds: number;
  /** Keywords it would create. */
  creates: number;
}

export interface KeywordChoices {
  /** label → parent keyword id for a new species keyword. */
  parents?: Record<string, number>;
  /** trip folder → place keyword id. 0 means no place. */
  places?: Record<string, number>;
}

const ref = (k: Keyword): KeywordRef => ({ id: k.id, path: k.path });

export function lockFile(catalog: string): string {
  return `${catalog}.lock`;
}

/**
 * Whether Lightroom has the catalog open: its .lock file is there and names a
 * Lightroom that is still running. Lightroom writes its program path and process
 * id into the lock and deletes it on quitting; after a crash or a forced quit
 * the lock stays behind. That leftover is ignored only when the process it
 * names is positively gone (or is now some other program); a lock that can't
 * be read, names no process, or can't be checked still counts as open.
 */
/** Lightroom's cache of the folder list and counts, next to the catalog: "<catalog> Helper.lrdata". */
export function helperCache(catalog: string): string {
  return path.join(path.dirname(catalog), `${path.basename(catalog, ".lrcat")} Helper.lrdata`);
}

/**
 * Deletes Lightroom's helper cache, which doesn't notice folder changes made
 * while Lightroom is closed. Lightroom builds a fresh one when it next opens
 * the catalog. Only with Lightroom closed; never anything but that folder.
 */
export function clearHelperCache(catalog: string): { cleared: boolean; folder: string } {
  const folder = helperCache(catalog);
  if (isLightroomOpen(catalog)) throw new Error("Lightroom has the catalog open. Quit Lightroom, then clear its cache.");
  if (!fs.existsSync(folder)) return { cleared: false, folder };
  if (!fs.statSync(folder).isDirectory() || !folder.endsWith(" Helper.lrdata")) throw new Error(`${folder} isn't Lightroom's cache folder.`);
  fs.rmSync(folder, { recursive: true });
  return { cleared: true, folder };
}

export function isLightroomOpen(catalog: string): boolean {
  const lock = lockFile(catalog);
  if (!fs.existsSync(lock)) return false;
  return !staleLock(lock);
}

/** The lock names a process id, and no Lightroom is running under it. */
export function staleLock(lock: string, running: (pid: number) => string | null = runningImage): boolean {
  let text: string;
  try {
    text = fs.readFileSync(lock, "utf8");
  } catch {
    return false;
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const pid = Number(lines.find((l) => /^\d+$/.test(l)));
  if (!Number.isInteger(pid) || pid <= 0) return false;
  let image: string | null;
  try {
    image = running(pid);
  } catch {
    return false;
  }
  return image === null || !/lightroom/i.test(image);
}

/** The program name running under a process id ("Lightroom.exe"), or null if none is. Throws if it can't tell. */
function runningImage(pid: number): string | null {
  if (process.platform === "win32") {
    const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    const row = out.split(/\r?\n/).find((l) => l.startsWith('"'));
    return row ? row.split('","')[0]!.replace(/^"/, "") : null;
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return null;
    throw err;
  }
  return execFileSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8", timeout: 10_000 }).trim();
}

/** The day folder a photo belongs to: root, year, day ("A:/DSLR Photos/2026/5-18-2026-x/"). */
export function tripFolder(folder: string): string {
  const parts = folder.replace(/\/$/, "").split("/");
  const year = parts.findIndex((x) => /^\d{4}$/.test(x));
  return year >= 0 && year + 1 < parts.length ? `${parts.slice(0, year + 2).join("/")}/` : `${parts.join("/")}/`;
}

interface Work {
  plan: KeywordPlan;
  /** Per species and place, the photos (Adobe_images.id_local) still to get it. */
  todo: { label: string; keywordId: number | null; parentId: number | null; create: string[]; images: number[] }[];
  places: { keywordId: number; images: number[] }[];
  /** Flags to write: Adobe_images.id_local, its photo, Lightroom's value and the new one. */
  flags: { image: number; global: string; from: number; to: number }[];
  /** Species keywords to take off: the photo, the keyword, and the replaced name it stood for. */
  removals: { image: number; tag: number; global: string; name: string }[];
  /** Replaced names with nothing left to do (no such keyword on the photo, or it's that species again). */
  settled: { photo: string; name: string }[];
}

function build(db: DatabaseSync, catalog: string, paths: string[], choices: KeywordChoices): Work {
  const version = String((db.prepare("SELECT value FROM Adobe_variablesTable WHERE name = 'Adobe_DBVersion'").get() as { value: unknown } | undefined)?.value ?? "");
  const tree = readKeywordTree(db);
  const roots = keywordRoots(tree);
  const wildlife = find(tree, roots.animals);
  const birds = wildlife ? find(tree, [...roots.animals, "Birds"]) : null;
  const whereTop = roots.places.length ? find(tree, roots.places) : null;
  const wildKeywords = below(tree, wildlife);
  const whereKeywords = below(tree, whereTop);
  const whereIds = new Set(whereKeywords.map((k) => k.id));
  const birdNames = new Set([...knownBirdNames(), ...below(tree, birds).map((k) => k.name)].map(keyName));
  const animals = animalGroups();

  const seen = new Set<number>();
  const photos: Photo[] = [];
  for (const p of paths) for (const photo of listPhotosUnder(catalog, p)) if (!seen.has(photo.id) && seen.add(photo.id)) photos.push(photo);
  const labels = getLabels(photos.map((p) => p.global));
  // Flags set in this tool that Lightroom doesn't have yet.
  const pending = getFlags(photos.map((p) => p.global));
  const flagWork = photos
    .filter((p) => pending[p.global] !== undefined && pending[p.global] !== Number(p.pick ?? 0))
    .map((p) => ({ image: p.id, global: p.global, from: Number(p.pick ?? 0), to: pending[p.global]! }));
  // Rejected photos get their keywords too (Filip): a reject is still that species.

  const has = tagsOf(db, photos.map((p) => p.id));

  const bySpecies = new Map<string, Photo[]>();
  const skipped = new Map<string, number>();
  for (const p of photos) {
    const main = labels[p.global]?.species;
    if (!main) continue;
    // The main subject and every other species in the photo get a keyword.
    for (const label of [main, ...(labels[p.global]!.also ?? [])]) {
      if (NOT_WILDLIFE.has(label)) {
        skipped.set(label, (skipped.get(label) ?? 0) + 1);
        continue;
      }
      if (!bySpecies.has(label)) bySpecies.set(label, []);
      bySpecies.get(label)!.push(p);
    }
  }

  const species: SpeciesItem[] = [];
  const todo: Work["todo"] = [];
  for (const [label, list] of [...bySpecies.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const group = groupOf(label, birdNames, animals);
    // Its group's keyword (Birds, Mammals, …); none of its own for the rest (a slug): the animals keyword.
    const groupPath = group === undefined ? [...roots.animals, "Birds"] : group && group !== OTHER_ANIMALS ? [...roots.animals, group] : roots.animals;
    const home = find(tree, groupPath);
    // Looked for in its own group first ("Snake" → Reptiles › Snakes), then anywhere under the animals keyword.
    const existing = (home ? matchKeyword(label, below(tree, home)) : null) ?? matchKeyword(label, wildKeywords);
    const chosen = choices.parents?.[label];
    // A group (or the animals keyword itself) not in the catalog yet is created.
    const missing = home ? null : reach(tree, groupPath);
    const parent = existing
      ? null
      : chosen && tree.byId.has(chosen)
        ? tree.byId.get(chosen)!
        : missing
          ? missing.at
          : placeNew(label, below(tree, home!), home, tree.byId);
    const create = !existing && parent && missing && parent === missing.at ? missing.missing : [];
    const already = existing ? list.filter((p) => has.get(p.id)?.has(existing.id)).length : 0;
    species.push({ label, photos: list.length, keyword: existing ? ref(existing) : null, parent: parent ? ref(parent) : null, ...(create.length ? { create } : {}), already });
    todo.push({
      label,
      keywordId: existing?.id ?? null,
      parentId: parent?.id ?? null,
      create,
      images: list.filter((p) => !existing || !has.get(p.id)?.has(existing.id)).map((p) => p.id),
    });
  }

  // Places: per day folder, the WHERE keyword its photos already use most,
  // else the one named like its region, unless a choice says otherwise.
  // Each photo once, even with several species on it.
  const labelled = [...new Map([...bySpecies.values()].flat().map((p) => [p.id, p])).values()];
  const byTrip = new Map<string, Photo[]>();
  for (const p of labelled) {
    const t = tripFolder(p.folder);
    if (!byTrip.has(t)) byTrip.set(t, []);
    byTrip.get(t)!.push(p);
  }
  const places: PlaceItem[] = [];
  const placeWork: Work["places"] = [];
  for (const [trip, list] of [...byTrip.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    let keyword: Keyword | null = null;
    let source: PlaceItem["source"] = "none";
    const chosen = choices.places?.[trip];
    if (chosen !== undefined) {
      keyword = chosen ? (tree.byId.get(chosen) ?? null) : null;
      source = "chosen";
    } else {
      const counts = new Map<number, number>();
      for (const tags of tagsOf(db, listPhotosUnder(catalog, trip).map((p) => p.id)).values()) {
        for (const tag of tags) if (whereIds.has(tag)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
      const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || tree.byId.get(b[0])!.path.length - tree.byId.get(a[0])!.path.length)[0];
      if (best) {
        keyword = tree.byId.get(best[0])!;
        source = "folder";
      } else {
        const region = folderRegion(trip)?.region ?? null;
        const regionName = region ? (getRegion(region.id)?.name ?? region.name).split(",")[0]!.trim() : "";
        const byName = regionName ? matchKeyword(regionName, whereKeywords) : null;
        if (byName) {
          keyword = byName;
          source = "region";
        }
      }
    }
    const already = keyword ? list.filter((p) => has.get(p.id)?.has(keyword!.id)).length : 0;
    places.push({ folder: trip, photos: list.length, keyword: keyword ? ref(keyword) : null, source, already });
    if (keyword) placeWork.push({ keywordId: keyword.id, images: list.filter((p) => !has.get(p.id)?.has(keyword!.id)).map((p) => p.id) });
  }

  // Names photos were relabelled away from: their species keyword comes off, unless the photo
  // is (again) labelled with it. Only those: keywords you added in Lightroom are never touched.
  const removals: Work["removals"] = [];
  const settled: Work["settled"] = [];
  const removes = new Map<number, { label: string; keyword: Keyword; photos: number }>();
  const byGlobal = new Map(photos.map((p) => [p.global, p]));
  for (const [global, names] of replacedNames(photos.map((p) => p.global))) {
    const p = byGlobal.get(global)!;
    const now = [labels[global]?.species, ...(labels[global]?.also ?? [])].filter(Boolean).map((n) => keyName(n!));
    for (const name of names) {
      const keyword = now.includes(keyName(name)) ? null : matchKeyword(name, wildKeywords.filter((k) => !tree.children.has(k.id)));
      if (!keyword || !has.get(p.id)?.has(keyword.id)) {
        settled.push({ photo: global, name });
        continue;
      }
      removals.push({ image: p.id, tag: keyword.id, global, name });
      const r = removes.get(keyword.id) ?? { label: name, keyword, photos: 0 };
      r.photos++;
      removes.set(keyword.id, r);
    }
  }

  const adds = todo.reduce((t, s) => t + s.images.length, 0) + placeWork.reduce((t, p) => t + p.images.length, 0);
  return {
    plan: {
      catalog,
      lightroomOpen: isLightroomOpen(catalog),
      dbVersion: version,
      photos: labelled.length,
      species,
      places,
      skipped: [...skipped.entries()].map(([label, n]) => ({ label, photos: n })),
      flags: {
        picks: flagWork.filter((f) => f.to === 1).length,
        rejects: flagWork.filter((f) => f.to === -1).length,
        clears: flagWork.filter((f) => f.to === 0).length,
      },
      removes: [...removes.values()].map((r) => ({ label: r.label, keyword: ref(r.keyword), photos: r.photos })),
      adds,
      creates: species.filter((s) => !s.keyword).length + new Set(todo.flatMap((t) => t.create.map((_, i) => `${t.parentId}/${t.create.slice(0, i + 1).join("/")}`))).size,
    },
    todo,
    places: placeWork,
    flags: flagWork,
    removals,
    settled,
  };
}

/** Each photo's current keywords (Adobe_images.id_local → keyword ids). */
function tagsOf(db: DatabaseSync, ids: number[]): Map<number, Set<number>> {
  const has = new Map<number, Set<number>>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = db
      .prepare(`SELECT image, tag FROM AgLibraryKeywordImage WHERE image IN (${chunk.map(() => "?").join(",")})`)
      .all(...chunk) as { image: number; tag: number }[];
    for (const r of rows) {
      if (!has.has(r.image)) has.set(r.image, new Set());
      has.get(r.image)!.add(r.tag);
    }
  }
  return has;
}

export function planKeywords(catalog: string, paths: string[], choices: KeywordChoices = {}): KeywordPlan {
  const db = new DatabaseSync(catalog, { readOnly: true });
  try {
    return build(db, catalog, paths, choices).plan;
  } finally {
    db.close();
  }
}

/** Every keyword under the animals keyword and under the places keyword, for the pickers. */
export function keywordChoices(catalog: string): { wildlife: KeywordRef[]; where: KeywordRef[]; roots: KeywordRoots } {
  const db = new DatabaseSync(catalog, { readOnly: true });
  try {
    const tree = readKeywordTree(db);
    const order = (list: Keyword[]) => list.sort((a, b) => a.path.join("\u0000").localeCompare(b.path.join("\u0000"))).map(ref);
    const roots = keywordRoots(tree);
    const wildlife = find(tree, roots.animals);
    const where = roots.places.length ? find(tree, roots.places) : null;
    return {
      roots,
      wildlife: order([...(wildlife ? [wildlife] : []), ...below(tree, wildlife)]),
      where: order(below(tree, where)),
    };
  } finally {
    db.close();
  }
}

// ---------- applying ----------

export const BACKUP_DIR = "Lightroom Wildlife Manager Backups";

export interface WriteProgress {
  step: "plan" | "backup" | "write" | "done";
  done: number;
  total: number;
}

export interface WriteRecord {
  version: 1;
  at: string;
  catalog: string;
  backup: string;
  /** Keywords created: removed again by undo if nothing else uses them. */
  createdKeywords: { id: number; name: string; parent: number }[];
  /** AgLibraryKeywordImage rows added: removed by undo. */
  keywordImages: number[];
  /** Pick/reject flags changed (Adobe_images.pick): put back by undo. */
  flags?: { image: number; from: number; to: number }[];
  /** AgLibraryKeywordImage rows taken off (old species keywords): put back by undo. */
  removedKeywordImages?: { id: number; image: number; tag: number }[];
  undoneAt?: string;
}

/** Where write records go: one JSON file per apply. */
export function recordsDir(): string {
  return path.join(configDir(), "keyword writes");
}

export function writeDurable(file: string, text: string): void {
  const fd = fs.openSync(file, "wx");
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Lightroom stores dates as seconds since 2001-01-01. */
const cocoaNow = () => Date.now() / 1000 - 978307200;

export function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function guard(catalog: string, db: DatabaseSync): void {
  if (isLightroomOpen(catalog)) throw new Error("Lightroom has this catalog open. Quit Lightroom, then write the keywords.");
  const version = String((db.prepare("SELECT value FROM Adobe_variablesTable WHERE name = 'Adobe_DBVersion'").get() as { value: unknown } | undefined)?.value ?? "");
  if (!KNOWN_DB_VERSIONS.includes(version)) {
    throw new Error(`This catalog is version ${version || "unknown"}; keywords are only written to version ${KNOWN_DB_VERSIONS.join(", ")}, the one checked.`);
  }
}

/**
 * Writes the plan, all or nothing:
 *
 * 1. Refuses while Lightroom has the catalog open, or for a catalog version
 *    not checked.
 * 2. Re-plans from the catalog as it is now.
 * 3. Allocates every new row's id from Adobe_entityIDCounter and saves the
 *    record (those ids, and the backup's name) before changing anything.
 * 4. Backs the catalog up with SQLite's backup, which includes the WAL.
 * 5. In one exclusive transaction: checks the counter hasn't moved, creates
 *    the new keywords, adds the photo rows, advances the counter.
 */
/** Lets the server answer progress polls in between: without it the page shows nothing until the write is over. */
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function writeKeywords(
  catalog: string,
  paths: string[],
  choices: KeywordChoices,
  progress: (p: WriteProgress) => void = () => {},
  options: { backupDir?: string } = {},
): Promise<{ record: WriteRecord; file: string; plan: KeywordPlan }> {
  const db = new DatabaseSync(catalog);
  try {
    guard(catalog, db);
    progress({ step: "plan", done: 0, total: 1 });
    await breathe();
    const work = build(db, catalog, paths, choices);
    if (work.plan.adds === 0 && work.plan.creates === 0 && work.flags.length === 0 && work.removals.length === 0) {
      clearReplaced(work.settled);
      throw new Error("Every labelled photo already has its keywords and flags. Nothing to write.");
    }
    // The rows to take off, with their ids, so undo can put them back as they were.
    const findLink = db.prepare("SELECT id_local AS id FROM AgLibraryKeywordImage WHERE image = ? AND tag = ?");
    const removed = work.removals.flatMap((r) => (findLink.all(r.image, r.tag) as { id: number }[]).map((x) => ({ id: x.id, image: r.image, tag: r.tag })));
    const missingParent = work.todo.find((t) => t.keywordId == null && t.parentId == null);
    if (missingParent) throw new Error(`Choose where the new keyword "${missingParent.label}" goes.`);

    const counterRow = db.prepare("SELECT value FROM Adobe_variablesTable WHERE name = 'Adobe_entityIDCounter'").get() as { value: number } | undefined;
    if (!counterRow) throw new Error("The catalog has no id counter; nothing was written.");
    const start = Number(counterRow.value);
    let next = start;
    const tree = readKeywordTree(db);

    const created: (WriteRecord["createdKeywords"][number] & { genealogy: string })[] = [];
    const rows: { id: number; image: number; tag: number }[] = [];
    // Keywords made in this write, by parent id and name: a new group is made once for all its species.
    const made = new Map<string, { id: number; genealogy: string }>();
    const make = (name: string, parent: { id: number; genealogy: string }) => {
      const key = `${parent.id}/${name.toLowerCase()}`;
      if (!made.has(key)) {
        const id = ++next;
        const genealogy = `${parent.genealogy}/${String(id).length}${id}`;
        created.push({ id, name, parent: parent.id, genealogy });
        made.set(key, { id, genealogy });
      }
      return made.get(key)!;
    };
    for (const t of work.todo) {
      let tag = t.keywordId;
      if (tag == null) {
        let parent: { id: number; genealogy: string } = tree.byId.get(t.parentId!)!;
        for (const name of t.create) parent = make(name, parent);
        tag = make(t.label, parent).id;
      }
      for (const image of t.images) rows.push({ id: ++next, image, tag });
    }
    for (const p of work.places) for (const image of p.images) rows.push({ id: ++next, image, tag: p.keywordId });

    // The record first: what will be added, and where the backup goes.
    const dir = options.backupDir ?? path.join(path.dirname(catalog), BACKUP_DIR);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(recordsDir(), { recursive: true });
    const base = path.basename(catalog, ".lrcat");
    let runStamp = stamp();
    // Neither the backup nor the record may have the name already (two writes in one second).
    const taken = (s: string) => fs.existsSync(path.join(dir, `${base} ${s}.lrcat`)) || fs.existsSync(path.join(recordsDir(), `${s} keywords.json`));
    for (let n = 2; taken(runStamp); n++) runStamp = `${stamp()} (${n})`;
    const backupFile = path.join(dir, `${base} ${runStamp}.lrcat`);
    const record: WriteRecord = {
      version: 1,
      at: new Date().toISOString(),
      catalog,
      backup: backupFile,
      createdKeywords: created.map(({ id, name, parent }) => ({ id, name, parent })),
      keywordImages: rows.map((r) => r.id),
      flags: work.flags.map(({ image, from, to }) => ({ image, from, to })),
      removedKeywordImages: removed,
    };
    const file = path.join(recordsDir(), `${runStamp} keywords.json`);
    try {
      writeDurable(file, `${JSON.stringify(record, null, 2)}\n`);
    } catch (err) {
      throw new Error(`Couldn't save the record of this write, so nothing was changed. ${err instanceof Error ? err.message : String(err)}`);
    }

    progress({ step: "backup", done: 0, total: 1 });
    await backup(db, backupFile, {
      rate: 2000,
      progress: ({ totalPages, remainingPages }) => progress({ step: "backup", done: totalPages - remainingPages, total: totalPages }),
    });

    try {
      db.exec("BEGIN EXCLUSIVE");
    } catch {
      throw new Error("Something else is using the catalog. Is Lightroom still running? Nothing was written.");
    }
    try {
      const now = db.prepare("SELECT value FROM Adobe_variablesTable WHERE name = 'Adobe_entityIDCounter'").get() as { value: number };
      if (Number(now.value) !== start) throw new Error("The catalog changed while the backup ran. Nothing was written; try again.");
      if (isLightroomOpen(catalog)) throw new Error("Lightroom opened the catalog. Nothing was written.");
      const at = cocoaNow();
      const addKeyword = db.prepare(
        `INSERT INTO AgLibraryKeyword (id_local, id_global, dateCreated, genealogy, imageCountCache, includeOnExport, includeParents, includeSynonyms, keywordType, lastApplied, lc_name, name, parent)
         VALUES (?, ?, ?, ?, NULL, 1, 1, 1, NULL, ?, ?, ?, ?)`,
      );
      for (const k of created) addKeyword.run(k.id, crypto.randomUUID().toUpperCase(), at, k.genealogy, at, k.name.toLowerCase(), k.name, k.parent);
      const addImage = db.prepare("INSERT INTO AgLibraryKeywordImage (id_local, image, tag) VALUES (?, ?, ?)");
      for (const [i, r] of rows.entries()) {
        addImage.run(r.id, r.image, r.tag);
        if (i % 500 === 0) {
          progress({ step: "write", done: i, total: rows.length });
          await breathe();
        }
      }
      const used = [...new Set(rows.map((r) => r.tag))];
      const touch = db.prepare("UPDATE AgLibraryKeyword SET lastApplied = ? WHERE id_local = ?");
      for (const id of used) touch.run(at, id);
      const flag = db.prepare("UPDATE Adobe_images SET pick = ? WHERE id_local = ?");
      for (const f of work.flags) flag.run(f.to, f.image);
      const unlink = db.prepare("DELETE FROM AgLibraryKeywordImage WHERE id_local = ?");
      for (const r of removed) unlink.run(r.id);
      db.prepare("UPDATE Adobe_variablesTable SET value = ? WHERE name = 'Adobe_entityIDCounter'").run(next);
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // nothing to roll back
      }
      throw err;
    }
    // Lightroom has them now: nothing left to write.
    setFlags(work.flags.map((f) => f.global), null);
    clearReplaced([...work.settled, ...work.removals.map((r) => ({ photo: r.global, name: r.name }))]);
    progress({ step: "done", done: rows.length, total: rows.length });
    return { record, file, plan: work.plan };
  } finally {
    db.close();
  }
}

/** Past writes, newest first. */
export function listWrites(): { file: string; record: WriteRecord }[] {
  const dir = recordsDir();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(" keywords.json"))
    .sort()
    .reverse()
    .map((f) => ({ file: path.join(dir, f), record: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as WriteRecord }));
}

/**
 * Takes a write back out, with Lightroom closed: removes the photo rows it
 * added, and the keywords it created if nothing else uses them now.
 */
export function undoWrite(file: string): { removed: number; keywords: number } {
  const record = JSON.parse(fs.readFileSync(file, "utf8")) as WriteRecord;
  if (record.undoneAt) throw new Error("That write has already been undone.");
  const db = new DatabaseSync(record.catalog);
  let removed = 0;
  let keywords = 0;
  try {
    guard(record.catalog, db);
    db.exec("BEGIN EXCLUSIVE");
    try {
      const del = db.prepare("DELETE FROM AgLibraryKeywordImage WHERE id_local = ?");
      for (const id of record.keywordImages) removed += Number(del.run(id).changes);
      const inUse = db.prepare("SELECT 1 FROM AgLibraryKeywordImage WHERE tag = ? LIMIT 1");
      const hasChildren = db.prepare("SELECT 1 FROM AgLibraryKeyword WHERE parent = ? LIMIT 1");
      const delKeyword = db.prepare("DELETE FROM AgLibraryKeyword WHERE id_local = ?");
      // Newest first: a species before the group made for it.
      for (const k of [...record.createdKeywords].reverse()) {
        if (inUse.get(k.id) || hasChildren.get(k.id)) continue;
        keywords += Number(delKeyword.run(k.id).changes);
      }
      // Old species keywords taken off go back on (unless the photo has it again already).
      const relink = db.prepare("INSERT OR IGNORE INTO AgLibraryKeywordImage (id_local, image, tag) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM AgLibraryKeywordImage WHERE image = ? AND tag = ?)");
      for (const r of record.removedKeywordImages ?? []) removed += Number(relink.run(r.id, r.image, r.tag, r.image, r.tag).changes);
      // Flags go back to what they were, unless changed in Lightroom since.
      const unflag = db.prepare("UPDATE Adobe_images SET pick = ? WHERE id_local = ? AND pick = ?");
      for (const f of record.flags ?? []) removed += Number(unflag.run(f.from, f.image, f.to).changes);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  } finally {
    db.close();
  }
  record.undoneAt = new Date().toISOString();
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return { removed, keywords };
}
