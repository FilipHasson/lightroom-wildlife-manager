import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { listPhotosUnder } from "../src/core/catalog.ts";
import { checkPhotos, compare, modelName, sameSpecies } from "../src/core/evidence.ts";
import { fetchObservations } from "../src/core/inat.ts";
import { getSuggestions, saveObservations, saveRegion, setBurstGuess, setFolderRegion } from "../src/core/labels.ts";
import { lwmId } from "../src/core/lwm-id.ts";
import { makeFixture, SHOTS } from "./fixtures.ts";
import type { Fixture } from "./fixtures.ts";

let fx: Fixture;
let root: string;

const guess = (name: string, p = 0.9) => [{ name, species: name, family: "", p }];

before(() => {
  fx = makeFixture();
  root = `${fx.dir.replaceAll("\\", "/")}/DSLR Photos/`;
  const db = new DatabaseSync(fx.catalog);
  // Photos 5 and 6 were sorted into a species folder; 7–9 into a group folder.
  db.prepare("INSERT INTO AgLibraryFolder VALUES (12, 'F12', 11, '2026/5-18-2026-tommy-thompson/Small Birds/Baltimore Oriole/', 1)").run();
  db.prepare("INSERT INTO AgLibraryFolder VALUES (13, 'F13', 11, '2026/5-18-2026-tommy-thompson/Gulls/', 1)").run();
  db.prepare("UPDATE AgLibraryFile SET folder = 12 WHERE id_local IN (105, 106)").run();
  db.prepare("UPDATE AgLibraryFile SET folder = 13 WHERE id_local IN (107, 108, 109)").run();
  db.close();
  // Folder names are matched against the birds in the region lists.
  saveRegion(6883, "Ontario, CA", ["Baltimore Oriole", "Ring-billed Gull", "Great Blue Heron", "Great Egret"].map((common) => ({ species: common, common, group: "bird" as const })));
  // Bursts at 1 s: [0-3], [4-5], [6], [7-9]. Burst 1 is uploaded to iNaturalist.
  saveObservations("someone", [
    { id: 1, time: "2026-05-18T07:00:01", day: "2026-05-18", taxon: "Ardea herodias", common: "Great Blue Heron", rank: "species", iconic: "Aves", quality: "research" },
    { id: 2, time: "2026-05-18T09:00:00", day: "2026-05-18", taxon: "Larus", common: "Gulls", rank: "genus", iconic: "Aves", quality: "needs_id" },
  ]);
  setBurstGuess(["IMG-0", "IMG-1", "IMG-2", "IMG-3"], ["IMG-0"], guess("Great Egret"));
  setBurstGuess(["IMG-4", "IMG-5"], ["IMG-5"], guess("Baltimore Oriole"));
  setBurstGuess(["IMG-7", "IMG-8", "IMG-9"], ["IMG-7"], guess("Ring-billed Gull"));
});
after(() => fx.cleanup());

test("names that mean the same species", () => {
  assert.ok(sameSpecies("Yellow Warbler", "American Yellow Warbler"));
  assert.ok(sameSpecies("Grey Heron", "Gray Herons"));
  assert.ok(!sameSpecies("Great Egret", "Great Blue Heron"));
  const groups = new Map([["duck", { name: "Ducks", members: new Set(["mallard", "wood duck"]) }], ["gull", { name: "Gulls", members: new Set(["herring gull"]) }]]);
  const names = { groups, birds: new Set(["mallard", "ring billed gull"]) };
  assert.equal(compare("Mallard", { source: "folder", name: "Ducks", kind: "group" }, names), "agrees");
  assert.equal(compare("Ring-billed Gull", { source: "folder", name: "Ducks", kind: "group" }, names), "disagrees");
  assert.equal(compare("Bufflehead", { source: "folder", name: "Ducks", kind: "group" }, names), null, "can't tell");
  assert.equal(compare("Crocodilian", { source: "folder", name: "Alligator", kind: "species" }, names), "agrees");
  assert.equal(compare("Crocodilian", { source: "folder", name: "Mallard", kind: "species" }, names), "disagrees");
  assert.equal(compare(null, { source: "inat", name: "Mallard", kind: "species" }, names), "missed");
  assert.equal(compare(null, { source: "folder", name: "Ducks", kind: "group" }, names), "missed");
  assert.equal(compare("Bovid", { source: "folder", name: "Deer", kind: "group" }, names), "disagrees");
  assert.equal(compare("Deer", { source: "folder", name: "Deer", kind: "group" }, names), "agrees");
  assert.equal(compare("Frog or toad", { source: "folder", name: "frog", kind: "group" }, names), "agrees");
});

