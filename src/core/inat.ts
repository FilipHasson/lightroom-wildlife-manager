import type { RegionSpecies } from "./labels.ts";
import { readLwmIds } from "./lwm-id.ts";

/**
 * The one place this tool goes online: iNaturalist's public API, to find a
 * place and the bird species recorded there, and to read your own
 * observations so suggestions can be checked against them, and to look up
 * species names you typed (src/core/taxa.ts). Nothing about the photos or the
 * catalog is sent: only the place name typed in the search box, place ids, your
 * iNaturalist username, and those species names. Each list is downloaded once and
 * kept in labels.db.
 */

const API = "https://api.inaturalist.org/v1";
const HEADERS = { "user-agent": "lightroom-wildlife-manager (local photo tool)", accept: "application/json" };
/** The animal groups a region's list covers, by iNaturalist taxon id. Animals
 * only: plants and fungi are never suggested. */
export const GROUPS: [number, RegionSpecies["group"]][] = [
  [3, "bird"], // Aves
  [40151, "mammal"], // Mammalia
  [26036, "reptile"], // Reptilia
  [20978, "amphibian"], // Amphibia
  [47158, "insect"], // Insecta
  [47119, "arachnid"], // Arachnida
  [47178, "fish"], // Actinopterygii, ray-finned fishes
];

export interface Place {
  id: number;
  name: string;
  /** e.g. "State", "Country", "County", "Open Space" */
  type: string;
}

/** Waits before each retry; a slow or busy iNaturalist usually answers on a later try. */
const RETRY_WAITS = [2_000, 6_000];

/**
 * How long one request may take before it counts as a dead connection. Big
 * species lists can keep iNaturalist busy for minutes, so downloads wait (and
 * show the wait); only the place search, which you sit watching, gives up soon.
 */
export const DEAD_CONNECTION_MS = 5 * 60_000;
const SEARCH_MS = 30_000;

async function get(
  path: string,
  fetcher: typeof fetch,
  limitMs = SEARCH_MS,
  /** Told before each retry, so the wait can be shown. */
  onRetry: (why: string, waitMs: number) => void = () => {},
): Promise<unknown> {
  // Tests pass their own fetcher: retry, but without the waits.
  const waits = fetcher === fetch ? RETRY_WAITS : RETRY_WAITS.map(() => 0);
  for (let attempt = 0; ; attempt++) {
    let failure: string;
    try {
      // The limit covers reading the body too, so both sit inside the try.
      const res = await fetcher(`${API}${path}`, { headers: HEADERS, signal: AbortSignal.timeout(limitMs) });
      if (res.ok) return await res.json();
      // Anything but busy (429) or a server error won't change on a retry.
      if (res.status !== 429 && res.status < 500) throw new Error(`iNaturalist answered ${res.status}.`);
      failure = `iNaturalist answered ${res.status}`;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("iNaturalist answered")) throw err;
      const why = err instanceof Error ? err.message : String(err);
      const span = limitMs >= 60_000 ? `${Math.round(limitMs / 60_000)} min` : `${Math.round(limitMs / 1000)} s`;
      failure = /abort|timeout/i.test(why) ? `no answer in ${span}` : why;
    }
    if (attempt >= waits.length) throw new Error(`Couldn't reach iNaturalist after ${attempt + 1} tries: ${failure}.`);
    onRetry(failure, waits[attempt]!);
    await new Promise((r) => setTimeout(r, waits[attempt]));
  }
}

const PLACE_TYPES: Record<number, string> = {
  0: "Undefined",
  2: "Street",
  5: "Intersection",
  7: "Town",
  8: "Town",
  9: "County",
  10: "Local administrative area",
  12: "Country",
  13: "Island",
  20: "Region",
  100: "Open space",
  1000: "Continent",
};

const ADMIN_LEVELS: Record<number, string> = { 0: "Country", 10: "State", 20: "County", 30: "Town", 100: "Park" };

