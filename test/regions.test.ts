import assert from "node:assert/strict";
import path from "node:path";
import { after, test } from "node:test";
import { fetchSpecies, searchPlaces } from "../src/core/inat.ts";
import { closeLabels, folderRegion, getSuggestions, knownRegions, regionSpecies, saveRegion, setFolderRegion } from "../src/core/labels.ts";
import { listPhotos } from "../src/core/catalog.ts";
import { jobState, startSuggest } from "../src/core/suggest.ts";
import { startServer } from "../src/server/server.ts";
import { makeFixture } from "./fixtures.ts";

after(() => closeLabels());

/** A stand-in for iNaturalist: two pages of Florida birds, one mammal, no other animals. */
const calls: string[] = [];
const fakeInat = (async (input: string | URL) => {
  const url = String(input);
  calls.push(url);
  if (url.includes("/places/autocomplete")) {
    return Response.json({ results: [{ id: 21, display_name: "Florida, US", admin_level: 10 }, { id: 7539, display_name: "Florida, PR", place_type: 8 }] });
  }
  const params = new URL(url).searchParams;
  const page = Number(params.get("page"));
  if (params.get("taxon_id") === "40151") return Response.json({ total_results: 1, results: [{ taxon: { name: "Odocoileus virginianus", rank: "species", preferred_common_name: "White-tailed Deer" } }] });
  if (params.get("taxon_id") !== "3") return Response.json({ total_results: 0, results: [] });
  const results =
    page === 1
      ? [{ taxon: { name: "Egretta caerulea", rank: "species", preferred_common_name: "Little Blue Heron" } }, { taxon: { name: "Pandion haliaetus carolinensis", rank: "subspecies" } }]
      : [{ taxon: { name: "Pandion haliaetus", rank: "species", preferred_common_name: "Osprey" } }];
  return Response.json({ total_results: 501, results });
}) as typeof fetch;

test("places come back with their kind, and a bird list is read page by page", async () => {
  const places = await searchPlaces("Florida", fakeInat);
  assert.deepEqual(places[0], { id: 21, name: "Florida, USA", type: "State" });
  assert.deepEqual(await searchPlaces("F", fakeInat), [], "too short to search");

  const pages: string[] = [];
  const birds = await fetchSpecies(21, (d, n) => pages.push(`${d}/${n}`), fakeInat, 0);
  assert.equal(pages.at(-1), "8/8", "two pages of birds, one for each other animal group");
  const asked: string[] = [];
  await fetchSpecies(21, () => {}, fakeInat, 0, undefined, (p) => asked.push(`${p.group} ${p.page}/${p.pages} ${p.species}`));
  assert.deepEqual(asked.slice(0, 3), ["bird 1/1 0", "bird 2/2 2", "mammal 1/1 2"], "each page is announced before it is asked for, with the species so far");
  assert.deepEqual(birds, [
    { species: "Egretta caerulea", common: "Little Blue Heron", group: "bird" },
    { species: "Pandion haliaetus", common: "", group: "bird" },
    { species: "Odocoileus virginianus", common: "White-tailed Deer", group: "mammal" },
  ], "subspecies fold into their species, once");
  assert.ok(calls.every((u) => u.startsWith("https://api.inaturalist.org/v1/")));
});

test("lists saved before they covered other wildlife are fetched again", () => {
  saveRegion(777, "Old list", [{ species: "Egretta caerulea", common: "Little Blue Heron" } as never]);
  assert.equal(regionSpecies(777), null);
  saveRegion(778, "Birds only", [{ species: "Egretta caerulea", common: "Little Blue Heron", group: "bird" }]);
  assert.equal(regionSpecies(778), null, "lists from before other animals were covered");
});

test("a folder's region is its own, or inherited from the nearest folder above", () => {
  saveRegion(6712, "Ontario, CA", null);
  saveRegion(21, "Florida, US", [{ species: "Egretta caerulea", common: "Little Blue Heron", group: "bird" }]);
  setFolderRegion("A:/DSLR Photos/", 6712);
  setFolderRegion("A:/DSLR Photos/2026/11-27-2026-everglades/", 21);

  assert.equal(folderRegion("A:/DSLR Photos/2026/5-18-2026-tommy-thompson/")!.region!.name, "Ontario, Canada");
  assert.equal(folderRegion("A:/DSLR Photos/2026/5-18-2026-tommy-thompson/")!.inherited, true);
  const fl = folderRegion("A:/DSLR Photos/2026/11-27-2026-everglades/sub/")!;
  assert.equal(fl.region!.name, "Florida, USA");
  assert.equal(fl.region!.count, 1);
  assert.equal(folderRegion("B:/Elsewhere/x/"), null);

  setFolderRegion("A:/DSLR Photos/2024/9-17-2024-zoo/", 0);
  assert.deepEqual(folderRegion("A:/DSLR Photos/2024/9-17-2024-zoo/"), { region: null, inherited: false, any: true });
  setFolderRegion("A:/DSLR Photos/2024/9-17-2024-zoo/", null);
  assert.equal(folderRegion("A:/DSLR Photos/2024/9-17-2024-zoo/")!.region!.name, "Ontario, Canada");

  assert.ok(knownRegions().some((r) => r.name === "Florida, USA"));
  assert.equal(regionSpecies(6712), null, "not downloaded yet");
});