test("photos are checked against iNaturalist, species folders and group folders", () => {
  const photos = listPhotosUnder(fx.catalog, `${root}2026/`);
  const checks = checkPhotos(fx.catalog, photos, getSuggestions(photos.map((p) => p.global)));
  assert.deepEqual(checks["IMG-1"]?.evidence, { source: "inat", name: "Great Blue Heron", kind: "species", quality: "research", id: 1 });
  assert.equal(checks["IMG-1"]?.verdict, "disagrees");
  assert.equal(checks["IMG-1"]?.model, "Great Egret");
  assert.equal(checks["IMG-0"], undefined, "the observation goes to the nearest photo only");
  assert.equal(checks["IMG-5"]?.evidence.name, "Baltimore Oriole");
  assert.equal(checks["IMG-5"]?.verdict, "agrees");
  assert.equal(checks["IMG-6"]?.scanned, false);
  assert.equal(checks["IMG-8"]?.evidence.kind, "group");
  assert.equal(checks["IMG-8"]?.verdict, "agrees");
});

test("an observation with an LWM ID in its notes goes to exactly that photo, whatever its time", () => {
  const photos = listPhotosUnder(fx.catalog, `${root}2026/`);
  const at = photos.find((p) => p.global === "IMG-6")!.captureTime!.slice(0, 19);
  // Taken the same second as IMG-6, but its notes name IMG-4.
  saveObservations("ids", [{ id: 3, time: at, day: at.slice(0, 10), taxon: "Icterus galbula", common: "Baltimore Oriole", rank: "species", iconic: "Aves", quality: "research", lwm: [lwmId("IMG-4")] }]);
  const checks = checkPhotos(fx.catalog, photos, getSuggestions(photos.map((p) => p.global)));
  assert.equal(checks["IMG-4"]?.evidence.id, 3);
  assert.equal(checks["IMG-4"]?.verdict, "agrees");
  assert.notEqual(checks["IMG-6"]?.evidence.id, 3, "not by time");
  saveObservations("ids", []);
});

test("guesses use iNaturalist's names, matched by scientific name", () => {
  saveRegion(6884, "Somewhere, CA", [{ species: "Gavia immer", common: "Common Loon", group: "bird" }]);
  setBurstGuess(["LOON"], ["LOON"], [{ name: "Great Northern Diver", species: "Gavia immer", family: "Gaviidae", p: 0.8 }]);
  setFolderRegion("A:/Photos/2026/7-1-2026-lake/", 6884);
  assert.equal(getSuggestions(["LOON"], new Map([["LOON", "A:/Photos/2026/7-1-2026-lake/"]])).LOON?.top?.[0]?.name, "Common Loon");
});

test("observations are downloaded by id, a page at a time", async () => {
  const seen: string[] = [];
  const page = (ids: number[]) => ({
    total_results: 3,
    results: ids.map((id) => ({ id, description: id === 5 ? "Flew off soon after. LWM ID 7K3QF9XM2P" : null, time_observed_at: "2024-05-02T14:28:05-04:00", observed_on: "2024-05-02", quality_grade: "research", taxon: { name: "Anas platyrhynchos", rank: "species", preferred_common_name: "Mallard", iconic_taxon_name: "Aves" } })),
  });
  const fetcher = (async (url: string) => {
    seen.push(url);
    const above = Number(new URL(url).searchParams.get("id_above"));
    const ids = [5, 9, 12].filter((id) => id > above).slice(0, 2);
    return new Response(JSON.stringify(page(ids)));
  }) as unknown as typeof fetch;
  // per_page is 200, so a page of 2 is the last one.
  const obs = await fetchObservations("@someone", () => {}, fetcher, 0);
  assert.equal(seen.length, 1);
  assert.match(seen[0]!, /user_login=someone/);
  assert.deepEqual(obs.map((o) => o.id), [5, 9]);
  assert.equal(obs[0]!.time, "2024-05-02T14:28:05", "camera local time, offset dropped");
  assert.deepEqual([obs[0]!.lwm, obs[1]!.lwm], [["7K3QF9XM2P"], []], "LWM IDs read from the notes");
  await assert.rejects(fetchObservations("not a user!", () => {}, fetcher, 0), /username/);
});