/** iNaturalist ends place names with a country code; "Ontario, CA" reads as California, so spell the common ones out. */
const COUNTRIES: Record<string, string> = { CA: "Canada", US: "USA", GB: "UK", MX: "Mexico", AU: "Australia", NZ: "New Zealand" };
export function spellCountry(name: string): string {
  return name.replace(/, ([A-Z]{2})$/, (whole, code: string) => (COUNTRIES[code] ? `, ${COUNTRIES[code]}` : whole));
}

export async function searchPlaces(query: string, fetcher: typeof fetch = fetch): Promise<Place[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const data = (await get(`/places/autocomplete?q=${encodeURIComponent(q)}&per_page=12`, fetcher)) as {
    results: { id: number; display_name: string; place_type?: number; admin_level?: number | null }[];
  };
  return data.results.map((p) => ({
    id: p.id,
    name: spellCountry(p.display_name),
    type: (p.admin_level != null ? ADMIN_LEVELS[p.admin_level] : undefined) ?? PLACE_TYPES[p.place_type ?? 0] ?? "Place",
  }));
}

/**
 * Every animal species (birds, mammals, reptiles, amphibians, insects, arachnids, fish) with a verifiable observation in the place. Subspecies are folded into their species. Calls
 * `progress` after each page.
 */
export async function fetchSpecies(
  placeId: number,
  progress: (done: number, total: number) => void = () => {},
  fetcher: typeof fetch = fetch,
  /** Pause between requests; iNaturalist asks for about one a second. */
  pause = 1000,
  /** Told before a page is tried again. */
  onRetry?: (why: string, waitMs: number) => void,
  /** Told before each page is asked for: which group, which of its pages (pages is a guess of 1 until its first page arrives), species so far. */
  onPage?: (now: { group: RegionSpecies["group"]; page: number; pages: number; species: number }) => void,
): Promise<RegionSpecies[]> {
  const perPage = 500;
  const found = new Map<string, RegionSpecies>();
  let done = 0;
  // Pages still to fetch per group, known after each group's first page.
  const left = new Map(GROUPS.map(([id]) => [id, 1]));
  const total = () => done + [...left.values()].reduce((t, n) => t + n, 0);
  let first = true;
  for (const [taxon, group] of GROUPS) {
    let page = 1;
    let pages = 1;
    do {
      // iNaturalist asks API users to stay around one request a second.
      if (!first) await new Promise((r) => setTimeout(r, pause));
      first = false;
      onPage?.({ group, page, pages, species: found.size });
      const data = (await get(
        `/observations/species_counts?place_id=${placeId}&taxon_id=${taxon}&verifiable=true&locale=en&per_page=${perPage}&page=${page}`,
        fetcher,
        DEAD_CONNECTION_MS,
        onRetry,
      )) as { total_results: number; results: { taxon: { name: string; rank: string; preferred_common_name?: string } }[] };
      pages = Math.min(20, Math.max(1, Math.ceil(data.total_results / perPage)));
      for (const { taxon: t } of data.results) {
        const species = t.name.split(" ").slice(0, 2).join(" ");
        if (species.split(" ").length < 2 || found.has(species)) continue;
        found.set(species, { species, common: t.preferred_common_name ?? "", group });
      }
      done++;
      left.set(taxon, pages - page);
      progress(done, total());
      page++;
    } while (page <= pages);
  }
  return [...found.values()];
}

/** One of your own iNaturalist observations: what it is, and when the photo was taken. */
export interface Taxon {
  /** Empty when only the kind of animal is known. */
  scientific: string;
  common: string;
  /** "Aves", "Insecta", "Mollusca", …; empty if iNaturalist gives none. */
  iconic: string;
}

/**
 * What iNaturalist calls a name you typed ("Banana Slug", "Stratiomys badia"): only an exact
 * match on a scientific or common name counts, so a near miss is never taken for the species.
 * Without one, if everything iNaturalist offers is the same kind of animal ("Banana Slug": only
 * slugs), that kind is still known. null when neither. Only the name is sent.
 */
