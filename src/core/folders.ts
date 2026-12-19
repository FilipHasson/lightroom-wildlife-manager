/**
 * Species folders: which folders to rename and which photos to move so each
 * species sits in a folder named for it, inside its day folder. This only
 * plans: nothing here touches the disk or the catalog.
 *
 * The rules (Filip's, see CLAUDE.md):
 * - A species name goes on the highest folder whose labelled photos are all
 *   one species. Folders inside it keep their names.
 * - A folder already named for its species is left alone. One named for a
 *   group or another species ("Bears", "Mallards" holding wigeons) is
 *   renamed; one with a name of its own ("FemaleBear") moves, name and all,
 *   into a folder for its species: Bears/FemaleBear → Brown Bear/FemaleBear.
 * - Labelled photos loose in the day folder, or in a folder holding several
 *   species, move to <day folder>/<Species>/: the species' folder there if it
 *   has one, else a new one.
 * - Each photo follows its main species, rejected or not (Filip: rejects go
 *   with their species). Unlabelled and Not wildlife photos stay where they are.
 * - Labelled photos always move (Filip). A folder that still has unlabelled
 *   photos never moves whole, since they'd go with it: its labelled photos
 *   move one by one and the unlabelled ones stay.
 * - A group label ("Bear", "Squirrel") gets a folder named for the group.
 * - A stack moves only whole; ones that can't are listed in the plan.
 */
import { withCatalog, listPhotosUnder } from "./catalog.ts";
import { readNames, sameSpecies, segmentEvidence } from "./evidence.ts";
import type { Names } from "./evidence.ts";
import { GROUP_LABELS, keyName, tripFolder } from "./keywords.ts";
import { getFlags, getLabels, holdsNoWildlife } from "./labels.ts";

export interface FolderPhoto {
  id: number;
  /** Its folder, with a trailing slash. */
  folder: string;
  /** The main species it's labelled; null for photos that stay where they are. */
  species: string | null;
  /** Not labelled yet (as against Not wildlife or rejected): it stays, and its folder can't move whole. */
  unlabelled?: boolean;
  /** File name, to list stacks that can't move. */
  name?: string;
  /** The Lightroom stack it's in, if any: a stack moves only whole, when all of it is one species. */
  stack?: number;
}

export interface FolderPlan {
  /** Folders renamed for their species. */
  renames: { from: string; to: string; species: string; photos: number }[];
  /** Folders with a name of their own, moved (name and all) into their species' folder. */
  nests: { folder: string; into: string; species: string; photos: number }[];
  /** Folders made new. */
  creates: { folder: string; species: string }[];
  /** Photos moved into a species folder, grouped by where from and to. */
  moves: { from: string; to: string; species: string; photos: number; ids: number[] }[];
  /** Folders left with no photos of their own (not deleted). */
  emptied: string[];
  /** Labelled photos outside a year/day folder, which aren't sorted. */
  unsorted: number;
  /** Unused now (Filip: labelled photos always move); kept empty for older pages. */
  waiting: { folder: string; unlabelled: number }[];
  /** Stacks that can't move, because their photos aren't all one species (or some aren't labelled). */
  stuckStacks: { folder: string; photos: string[] }[];
  /** Labelled photos in a stack that can't move whole (its photos aren't all one species), which stay where they are: a stack lives in one folder. */
  stacked: number;
}

/** What a folder name says: a species, a group, or nothing. */
export type Says = (segment: string) => { kind: "species" | "group"; name: string } | null;