test("your own name for a species wins over iNaturalist's, and relabels photos with the old name", async () => {
  const { saveRegion, regionCommonNames, setSpeciesName, setLabels, getLabels, regionAnimalGroups } = await import("../src/core/labels.ts");
  saveRegion(6885, "Bear country, Canada", [
    { species: "Ursus arctos", common: "Brown Bear", group: "mammal" },
    { species: "Gavia immer", common: "Common Loon", group: "bird" },
  ]);
  setLabels(["bear-photo-1"], "Brown Bear", "manual");
  assert.equal(setSpeciesName("Ursus arctos", "Grizzly Bear", "Brown Bear"), 1, "one photo relabelled");
  assert.equal(regionCommonNames()["Ursus arctos"], "Grizzly Bear");
  assert.equal(getLabels(["bear-photo-1"])["bear-photo-1"]!.species, "Grizzly Bear");
  assert.equal(regionAnimalGroups().get("Grizzly Bear"), "mammal");
  // Back to iNaturalist's name.
  setSpeciesName("Ursus arctos", "", "Grizzly Bear");
  assert.equal(regionCommonNames()["Ursus arctos"], "Brown Bear");
  assert.equal(getLabels(["bear-photo-1"])["bear-photo-1"]!.species, "Brown Bear");
});

test("a subspecies or renamed species agrees, and a Rabbits folder agrees with a cottontail", async () => {
  const { compare, sameSpecies } = await import("../src/core/evidence.ts");
  assert.ok(sameSpecies("Grizzly Bear", "Brown Bear"));
  assert.ok(sameSpecies("American Yellow Warbler", "Northern Yellow Warbler"));
  assert.ok(!sameSpecies("Grizzly Bear", "American Black Bear"));
  const names = { groups: new Map(), birds: new Set<string>(), animals: new Map([["eastern cottontail", "Mammals"]]) };
  assert.equal(compare("Eastern Cottontail", { source: "folder", name: "Rabbits", kind: "group" }, names), "agrees");
  assert.equal(compare("Eastern Gray Squirrel", { source: "folder", name: "Rabbits", kind: "group" }, names), "disagrees");
});

test("a label has a main species and others; changing the main keeps the others", async () => {
  const { setLabels, getLabels } = await import("../src/core/labels.ts");
  setLabels(["shore-1"], "Double-crested Cormorant", "you", null, ["Bald Eagle"]);
  assert.deepEqual(getLabels(["shore-1"])["shore-1"]!.also, ["Bald Eagle"]);
  // The eagle made the main subject: the cormorant becomes another species.
  setLabels(["shore-1"], "Bald Eagle", "you", null, ["Double-crested Cormorant"]);
  assert.equal(getLabels(["shore-1"])["shore-1"]!.species, "Bald Eagle");
  assert.deepEqual(getLabels(["shore-1"])["shore-1"]!.also, ["Double-crested Cormorant"]);
  // Typing a new main keeps the others, minus the main itself; the old main
  // isn't added, since typing over it usually means it was wrong.
  setLabels(["shore-1"], "Double-crested Cormorant");
  assert.deepEqual(getLabels(["shore-1"])["shore-1"]!.also, []);
  setLabels(["shore-1"], "(no animal)");
  assert.deepEqual(getLabels(["shore-1"])["shore-1"]!.also, []);
});