export async function lookupTaxon(name: string, fetcher: typeof fetch = fetch): Promise<Taxon | null> {
  const q = name.trim();
  if (!q) return null;
  const data = (await get(`/taxa/autocomplete?q=${encodeURIComponent(q)}&per_page=10&locale=en`, fetcher)) as {
    results: { name: string; matched_term?: string; preferred_common_name?: string; iconic_taxon_name?: string | null; is_active?: boolean }[];
  };
  const same = (a?: string) => !!a && a.toLowerCase().replace(/[^a-z]/g, "") === q.toLowerCase().replace(/[^a-z]/g, "");
  const hit = data.results.find((t) => t.is_active !== false && (same(t.name) || same(t.preferred_common_name) || same(t.matched_term)));
  if (hit) return { scientific: hit.name, common: hit.preferred_common_name ?? "", iconic: hit.iconic_taxon_name ?? "" };
  const kinds = new Set(data.results.filter((t) => t.is_active !== false).map((t) => t.iconic_taxon_name ?? ""));
  const [kind] = kinds;
  return kinds.size === 1 && kind ? { scientific: "", common: "", iconic: kind } : null;
}

export interface Observation {
  id: number;
  /** Local time as the camera wrote it, "2024-05-02T14:28:05", or null if only the day is known. */
  time: string | null;
  /** "2024-05-02" */
  day: string | null;
  /** Scientific name of the observation's current identification. */
  taxon: string;
  /** Its common name, e.g. "Great Blue Heron". */
  common: string;
  rank: string;
  /** "Aves", "Mammalia", "Reptilia", … */
  iconic: string;
  /** "research", "needs_id" or "casual". */
  quality: string;
  /** LWM IDs in its notes: the exact photos it was made from. */
  lwm?: string[];
}

/**
 * Every observation a user has uploaded, oldest first. Goes by id rather than
 * page number, since iNaturalist stops paging at 10,000 results. Sends only
 * the username.
 */
export async function fetchObservations(
  login: string,
  progress: (done: number, total: number) => void = () => {},
  fetcher: typeof fetch = fetch,
  pause = 1000,
): Promise<Observation[]> {
  const user = login.trim().replace(/^@/, "");
  if (!/^[A-Za-z0-9_-]{2,40}$/.test(user)) throw new Error("That doesn't look like an iNaturalist username.");
  const perPage = 200;
  const out: Observation[] = [];
  let above = 0;
  let total = 0;
  for (let first = true; ; first = false) {
    if (!first) await new Promise((r) => setTimeout(r, pause));
    const data = (await get(
      `/observations?user_login=${encodeURIComponent(user)}&order_by=id&order=asc&id_above=${above}&per_page=${perPage}&locale=en`,
      fetcher,
      DEAD_CONNECTION_MS,
    )) as {
      total_results: number;
      results: {
        id: number;
        time_observed_at?: string | null;
        observed_on?: string | null;
        quality_grade?: string;
        description?: string | null;
        taxon?: { name: string; rank: string; preferred_common_name?: string; iconic_taxon_name?: string } | null;
      }[];
    };
    if (first) total = data.total_results;
    for (const o of data.results) {
      above = Math.max(above, o.id);
      if (!o.taxon) continue;
      out.push({
        id: o.id,
        // The offset is the observation's own time zone, so the part before it is the camera's local time.
        time: o.time_observed_at ? o.time_observed_at.slice(0, 19) : null,
        day: o.observed_on ?? null,
        taxon: o.taxon.name,
        common: o.taxon.preferred_common_name ?? "",
        rank: o.taxon.rank,
        iconic: o.taxon.iconic_taxon_name ?? "",
        quality: o.quality_grade ?? "",
        lwm: readLwmIds(o.description),
      });
    }
    progress(Math.min(out.length, total), total);
    if (data.results.length < perPage) break;
  }
  return out;
}
