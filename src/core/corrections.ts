/**
 * Corrections: your iNaturalist observations whose identification now differs from how you
 * labelled the photo (someone disagreed, and the observation moved to another species or up to
 * a genus). Only an observation with a photo's LWM ID in its notes counts: matching by time
 * was tried and paired beavers with ducks (some labelled frame is nearly always within a minute
 * or two, and the photo uploaded may not be in this catalog at all), so it is never done here.
 * Accepting iNaturalist's name relabels the photo's burst; the labels then
 * drive keywords and species folders as usual, and the old species keyword is taken off at the
 * next keyword write (replaced_labels). Nothing here writes the catalog.
 */
import { listPhotosUnder } from "./catalog.ts";
import type { Photo } from "./catalog.ts";
import { groupBursts } from "./bursts.ts";
import { sameSpecies } from "./evidence.ts";
import { keyName } from "./keywords.ts";
import {
  addReplaced,
  allObservations,
  burstJoins,
  getLabels,
  keepObservation,
  keptObservations,
  NO_ANIMAL,
  scientificNames,
  setLabels,
  speciesNames,
} from "./labels.ts";
import type { Label } from "./labels.ts";
import { lwmId, lwmNote } from "./lwm-id.ts";

// iNaturalist's ranks at or below a species; a hybrid (Greylag × Swan Goose) is one too.
const SPECIES_RANKS = new Set(["species", "subspecies", "variety", "form", "hybrid", "infrahybrid"]);

/**
 * The same name, give or take spelling ("Longjawed Orb Weavers", "Long-jawed Orbweavers"), but
 * not just the end of it: "Swan Goose" isn't "Domestic Greylag × Domestic Swan Goose", and
 * "Glaucous Gull" isn't the genus "Gull".
 */
function sameName(a: string, b: string): boolean {
  return sameSpecies(a, b) && keyName(a).split(" ").length === keyName(b).split(" ").length;
}

const isHybrid = (o: { taxon: string; rank: string }) => o.rank.includes("hybrid") || o.taxon.includes("×");

export interface Correction {
  observation: { id: number; user: string; taxon: string; common: string; rank: string; quality: string; day: string | null };
  /** The name accepting would label the photos (your own name for the species, if you have one). */
  name: string;
  /** "species": another species. "broader": only a genus or above, which doesn't contain yours. "within": a genus or above that does. */
  kind: "species" | "broader" | "within";
  /** lwm: the photo's LWM ID note, to paste into the observation's notes. */
  photo: { id: number; global: string; name: string; folder: string; rotate: number; captureTime: string | null; lwm: string };
  /** Your label on it. */
  label: { species: string; also: string[] };
  /** The photo's burst frames that have the same label: what accepting relabels. */
  burst: string[];
}

/** Is this observation's taxon the same as a name you labelled? */
function agrees(name: string, o: { taxon: string; common: string; rank: string }, sci: Map<string, string>): boolean {
  const s = sci.get(name.toLowerCase());
  // A hybrid only agrees with the hybrid itself, never with one of its parents.
  if (isHybrid(o)) return (!!o.common && sameName(name, o.common)) || s === o.taxon;
  if (o.common && sameSpecies(name, o.common)) return true;
  return !!s && (s === o.taxon || s.startsWith(`${o.taxon} `) || o.taxon.startsWith(`${s} `));
}