test("names come from the folder's own region list, never another region's", async () => {
  const { saveRegion, setFolderRegion, setBurstGuess, getSuggestions } = await import("../src/core/labels.ts");
  saveRegion(8801, "Florida, USA", [{ species: "Setophaga petechia", common: "Mangrove Yellow Warbler", group: "bird" }]);
  saveRegion(8802, "Toronto, ON, Canada", [{ species: "Setophaga aestiva", common: "Northern Yellow Warbler", group: "bird" }]);
  setFolderRegion("A:/Photos/2026/5-18-2026-park/", 8802);
  setFolderRegion("A:/Photos/2024/3-1-2024-keys/", 8801);
  const guess = [{ name: "Yellow Warbler", species: "Setophaga petechia", family: "Parulidae", p: 0.9 }];
  setBurstGuess(["warbler-to"], [], guess);
  setBurstGuess(["warbler-fl"], [], guess);
  const s = getSuggestions(["warbler-to", "warbler-fl"], new Map([["warbler-to", "A:/Photos/2026/5-18-2026-park/"], ["warbler-fl", "A:/Photos/2024/3-1-2024-keys/"]]));
  assert.equal(s["warbler-to"]!.top![0]!.name, "Yellow Warbler", "Florida's name stays in Florida");
  assert.equal(s["warbler-fl"]!.top![0]!.name, "Mangrove Yellow Warbler");
});

test("a sure bird beats a high score for another animal", () => {
  const guess = (p: number) => [{ name: "Osprey", species: "Pandion haliaetus", family: "Pandionidae", p }];
  const fish = { name: "Fish", group: "fish", p: 0.85 } as never;
  // Ospreys score high for "fish" with no fish in the photo.
  assert.equal(modelName({ top: guess(0.95), notBird: fish } as never), "Osprey");
  // A weak bird guess and a sure other animal: the other animal (an anole, not a warbler).
  assert.equal(modelName({ top: guess(0.15), notBird: { name: "Brown Anole", group: "reptile", p: 0.99 } } as never), "Brown Anole");
  // A plant never counts as prey.
  assert.equal(modelName({ top: guess(0.95), notBird: { name: "Plant", group: "", p: 0.9 } } as never), null);
});

test("species not on iNaturalist yet: each photo named as the Catalog page names it", async () => {
  const { libraryGaps } = await import("../src/core/gaps.ts");
  const { setLabels } = await import("../src/core/labels.ts");
  setLabels(["IMG-6"], "Great Blue Heron", "you");
  const r = libraryGaps(fx.catalog);
  const get = (name: string) => r.species.find((s) => s.name === name);
  // Labelled here and uploaded: on iNaturalist.
  assert.equal(get("Great Blue Heron")?.observed, 1);
  // Photos 4 and 5: the scan's guess, as the tiles show it. Photo 5 is in its
  // species folder, so you'd said there's an animal: not "scan only".
  assert.equal(get("Baltimore Oriole")?.observed, 0);
  assert.equal(get("Baltimore Oriole")?.sources.scan, 2);
  assert.equal(get("Baltimore Oriole")?.scanOnly, false);
  // Only a scan named it, in a folder that says nothing: marked to check first.
  assert.equal(get("Great Egret")?.scanOnly, true);
  // A "Gulls" folder: the scan names the species, and the folder vouches there's an animal.
  assert.equal(get("Ring-billed Gull")?.sources.scan, 3);
  assert.equal(get("Ring-billed Gull")?.scanOnly, false);
  assert.equal(get("Gulls"), undefined);

});

test("folders marked Not wildlife are left out of the iNaturalist page", async () => {
  const { libraryGaps } = await import("../src/core/gaps.ts");
  const { setNoWildlife } = await import("../src/core/labels.ts");
  const oriole = `${root}2026/5-18-2026-tommy-thompson/Small Birds/`;
  const oriolePhotos = () => libraryGaps(fx.catalog).species.find((s) => s.name === "Baltimore Oriole")?.photos;
  assert.equal(oriolePhotos(), 2);
  setNoWildlife(oriole, true);
  // Photo 5, in the marked folder, no longer counts; photo 4, outside it, still does.
  assert.equal(oriolePhotos(), 1);
  setNoWildlife(oriole, false);
});