const lastSegment = (folder: string) => folder.replace(/\/$/, "").split("/").pop()!;
const parentOf = (folder: string) => folder.replace(/[^/]+\/$/, "");
/** A species as a folder name: no characters Windows refuses. */
export const folderSafe = (species: string) => species.replace(/[<>:"/\\|?*]/g, "").replace(/\s+/g, " ").trim();
const lower = (s: string) => s.toLowerCase();

/** Whether a folder's name already names this species ("Mallards" for Mallard, "3-7-2024-red-tailed-hawk"). */
export function namedFor(segment: string, species: string, says: Says): boolean {
  const ev = says(segment);
  if (ev?.kind === "species" && sameSpecies(ev.name, species)) return true;
  // The whole species name, not just its last word: "Bears" doesn't name Brown Bear.
  const k = ` ${keyName(segment.replace(/[-_]+/g, " "))} `;
  return k.includes(` ${keyName(species)} `);
}

/** The plan for the given photos: every photo of each day folder touched, so a folder is judged by all it holds. */
export function planFolders(photos: FolderPhoto[], says: Says, within: string[] = []): FolderPlan {
  const plan: FolderPlan = { renames: [], nests: [], creates: [], moves: [], emptied: [], unsorted: 0, waiting: [], stacked: 0, stuckStacks: [] };
  const inside = (folder: string) => !within.length || within.some((w) => lower(folder).startsWith(lower(w)));
  const byTrip = new Map<string, FolderPhoto[]>();
  for (const p of photos) {
    const trip = tripFolder(p.folder);
    // Only below a day folder in a year: A:/DSLR Photos/2024/3-29-2024-high-park/.
    if (!/\/\d{4}\/[^/]+\/$/.test(trip)) {
      if (p.species) plan.unsorted++;
      continue;
    }
    if (!byTrip.has(trip)) byTrip.set(trip, []);
    byTrip.get(trip)!.push(p);
  }
  for (const [trip, list] of [...byTrip].sort((a, b) => a[0].localeCompare(b[0]))) planTrip(trip, list, says, plan, inside);
  return plan;
}

function planTrip(trip: string, photos: FolderPhoto[], says: Says, plan: FolderPlan, inside: (folder: string) => boolean): void {
  // Every folder from the day folder down, and the species under each.
  const species = new Map<string, Set<string>>();
  const count = new Map<string, number>();
  const unlabelled = new Map<string, number>();
  const folders = new Set<string>([trip]);
  for (const p of photos) {
    for (let f = p.folder; f.length >= trip.length; f = parentOf(f)) {
      folders.add(f);
      if (!species.has(f)) species.set(f, new Set());
      if (p.species) species.get(f)!.add(p.species);
      count.set(f, (count.get(f) ?? 0) + 1);
      if (p.unlabelled && f !== trip) unlabelled.set(f, (unlabelled.get(f) ?? 0) + 1);
      if (f === trip) break;
    }
  }
  const only = (f: string) => {
    const s = species.get(f);
    return s && s.size === 1 ? [...s][0]! : null;
  };
  // A day folder of one species already named for it ("3-7-2024-red-tailed-hawk") stays as it is.
  const tripOnly = only(trip);
  if (tripOnly && namedFor(lastSegment(trip), tripOnly, says)) return;

  // Children of each folder by lower-cased name, as they will be after the plan.
  const children = new Map<string, Map<string, string>>();
  const childOf = (parent: string) => {
    if (!children.has(parent)) children.set(parent, new Map());
    return children.get(parent)!;
  };
  for (const f of folders) if (f !== trip) childOf(parentOf(f)).set(lower(lastSegment(f)), f);
  /** The folder for a species directly in `parent`, made if there's none. */
  const speciesFolder = (parent: string, name: string, made = true): string | null => {
    const kids = childOf(parent);
    const safe = folderSafe(name);
    const same = kids.get(lower(safe)) ?? [...kids.entries()].find(([seg]) => namedFor(seg, name, says))?.[1];
    if (same) return same;
    if (!made) return null;
    const folder = `${parent}${safe}/`;
    kids.set(lower(safe), folder);
    if (inside(folder)) plan.creates.push({ folder, species: name });
    return folder;
  };

  // The highest one-species folders, shallowest first so a parent's choice comes before its children's.
  const sorted = [...folders].filter((f) => f !== trip).sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  const top = new Map<string, string>();
  const covered = (f: string) => {
    for (let g = f; g.length > trip.length; g = parentOf(g)) if (top.has(g)) return true;
    return false;
  };
  /** In a folder (or inside one) of its species alone, named for it: nothing to do for it. */
  const settled = (p: FolderPhoto) => {
    for (let g = p.folder; g.length > trip.length; g = parentOf(g)) if (only(g) === p.species && namedFor(lastSegment(g), p.species!, says)) return true;
    return false;
  };
  // A folder with unlabelled photos in it never moves whole (they'd go with it); its labelled photos move one by one.
  const waits = (f: string) => unlabelled.has(f);
  void settled;
  /** A folder that is just the species' name ("Mallard", "Mallards"), not one that only mentions it ("4-two-coyotes"). */
  const isSpeciesFolder = (seg: string, s: string) => {
    const ev = says(seg);
    return lower(seg) === lower(folderSafe(s)) || (ev?.kind === "species" && sameSpecies(ev.name, s));
  };
  /** A folder named for its species nearest above `f` (below the day folder). */
  const namedAbove = (f: string, s: string) => {
    for (let g = parentOf(f); g.length > trip.length; g = parentOf(g)) if (namedFor(lastSegment(g), s, says)) return g;
    return null;
  };
  /** Takes away a folder level: what's inside `f` (folders and loose photos) goes into `into`; `f` is left empty. */
  const unwrap = (f: string, into: string, s: string) => {
    const kids = childOf(into);
    for (const c of [...childOf(f).values()]) {
      const name = lower(lastSegment(c));
      // Never onto a folder already there: that one stays where it is.
      if (kids.has(name)) continue;
      kids.set(name, `${into}${lastSegment(c)}/`);
      if (inside(c)) plan.nests.push({ folder: c, into, species: s, photos: count.get(c) ?? 0 });
    }
    const loose = photos.filter((p) => p.folder === f && p.species === s);
    if (loose.length && inside(f)) plan.moves.push({ from: f, to: into, species: s, photos: loose.length, ids: loose.map((p) => p.id) });
  };
  for (const f of sorted) {
    const s = only(f);
    if (!s || covered(f) || waits(f)) continue;
    top.set(f, s);
    const seg = lastSegment(f);
    const parent = parentOf(f);
    if (parent !== trip) {
      // Inside a folder that holds other species too: it belongs in the day folder's folder for its species.
      const above = namedAbove(f, s);
      if (isSpeciesFolder(seg, s)) {
        if (above) unwrap(f, parent, s); // a species folder inside one already for it: a level too many
        else {
          const home = speciesFolder(trip, s, false);
          if (home) unwrap(f, home, s);
          else if (!childOf(trip).has(lower(seg))) {
            childOf(trip).set(lower(seg), `${trip}${seg}/`);
            if (inside(f)) plan.nests.push({ folder: f, into: trip, species: s, photos: count.get(f) ?? 0 });
          }
        }
      } else if (!above) {
        const into = speciesFolder(trip, s)!;
        if (inside(f)) plan.nests.push({ folder: f, into, species: s, photos: count.get(f) ?? 0 });
      }
      continue;
    }
    if (namedFor(seg, s, says)) {
      // A day folder's species folder holding another folder for the same species: a level too many.
      for (const g of sorted) {
        if (g === f || !g.startsWith(f) || only(g) !== s || !isSpeciesFolder(lastSegment(g), s) || waits(g)) continue;
        if (namedAbove(g, s) !== f) continue; // only the highest one; the ones below come after
        unwrap(g, parentOf(g), s);
      }
      continue;
    }
    const kids = childOf(parent);
    const safe = folderSafe(s);
    const taken = kids.get(lower(safe));
    if (!taken && says(seg)) {
      // Named for a group or another species: renamed.
      kids.delete(lower(seg));
      const to = `${parent}${safe}/`;
      kids.set(lower(safe), to);
      if (inside(f)) plan.renames.push({ from: f, to, species: s, photos: count.get(f) ?? 0 });
    } else {
      // A name of its own: kept, inside the species' folder.
      const into = taken ?? speciesFolder(parent, s)!;
      if (inside(f)) plan.nests.push({ folder: f, into, species: s, photos: count.get(f) ?? 0 });
    }
  }

  // Loose photos, and photos in folders holding several species, move to the day folder's species folder.
  const moves = new Map<string, FolderPlan["moves"][number]>();
  const moved = new Map<string, number>();
  // A stack moves whole or not at all: every photo in it the same species, in the same folder.
  const stacks = new Map<number, FolderPhoto[]>();
  for (const p of photos) if (p.stack !== undefined) stacks.set(p.stack, [...(stacks.get(p.stack) ?? []), p]);
  const wholeStack = (p: FolderPhoto) => stacks.get(p.stack!)!.every((q) => q.species === p.species && q.folder === p.folder);
  const underOwn = (p: FolderPhoto) => {
    for (let g = p.folder; g.length > trip.length; g = parentOf(g)) if (namedFor(lastSegment(g), p.species!, says)) return true;
    return false;
  };
  const stuck = new Set<number>();
  for (const p of photos) {
    if (!p.species || covered(p.folder) || !inside(p.folder)) continue;
    // Already somewhere under a folder named for its species (one that also holds unlabelled photos): home.
    if (underOwn(p)) continue;
    if (p.stack !== undefined && !wholeStack(p)) {
      plan.stacked++;
      stuck.add(p.stack);
      continue;
    }
    const to = speciesFolder(trip, p.species)!;
    // A mixed folder named for one of its species: that species is already home (the others move out).
    if (lower(to) === lower(p.folder)) continue;
    const key = `${p.folder}\u0000${to}`;
    if (!moves.has(key)) moves.set(key, { from: p.folder, to, species: p.species, photos: 0, ids: [] });
    moves.get(key)!.photos++;
    moves.get(key)!.ids.push(p.id);
    moved.set(p.folder, (moved.get(p.folder) ?? 0) + 1);
  }
  plan.moves.push(...[...moves.values()].sort((a, b) => a.from.localeCompare(b.from) || b.photos - a.photos));
  for (const n of stuck) {
    const list = stacks.get(n)!;
    plan.stuckStacks.push({ folder: list[0]!.folder, photos: list.map((q) => q.name ?? String(q.id)) });
  }
  const own = new Map<string, number>();
  for (const p of photos) own.set(p.folder, (own.get(p.folder) ?? 0) + 1);
  for (const [folder, n] of moved) if (n === own.get(folder) && folder !== trip) plan.emptied.push(folder);
}

/** The plan for what's open, read from the catalog (read-only) and the app's labels. */
export function planCatalogFolders(catalog: string, paths: string[]): FolderPlan {
  const names: Names = withCatalog(catalog, (db) => readNames(db));
  const says: Says = (segment) => segmentEvidence(segment, names);
  // Whole day folders, even when only part of one is open.
  const trips = new Set<string>();
  const shown = paths.flatMap((p) => listPhotosUnder(catalog, p));
  for (const p of shown) trips.add(tripFolder(p.folder));
  const seen = new Set<number>();
  const all = [...shown];
  for (const p of shown) seen.add(p.id);
  for (const t of trips) {
    if (paths.some((p) => lower(t).startsWith(lower(p)))) continue;
    for (const p of listPhotosUnder(catalog, t)) if (!seen.has(p.id) && seen.add(p.id)) all.push(p);
  }
  const stackOf = withCatalog(catalog, (db) => {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'AgLibraryFolderStackImage'").get();
    return new Map(has ? (db.prepare("SELECT image, stack FROM AgLibraryFolderStackImage").all() as { image: number; stack: number }[]).map((r) => [r.image, r.stack]) : []);
  });
  const labels = getLabels(all.map((p) => p.global));
  const flags = getFlags(all.map((p) => p.global));
  const photos: FolderPhoto[] = all.map((p) => {
    const main = labels[p.global]?.species ?? null;
    const rejected = (flags[p.global] ?? Number(p.pick ?? 0)) === -1;
    // Rejected photos follow their species too; only their keywords are left out.
    // Group labels ("Bear", "Squirrel") get a folder of their own, named for the group.
    const wild = main && !holdsNoWildlife(main) && main !== "Not an animal";
    return { id: p.id, folder: p.folder, species: wild ? main : null, unlabelled: !main && !rejected, stack: stackOf.get(p.id), name: p.name };
  });
  return planFolders(photos, says, paths);
}