test("suggesting needs a region; the region's list is downloaded once and sent to the worker", async () => {
  const fx = makeFixture();
  const server = await startServer({ port: 0, catalog: fx.catalog, remember: false });
  try {
    const post = (p: string, body: unknown) =>
      fetch(`${server.url}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const refused = await post("/api/suggest", { id: fx.folderId, gap: 10 });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { needRegion: boolean }).needRegion, true);

    const set = await post("/api/region", { id: fx.folderId, region: { id: 99, name: "Testland" } });
    assert.equal(set.status, 200);
    const outside = await post("/api/region", { id: fx.folderId, region: 0, at: "Z:/somewhere/else/" });
    assert.equal(outside.status, 400, "only this folder or one above it");
  } finally {
    await server.close();
    fx.cleanup();
  }

  // The job itself, with a fake iNaturalist and the fake worker.
  const fx2 = makeFixture();
  try {
    calls.length = 0;
    const fake: [string, string[]] = [process.execPath, [path.join(import.meta.dirname, "fake-worker.mjs")]];
    startSuggest({ catalog: fx2.catalog, folders: [{ id: fx2.folderId, region: { id: 500, name: "Fakeland" } }], gap: 10, command: fake, fetcher: fakeInat });
    for (let i = 0; i < 200 && jobState().running; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(jobState().error, null);
    assert.equal(regionSpecies(500)!.length, 3, "kept for next time: two birds and a deer");
    assert.equal(calls.filter((u) => u.includes("place_id=500")).length, 8, "two pages of birds, one per other group");

    const photos = listPhotos(fx2.catalog, fx2.folderId);
    const s = getSuggestions(photos.map((p) => p.global));
    assert.deepEqual(s[photos[0]!.global]!.notBird, { p: 0.01, name: "Fly", share: 0.6, group: "fly", label: "Fly" });
  } finally {
    fx2.cleanup();
  }
});

test("a folder marked as having no wildlife covers everything inside it, and scans skip it", async () => {
  const { hasNoWildlife, setNoWildlife, wildlifeMarks } = await import("../src/core/labels.ts");
  setNoWildlife("A:/DSLR Photos/2026/6-20-2026-joe-bday/", true);
  assert.equal(hasNoWildlife("A:/DSLR Photos/2026/6-20-2026-joe-bday/cake/"), true);
  assert.equal(hasNoWildlife("A:/DSLR Photos/2026/6-21-2026-fly/"), false);

  // Marking a year, then undoing one day inside it.
  setNoWildlife("A:/DSLR Photos/2019/", true);
  setNoWildlife("A:/DSLR Photos/2019/6-29-2019-lions-head/", false);
  assert.equal(hasNoWildlife("A:/DSLR Photos/2019/5-12-2019-mykonos/"), true);
  assert.equal(hasNoWildlife("A:/DSLR Photos/2019/6-29-2019-lions-head/x/"), false);
  // Undoing the year clears the marks inside it too.
  setNoWildlife("A:/DSLR Photos/2019/", false);
  assert.ok(!wildlifeMarks().some((m) => m.folder.startsWith("A:/DSLR Photos/2019/")));

  // Only a day's own photos: its sighting folders keep what they had, a
  // landscapes folder inside stays marked.
  const { setOwnNoWildlife } = await import("../src/core/labels.ts");
  const day = "A:/DSLR Photos/2025/5-18-2025-bears/";
  setNoWildlife(day + "Landscapes/", true);
  setOwnNoWildlife(day, true, [day + "Black Bear/", day + "Landscapes/"]);
  assert.equal(hasNoWildlife(day), true);
  assert.equal(hasNoWildlife(day + "Black Bear/"), false);
  assert.equal(hasNoWildlife(day + "Black Bear/cubs/"), false);
  assert.equal(hasNoWildlife(day + "Landscapes/"), true);
  setOwnNoWildlife(day, false, [day + "Black Bear/", day + "Landscapes/"]);
  assert.equal(hasNoWildlife(day), false);
  assert.equal(hasNoWildlife(day + "Black Bear/"), false);
  assert.equal(hasNoWildlife(day + "Landscapes/"), true);
  setNoWildlife(day, false);

  const fx = makeFixture();
  const server = await startServer({ port: 0, catalog: fx.catalog, remember: false });
  try {
    const post = (p: string, body: unknown) =>
      fetch(`${server.url}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const state = (await (await fetch(`${server.url}/api/state`)).json()) as { folders: { id: number; path: string }[] };
    const leaf = state.folders[0]!.path;
    await post("/api/region", { path: leaf, region: 0 });
    const marked = await post("/api/wildlife", { paths: [leaf.replace(/[^/]+\/$/, "")], none: true });
    assert.equal(marked.status, 200);
    const refused = await post("/api/suggest", { ids: [fx.folderId], gap: 10 });
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /no wildlife/);
  } finally {
    await server.close();
    fx.cleanup();
  }
});

test("a slow iNaturalist answer is tried again, and gives up with a readable error", async () => {
  const page = { total_results: 1, results: [{ taxon: { name: "Turdus migratorius", rank: "species", preferred_common_name: "American Robin" } }] };
  const timeout = () => Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  let calls = 0;
  const flaky = (async () => (++calls === 1 ? timeout() : new Response(JSON.stringify(page)))) as unknown as typeof fetch;
  const found = await fetchSpecies(21, () => {}, flaky, 0);
  assert.ok(found.some((s) => s.species === "Turdus migratorius"));

  const down = (async () => timeout()) as unknown as typeof fetch;
  await assert.rejects(fetchSpecies(21, () => {}, down, 0), /Couldn't reach iNaturalist after 3 tries: no answer in 5 min/);
});