test("exports in the export folder are counted on their species and day", async () => {
  const { libraryGaps, markExported } = await import("../src/core/gaps.ts");
  const { lwmId } = await import("../src/core/lwm-id.ts");
  const r = libraryGaps(fx.catalog);
  const heron = r.species.find((s) => s.name === "Great Blue Heron")!;
  const oriole = r.species.find((s) => s.name === "Baltimore Oriole")!;
  const species = markExported(r, [
    // Made by this app: its LWM ID names the photo.
    { file: "a.jpg", lwm: lwmId("IMG-6"), description: "", day: null },
    // An older export: the species name and the day it was taken.
    { file: "b.jpg", lwm: null, description: "Baltimore Oriole", day: oriole.days[0]!.day },
    // Another app's photo of something else.
    { file: "c.jpg", lwm: "0000000000", description: "LWM ID 0000000000", day: "2020-01-01" },
  ]);
  const get = (name: string) => species.find((s) => s.name === name)!;
  assert.equal(get("Great Blue Heron").exported, 1);
  assert.equal(get("Great Blue Heron").days.find((d) => d.day === heron.days[0]!.day)?.exported, 1);
  assert.equal(get("Baltimore Oriole").exported, 1);
  assert.equal(get("Baltimore Oriole").days[0]!.exported, 1);
  assert.equal(get("Great Egret").exported, undefined);
  assert.equal(heron.exported, undefined, "the cached report is left as it was");
});

test("an export's description and date are read from its EXIF", async () => {
  const { readExif, exportedFiles } = await import("../src/core/exported.ts");
  const { lwmNote, lwmId } = await import("../src/core/lwm-id.ts");
  // A little-endian TIFF: IFD0 with ImageDescription and a pointer to the Exif IFD with DateTimeOriginal.
  const desc = Buffer.from(`${lwmNote("IMG-6")}\0`, "latin1");
  const date = Buffer.from("2026:05:18 07:00:01\0", "latin1");
  const t = Buffer.alloc(8 + 2 + 24 + 4 + 2 + 12 + 4 + desc.length + date.length);
  t.write("II", 0, "latin1");
  t.writeUInt16LE(42, 2);
  t.writeUInt32LE(8, 4);
  const exifIfd = 8 + 2 + 24 + 4;
  const descAt = exifIfd + 2 + 12 + 4;
  const dateAt = descAt + desc.length;
  t.writeUInt16LE(2, 8);
  t.writeUInt16LE(0x010e, 10), t.writeUInt16LE(2, 12), t.writeUInt32LE(desc.length, 14), t.writeUInt32LE(descAt, 18);
  t.writeUInt16LE(0x8769, 22), t.writeUInt16LE(4, 24), t.writeUInt32LE(1, 26), t.writeUInt32LE(exifIfd, 30);
  t.writeUInt16LE(1, exifIfd);
  t.writeUInt16LE(0x9003, exifIfd + 2), t.writeUInt16LE(2, exifIfd + 4), t.writeUInt32LE(date.length, exifIfd + 6), t.writeUInt32LE(dateAt, exifIfd + 10);
  desc.copy(t, descAt);
  date.copy(t, dateAt);
  const app1 = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), t]);
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe1, (app1.length + 2) >> 8, (app1.length + 2) & 255]);
  const dir = fs.mkdtempSync(path.join(fx.dir, "exports-"));
  fs.writeFileSync(path.join(dir, "Heron.jpg"), Buffer.concat([head, app1, Buffer.from([0xff, 0xd9])]));
  fs.writeFileSync(path.join(dir, "notes.txt"), "not a photo");
  assert.deepEqual(readExif(path.join(dir, "Heron.jpg")), { description: lwmNote("IMG-6"), day: "2026-05-18" });
  assert.deepEqual(exportedFiles(dir), [{ file: "Heron.jpg", lwm: lwmId("IMG-6"), description: lwmNote("IMG-6"), day: "2026-05-18" }]);
  assert.deepEqual(exportedFiles(path.join(dir, "missing")), []);
});

test("a typed name is looked up: an exact match, or only the kind of animal when every answer agrees", async () => {
  const { lookupTaxon } = await import("../src/core/inat.ts");
  const answer = (results: object[]) => (async () => new Response(JSON.stringify({ results }))) as unknown as typeof fetch;
  assert.deepEqual(await lookupTaxon("Stratiomys badia", answer([{ name: "Stratiomys badia", iconic_taxon_name: "Insecta", is_active: true }])), {
    scientific: "Stratiomys badia",
    common: "",
    iconic: "Insecta",
  });
  const slugs = [
    { name: "Ariolimax", preferred_common_name: "Banana Slugs", iconic_taxon_name: "Mollusca" },
    { name: "Ariolimax columbianus", preferred_common_name: "Pacific Banana Slug", iconic_taxon_name: "Mollusca" },
  ];
  assert.deepEqual(await lookupTaxon("Banana Slug", answer(slugs)), { scientific: "", common: "", iconic: "Mollusca" }, "a near miss isn't taken for the species");
  assert.equal(await lookupTaxon("Mystery Thing", answer([...slugs, { name: "Aves", iconic_taxon_name: "Aves" }])), null, "answers that disagree say nothing");
  assert.equal(await lookupTaxon("Nothing", answer([])), null);
});