/** withoutId: observations with no LWM ID of a photo here, which can't be checked. */
export function findCorrections(catalog: string, gapSeconds: number, photos: Photo[] = listPhotosUnder(catalog, "")): { corrections: Correction[]; kept: number; withoutId: number } {
  const observations = allObservations();
  if (!observations.length) return { corrections: [], kept: 0, withoutId: 0 };
  const sci = scientificNames();
  const mine = speciesNames();
  const kept = keptObservations();
  const byLwm = new Map(photos.map((p) => [lwmId(p.global), p]));

  // Matched photos first, so labels are read in one go.
  const matches: { o: (typeof observations)[number]; p: Photo }[] = [];
  let keptCount = 0;
  let withoutId = 0;
  for (const o of observations) {
    if (kept.get(o.id) === o.taxon) {
      keptCount++;
      continue;
    }
    const named = (o.lwm ?? []).map((id) => byLwm.get(id)).filter((p): p is Photo => !!p);
    if (!named.length) withoutId++;
    for (const p of named) matches.push({ o, p });
  }
  const labels = getLabels([...new Set(matches.map((m) => m.p.global))]);

  const out: Correction[] = [];
  const seen = new Set<string>();
  const atSpeciesRank = (o: { rank: string }) => SPECIES_RANKS.has(o.rank);
  // Does a label fit the observation: the same species, or inside the genus (or above) it names?
  const fits = (l: Label | undefined, o: { taxon: string; common: string; rank: string }) =>
    !!l && [l.species, ...l.also].some((n) => (atSpeciesRank(o) ? agrees(n, o, sci) : (sci.get(n.toLowerCase()) ?? "").startsWith(`${o.taxon} `)));
  for (const { o, p } of matches) {
    const label = labels[p.global];
    if (!label || label.species === NO_ANIMAL) continue;
    const names = [label.species, ...label.also];
    const atSpecies = atSpeciesRank(o);
    if (atSpecies && names.some((n) => agrees(n, o, sci))) continue;
    // A family or genus you labelled by its own name (Long-jawed Orbweavers): it agrees.
    if (!atSpecies && o.common && names.some((n) => sameName(n, o.common))) continue;
    // A genus or above: does it hold what you said? (Larus holds California Gull.)
    const within = !atSpecies && fits(label, o);
    const key = `${o.id}|${p.global}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      observation: { id: o.id, user: o.user, taxon: o.taxon, common: o.common, rank: o.rank, quality: o.quality, day: o.day },
      name: mine[o.taxon] ?? (o.common || o.taxon),
      kind: atSpecies ? "species" : within ? "within" : "broader",
      photo: { id: p.id, global: p.global, name: p.name, folder: p.folder, rotate: p.rotate, captureTime: p.captureTime, lwm: lwmNote(p.global) },
      label: { species: label.species, also: label.also },
      burst: burstOf(p, photos, gapSeconds, labels[p.global]!),
    });
  }
  // Another species first (what you can act on), then newest.
  const order = { species: 0, broader: 1, within: 2 };
  out.sort((a, b) => order[a.kind] - order[b.kind] || (b.photo.captureTime ?? "").localeCompare(a.photo.captureTime ?? ""));
  return { corrections: out, kept: keptCount, withoutId };
}

/** The frames of the photo's burst (as the Catalog page groups them) that carry the same label. */
function burstOf(photo: Photo, all: Photo[], gapSeconds: number, label: Label): string[] {
  const folder = all.filter((p) => p.folder === photo.folder).sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
  const joins = burstJoins(folder.map((p) => p.global));
  const bursts = groupBursts(
    folder.map((p) => p.time),
    gapSeconds,
    folder.map((p) => joins.has(p.global)),
  );
  const at = folder.findIndex((p) => p.global === photo.global);
  const burst = bursts.find((b) => at >= b.first && at < b.first + b.count);
  const frames = burst ? folder.slice(burst.first, burst.first + burst.count).map((p) => p.global) : [photo.global];
  const labels = getLabels(frames);
  return frames.filter((g) => labels[g]?.species === label.species);
}

/**
 * Takes iNaturalist's name for these photos: the main species becomes it (an "also" naming it
 * is dropped), and the old name is remembered so the next keyword write takes it off.
 */
export function acceptCorrection(photos: string[], name: string): number {
  const labels = getLabels(photos);
  let changed = 0;
  const byOld = new Map<string, string[]>();
  for (const g of photos) {
    const l = labels[g];
    if (!l || l.species === name) continue;
    changed += setLabels([g], name, "you", null, l.also.filter((a) => a !== name));
    byOld.set(l.species, [...(byOld.get(l.species) ?? []), g]);
  }
  for (const [old, list] of byOld) addReplaced(list, old);
  return changed;
}

/** Keep your own name against this observation, until iNaturalist's changes again. */
export const keepMine = keepObservation;