test("names you typed are grouped as iNaturalist says, and one it doesn't know isn't a bird", async () => {
  const { setLabels, saveTaxon } = await import("../src/core/labels.ts");
  const { namesToLookUp, lookUpNames } = await import("../src/core/taxa.ts");
  const { libraryGaps } = await import("../src/core/gaps.ts");
  setLabels(["IMG-6"], "Banana Slug", "you");
  setLabels(["IMG-7"], "Weird Hybrid Warbler", "you");
  setLabels(["IMG-8"], "Zebra Long Wing", "you");
  assert.deepEqual(namesToLookUp().sort(), ["Banana Slug", "Weird Hybrid Warbler", "Zebra Long Wing"]);
  const fake = (async (url: string) => {
    const q = new URL(url).searchParams.get("q");
    const results = q === "Banana Slug" ? [{ name: "Ariolimax", iconic_taxon_name: "Mollusca" }] : q === "Weird Hybrid Warbler" ? [{ name: "Vermivora × x", preferred_common_name: "Weird Hybrid Warbler", iconic_taxon_name: "Aves" }] : [];
    return new Response(JSON.stringify({ results }));
  }) as unknown as typeof fetch;
  await lookUpNames(fake, 0);
  assert.deepEqual(namesToLookUp(), [], "each name is looked up once");
  const group = (n: string) => libraryGaps(fx.catalog).species.find((s) => s.name === n)?.group;
  assert.equal(group("Banana Slug"), "Other animals");
  assert.equal(group("Weird Hybrid Warbler"), "Birds");
  assert.equal(group("Zebra Long Wing"), "Other animals");
  saveTaxon("Zebra Long Wing", { scientific: "Heliconius charithonia", iconic: "Insecta" });
  assert.equal(group("Zebra Long Wing"), "Bugs");
  setLabels(["IMG-6"], "Great Blue Heron", "you");
});

test("an export of a photo with several species counts only for the species in its file name", async () => {
  const { libraryGaps, markExported } = await import("../src/core/gaps.ts");
  const { setLabels } = await import("../src/core/labels.ts");
  setLabels(["IMG-6"], "Great Blue Heron", "you", null, ["Ring-billed Gull"]);
  try {
    const r = libraryGaps(fx.catalog);
    assert.ok(r.byLwm?.get(lwmId("IMG-6"))?.some((k) => k.name === "Ring-billed Gull"), "both species are in the photo");
    const count = (file: string) => {
      const s = markExported(r, [{ file, lwm: lwmId("IMG-6"), description: "", day: null }]);
      return ["Great Blue Heron", "Ring-billed Gull"].map((n) => s.find((x) => x.name === n)?.exported ?? 0);
    };
    assert.deepEqual(count("Great Blue Heron 2026-05-18.jpg"), [1, 0], "cropped to the heron: the gull is still to do");
    assert.deepEqual(count("Ring-billed Gull 2026-05-18-1.jpg"), [0, 1]);
    assert.deepEqual(count("my favourite.jpg"), [1, 1], "a renamed file can't tell: both");
  } finally {
    setLabels(["IMG-6"], "Great Blue Heron", "you", null, []);
  }
});

const IMG6_TIME = new Date(Date.UTC(2026, 4, 18, 7, 0, SHOTS[6]!)).toISOString().slice(0, 19);

test("corrections: an observation now saying another species than your label, accepted or kept", async () => {
  const { findCorrections, acceptCorrection, keepMine } = await import("../src/core/corrections.ts");
  const { setLabels, getLabels, replacedNames } = await import("../src/core/labels.ts");
  setLabels(["IMG-6"], "Great Blue Heron", "you");
  setLabels(["IMG-4", "IMG-5"], "Baltimore Oriole", "you");
  saveObservations("corr", [
    // Its notes name IMG-6; iNaturalist now says Great Egret.
    { id: 60, time: null, day: null, taxon: "Ardea alba", common: "Great Egret", rank: "species", iconic: "Aves", quality: "needs_id", lwm: [lwmId("IMG-6")] },
    // Rolled up to a genus that doesn't hold an oriole.
    { id: 61, time: null, day: null, taxon: "Larus", common: "Gulls", rank: "genus", iconic: "Aves", quality: "needs_id", lwm: [lwmId("IMG-5")] },
    // Agrees: not a correction.
    { id: 62, time: null, day: null, taxon: "Icterus galbula", common: "Baltimore Oriole", rank: "species", iconic: "Aves", quality: "research", lwm: [lwmId("IMG-4")] },
    // No LWM ID, taken the very second IMG-6 was: never matched by time.
    { id: 63, time: IMG6_TIME, day: null, taxon: "Castor canadensis", common: "American Beaver", rank: "species", iconic: "Mammalia", quality: "research", lwm: [] },
  ]);
  try {
    const found = findCorrections(fx.catalog, 1);
    const first = found.corrections;
    assert.deepEqual(first.map((c) => [c.observation.id, c.kind, c.label.species]), [
      [60, "species", "Great Blue Heron"],
      [61, "broader", "Baltimore Oriole"],
    ]);
    assert.ok(found.withoutId >= 1, "the beaver has no LWM ID, so it is counted as unchecked, not matched");
    const egret = first[0]!;
    assert.equal(egret.name, "Great Egret");
    assert.deepEqual(egret.burst, ["IMG-6"], "its burst's frames with the same label");
    const oriole = first[1]!;
    assert.deepEqual(oriole.burst, ["IMG-5"], "IMG-4 is in another folder, so another burst");

    assert.equal(acceptCorrection(egret.burst, egret.name), 1);
    assert.equal(getLabels(["IMG-6"])["IMG-6"]!.species, "Great Egret");
    assert.deepEqual(replacedNames(["IMG-6"]).get("IMG-6"), ["Great Blue Heron"], "the old keyword comes off at the next write");

    keepMine(61, "Larus");
    const after = findCorrections(fx.catalog, 1);
    assert.deepEqual(after.corrections, []);
    assert.equal(after.kept, 1);
  } finally {
    saveObservations("corr", []);
    setLabels(["IMG-6"], "Great Blue Heron", "you");
    setLabels(["IMG-4", "IMG-5"], "", "you");
  }
});

test("corrections: a family named as you named it agrees; a hybrid is another species, not one of its parents", async () => {
  const { findCorrections } = await import("../src/core/corrections.ts");
  const { setLabels } = await import("../src/core/labels.ts");
  setLabels(["IMG-4"], "Longjawed Orb Weavers", "you");
  setLabels(["IMG-5"], "Swan Goose", "you");
  setLabels(["IMG-6"], "Glaucous Gull", "you");
  saveObservations("corr", [
    { id: 70, time: null, day: null, taxon: "Tetragnathidae", common: "Long-jawed Orbweavers", rank: "family", iconic: "Arachnida", quality: "needs_id", lwm: [lwmId("IMG-4")] },
    {
      id: 71,
      time: null,
      day: null,
      taxon: "Anser anser domesticus × cygnoides domesticus",
      common: "Domestic Greylag × Domestic Swan Goose",
      rank: "infrahybrid",
      iconic: "Aves",
      quality: "needs_id",
      lwm: [lwmId("IMG-5")],
    },
    // A genus whose name ends like your label's: still only "Only to genus", not agreement.
    { id: 72, time: null, day: null, taxon: "Larus", common: "Gull", rank: "genus", iconic: "Aves", quality: "needs_id", lwm: [lwmId("IMG-6")] },
  ]);
  try {
    const found = findCorrections(fx.catalog, 1).corrections;
    assert.deepEqual(
      found.map((c) => [c.observation.id, c.kind, c.name]),
      [
        [71, "species", "Domestic Greylag × Domestic Swan Goose"],
        [72, "broader", "Gull"],
      ],
    );
  } finally {
    saveObservations("corr", []);
    setLabels(["IMG-6"], "Great Blue Heron", "you");
    setLabels(["IMG-4", "IMG-5"], "", "you");
  }
});
