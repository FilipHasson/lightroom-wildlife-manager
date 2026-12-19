import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { keyName, matchKeyword, planKeywords, tripFolder, undoWrite, writeKeywords, staleLock } from "../src/core/keywords.ts";
import type { Keyword } from "../src/core/keywords.ts";
import { setLabels } from "../src/core/labels.ts";
import { makeFixture } from "./fixtures.ts";
import type { Fixture } from "./fixtures.ts";

let fx: Fixture;
let folder: string;

/** Lightroom's keyword tables, as in catalog version 1504001, with a small WHAT / WHERE tree. */
function addKeywords(catalog: string): void {
  const db = new DatabaseSync(catalog);
  db.exec(`
    CREATE TABLE Adobe_variablesTable (id_local INTEGER PRIMARY KEY, id_global UNIQUE NOT NULL, name, type, value NOT NULL DEFAULT '');
    CREATE TABLE AgLibraryKeyword (id_local INTEGER PRIMARY KEY, id_global UNIQUE NOT NULL, dateCreated NOT NULL DEFAULT '', genealogy NOT NULL DEFAULT '',
      imageCountCache DEFAULT -1, includeOnExport INTEGER NOT NULL DEFAULT 1, includeParents INTEGER NOT NULL DEFAULT 1, includeSynonyms INTEGER NOT NULL DEFAULT 1,
      keywordType, lastApplied, lc_name, name, parent INTEGER);
    CREATE UNIQUE INDEX index_AgLibraryKeyword_parentAndLcName ON AgLibraryKeyword( parent, lc_name );
    CREATE TABLE AgLibraryKeywordImage (id_local INTEGER PRIMARY KEY, image INTEGER NOT NULL DEFAULT 0, tag INTEGER NOT NULL DEFAULT 0);
  `);
  db.prepare("INSERT INTO Adobe_variablesTable VALUES (1, 'V1', 'Adobe_entityIDCounter', NULL, 5000)").run();
  db.prepare("INSERT INTO Adobe_variablesTable VALUES (2, 'V2', 'Adobe_DBVersion', NULL, '1504001')").run();
  const add = db.prepare("INSERT INTO AgLibraryKeyword (id_local, id_global, genealogy, lc_name, name, parent) VALUES (?, ?, ?, ?, ?, ?)");
  const gen = new Map<number, string>();
  const k = (id: number, name: string | null, parent: number | null) => {
    const g = `${parent == null ? "" : gen.get(parent)}/${String(id).length}${id}`;
    gen.set(id, g);
    add.run(id, `K${id}`, g, name?.toLowerCase() ?? null, name, parent);
  };
  k(100, null, null);
  k(101, "1. WHERE", 100);
  k(102, "North America", 101);
  k(103, "Canada", 102);
  k(104, "Ontario", 103);
  k(105, "Toronto", 104);
  k(106, "Tommy Tompson Park", 105);
  k(110, "2. WHAT", 100);
  k(111, "Animals", 110);
  k(112, "Wildlife", 111);
  k(113, "Birds", 112);
  k(114, "Ardeidae", 113);
  k(115, "Great Blue Heron", 114);
  k(116, "Gulls", 113);
  k(117, "Reptiles", 112);
  k(118, "Snakes", 117);
  k(119, "Mallards", 113);
  // An unlabelled photo in the same day folder already has the place keyword.
  db.prepare("INSERT INTO AgLibraryKeywordImage VALUES (900, 1009, 106)").run();
  db.close();
}

const keywordRows = (catalog: string) => {
  const db = new DatabaseSync(catalog, { readOnly: true });
  try {
    return {
      links: db.prepare("SELECT image, tag FROM AgLibraryKeywordImage ORDER BY image, tag").all() as { image: number; tag: number }[],
      keywords: db.prepare("SELECT id_local AS id, name, parent, genealogy, lc_name FROM AgLibraryKeyword WHERE id_local > 200").all() as {
        id: number;
        name: string;
        parent: number;
        genealogy: string;
        lc_name: string;
      }[],
      counter: Number((db.prepare("SELECT value FROM Adobe_variablesTable WHERE name = 'Adobe_entityIDCounter'").get() as { value: number }).value),
    };
  } finally {
    db.close();
  }
};

before(() => {
  fx = makeFixture();
  addKeywords(fx.catalog);
  folder = `${path.join(fx.dir, "DSLR Photos").replaceAll("\\", "/")}/2026/5-18-2026-tommy-thompson/`;
  setLabels(["IMG-0", "IMG-1"], "Great Blue Heron");
  setLabels(["IMG-2"], "Ring-billed Gull");
  setLabels(["IMG-3"], "American Alligator");
  setLabels(["IMG-4"], "Mallard");
  setLabels(["IMG-5"], "(no animal)");
});
after(() => fx.cleanup());

test("names match across plurals, grey/gray and small typos", () => {
  const ks = ["Mallards", "Gery Heron", "Hooded Mergaser", "American Yellow Warbler"].map((name, id) => ({ id, name, parent: null, genealogy: "", path: [] }) as Keyword);
  assert.equal(keyName("Grey Heron's"), "gray heron");
  assert.equal(matchKeyword("Mallard", ks)?.name, "Mallards");
  assert.equal(matchKeyword("Hooded Merganser", ks)?.name, "Hooded Mergaser");
  assert.equal(matchKeyword("Yellow Warbler", ks)?.name, "American Yellow Warbler");
  assert.equal(matchKeyword("Canada Goose", ks), null);
  assert.equal(tripFolder("A:/DSLR Photos/2025/5-10-2025-tt/Small Birds/Oriole/"), "A:/DSLR Photos/2025/5-10-2025-tt/");
});

test("the plan uses existing keywords and puts new ones next to their relatives", () => {
  const plan = planKeywords(fx.catalog, [folder]);
  const by = Object.fromEntries(plan.species.map((s) => [s.label, s]));
  assert.equal(by["Great Blue Heron"]!.keyword?.id, 115);
  assert.equal(by["Mallard"]!.keyword?.id, 119);
  assert.equal(by["Ring-billed Gull"]!.keyword, null);
  assert.equal(by["Ring-billed Gull"]!.parent?.id, 116, "inside Gulls");
  assert.equal(by["American Alligator"]!.parent?.id, 117, "under Reptiles, not Birds");
  assert.deepEqual(plan.skipped, [{ label: "(no animal)", photos: 1 }]);
  assert.equal(plan.places.length, 1);
  assert.equal(plan.places[0]!.keyword?.id, 106);
  assert.equal(plan.places[0]!.source, "folder");
  assert.equal(plan.photos, 5);
  assert.equal(plan.adds, 10, "5 species links and 5 place links");
  assert.equal(plan.creates, 2);
});

test("a choice moves a new keyword or the place", () => {
  const plan = planKeywords(fx.catalog, [folder], { parents: { "Ring-billed Gull": 113 }, places: { [folder]: 105 } });
  assert.equal(plan.species.find((s) => s.label === "Ring-billed Gull")!.parent?.id, 113);
  assert.equal(plan.places[0]!.keyword?.id, 105);
  assert.equal(plan.places[0]!.source, "chosen");
});

test("nothing is written while Lightroom has the catalog open", async () => {
  fs.writeFileSync(`${fx.catalog}.lock`, "");
  try {
    await assert.rejects(writeKeywords(fx.catalog, [folder], {}, () => {}, { backupDir: path.join(fx.dir, "backups") }), /Quit Lightroom/);
  } finally {
    fs.rmSync(`${fx.catalog}.lock`);
  }
  assert.equal(keywordRows(fx.catalog).links.length, 1);
});

test("writing adds the keywords, backs up first, and undo takes them out again", async () => {
  const before = keywordRows(fx.catalog);
  const steps: string[] = [];
  const { record, file } = await writeKeywords(fx.catalog, [folder], {}, (p) => steps.push(p.step), { backupDir: path.join(fx.dir, "backups") });
  assert.ok(steps.includes("backup") && steps.at(-1) === "done");
  assert.ok(fs.existsSync(record.backup), "backup made");
  assert.equal(keywordRows(record.backup).links.length, before.links.length, "backup is from before the write");

  const now = keywordRows(fx.catalog);
  assert.equal(now.links.length, before.links.length + 10);
  assert.equal(now.counter, before.counter + 12, "2 keywords and 10 links");
  const gull = now.keywords.find((k) => k.name === "Ring-billed Gull")!;
  assert.equal(gull.parent, 116);
  assert.equal(gull.lc_name, "ring-billed gull");
  assert.match(gull.genealogy, new RegExp(`^/3100/3110/3111/3112/3113/3116/${String(gull.id).length}${gull.id}$`));
  assert.ok(now.links.some((l) => l.image === 1000 && l.tag === 115));
  assert.ok(now.links.some((l) => l.image === 1003 && l.tag === 106));
  assert.ok(!now.links.some((l) => l.image === 1005), "(no animal) is left alone");

  await assert.rejects(writeKeywords(fx.catalog, [folder], {}, () => {}, { backupDir: path.join(fx.dir, "backups") }), /Nothing to write/);

  assert.deepEqual(undoWrite(file), { removed: 10, keywords: 2 });
  assert.deepEqual(keywordRows(fx.catalog).links, before.links);
  assert.deepEqual(keywordRows(fx.catalog).keywords, []);
  assert.throws(() => undoWrite(file), /already been undone/);
});

test("picks and rejects are written as Lightroom flags, rejected photos get keywords too, and undo puts flags back", async () => {
  const { listPhotosUnder } = await import("../src/core/catalog.ts");
  const { getFlags, setFlags } = await import("../src/core/labels.ts");
  const photos = listPhotosUnder(fx.catalog, folder);
  const [rejected, picked] = [photos.find((p) => p.id === 1000)!, photos.find((p) => p.id === 1003)!];
  setFlags([rejected.global], -1);
  setFlags([picked.global], 1);
  const plan = planKeywords(fx.catalog, [folder]);
  assert.deepEqual(plan.flags, { picks: 1, rejects: 1, clears: 0 });

  const pick = (id: number) => {
    const db = new DatabaseSync(fx.catalog, { readOnly: true });
    try {
      return Number((db.prepare("SELECT pick FROM Adobe_images WHERE id_local = ?").get(id) as { pick: number }).pick);
    } finally {
      db.close();
    }
  };
  const { record, file } = await writeKeywords(fx.catalog, [folder], {}, () => {}, { backupDir: path.join(fx.dir, "backups") });
  assert.equal(pick(1000), -1);
  assert.equal(pick(1003), 1);
  assert.equal(record.flags!.length, 2);
  assert.ok(keywordRows(fx.catalog).links.some((l) => l.image === 1000), "a rejected photo gets its keywords too");
  assert.deepEqual(getFlags([rejected.global, picked.global]), {}, "written, so nothing left to write");

  undoWrite(file);
  assert.equal(pick(1000), 0);
  assert.equal(pick(1003), 0);
});

test("an unchecked catalog version is refused", async () => {
  const db = new DatabaseSync(fx.catalog);
  db.prepare("UPDATE Adobe_variablesTable SET value = '1600000' WHERE name = 'Adobe_DBVersion'").run();
  db.close();
  try {
    await assert.rejects(writeKeywords(fx.catalog, [folder], {}, () => {}, { backupDir: path.join(fx.dir, "backups") }), /version 1600000/);
  } finally {
    const db2 = new DatabaseSync(fx.catalog);
    db2.prepare("UPDATE Adobe_variablesTable SET value = '1504001' WHERE name = 'Adobe_DBVersion'").run();
    db2.close();
  }
});

test("a lock left by a Lightroom that is no longer running doesn't count; one that may be live does", () => {
  const lock = path.join(fx.dir, "check.lock");
  const lr = "C:\\Program Files\\Adobe\\Adobe Lightroom Classic\\Lightroom.exe\r\n23652\r\n";
  try {
    fs.writeFileSync(lock, lr);
    assert.equal(staleLock(lock, () => null), true, "the process is gone");
    assert.equal(staleLock(lock, () => "notepad.exe"), true, "the id now belongs to another program");
    assert.equal(staleLock(lock, () => "Lightroom.exe"), false, "Lightroom is still running");
    assert.equal(
      staleLock(lock, () => {
        throw new Error("tasklist failed");
      }),
      false,
      "can't tell: still open",
    );
    fs.writeFileSync(lock, "");
    assert.equal(staleLock(lock, () => null), false, "no process named: still open");
  } finally {
    fs.rmSync(lock, { force: true });
  }
});

test("clearing Lightroom's helper cache deletes only that folder, and only with Lightroom closed", async () => {
  const { clearHelperCache, helperCache } = await import("../src/core/keywords.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lbm-cache-"));
  const catalog = path.join(dir, "Main Catalog.lrcat");
  fs.writeFileSync(catalog, "");
  const cache = helperCache(catalog);
  assert.equal(cache, path.join(dir, "Main Catalog Helper.lrdata"));
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, "helper.db"), "x");
  fs.mkdirSync(path.join(dir, "Main Catalog Previews.lrdata"));
  // Lightroom has it open: a lock it can't tell is stale.
  fs.writeFileSync(`${catalog}.lock`, "");
  assert.throws(() => clearHelperCache(catalog), /Quit Lightroom/);
  assert.ok(fs.existsSync(cache));
  fs.rmSync(`${catalog}.lock`);
  assert.deepEqual(clearHelperCache(catalog), { cleared: true, folder: cache });
  assert.ok(!fs.existsSync(cache));
  assert.ok(fs.existsSync(catalog) && fs.existsSync(path.join(dir, "Main Catalog Previews.lrdata")), "nothing else goes");
  assert.equal(clearHelperCache(catalog).cleared, false);
  fs.rmSync(dir, { recursive: true });
});

test("keywords go where the setting says, and missing ones (the top, the group) are made once and undone", async () => {
  const { saveKeywordRoots, keywordRoots } = await import("../src/core/keywords.ts");
  const { loadSettings, saveSettings } = await import("../src/core/config.ts");
  const fx2 = makeFixture();
  try {
    addKeywords(fx2.catalog);
    const day = `${path.join(fx2.dir, "DSLR Photos").replaceAll("\\", "/")}/2026/5-18-2026-tommy-thompson/`;
    // Nothing chosen: this catalog's own layout.
    assert.deepEqual(keywordRoots(), { animals: ["Wildlife"], places: ["Places"] }, "a catalog without that layout gets the default");
    saveKeywordRoots({ animals: "Subjects › Animals", places: "1. WHERE" });
    const plan = planKeywords(fx2.catalog, [day]);
    const heron = plan.species.find((s) => s.label === "Great Blue Heron")!;
    assert.equal(heron.keyword, null, "the old Wildlife tree isn't looked in any more");
    assert.deepEqual([heron.parent?.id, heron.create], [100, ["Subjects", "Animals", "Birds"]]);
    assert.deepEqual(plan.species.find((s) => s.label === "American Alligator")!.create, ["Subjects", "Animals", "Reptiles"]);
    assert.equal(plan.creates, 4 + 4, "four species, and Subjects, Animals, Birds and Reptiles once each");
    const before = keywordRows(fx2.catalog);
    const { file } = await writeKeywords(fx2.catalog, [day], {}, () => {}, { backupDir: path.join(fx2.dir, "backups") });
    const made = keywordRows(fx2.catalog).keywords;
    const byName = Object.fromEntries(made.map((k) => [k.name, k]));
    assert.equal(made.filter((k) => k.name === "Birds").length, 1, "one Birds for every bird");
    assert.equal(byName["Subjects"]!.parent, 100);
    assert.equal(byName["Animals"]!.parent, byName["Subjects"]!.id);
    assert.equal(byName["Birds"]!.parent, byName["Animals"]!.id);
    assert.equal(byName["Great Blue Heron"]!.parent, byName["Birds"]!.id);
    assert.equal(byName["Birds"]!.genealogy, `${byName["Animals"]!.genealogy}/${String(byName["Birds"]!.id).length}${byName["Birds"]!.id}`);
    // The place is still found under 1. WHERE.
    assert.ok(keywordRows(fx2.catalog).links.some((l) => l.tag === 106 && l.image !== 1009));
    undoWrite(file);
    assert.deepEqual(keywordRows(fx2.catalog).keywords, before.keywords, "every keyword made is gone again");
  } finally {
    const s = loadSettings();
    delete s.keywords;
    saveSettings(s);
    fx2.cleanup();
  }
});

test("a photo relabelled from iNaturalist loses its old species keyword at the next write, and undo puts it back", async () => {
  const { addReplaced, replacedNames } = await import("../src/core/labels.ts");
  const fx2 = makeFixture();
  try {
    addKeywords(fx2.catalog);
    const day = `${path.join(fx2.dir, "DSLR Photos").replaceAll("\\", "/")}/2026/5-18-2026-tommy-thompson/`;
    const db = new DatabaseSync(fx2.catalog);
    // IMG-0 (image 1000) has the heron keyword from before.
    db.prepare("INSERT INTO AgLibraryKeywordImage VALUES (901, 1000, 115)").run();
    db.close();
    setLabels(["IMG-0"], "Great Egret");
    addReplaced(["IMG-0"], "Great Blue Heron");
    const plan = planKeywords(fx2.catalog, [day]);
    assert.deepEqual(plan.removes.map((r) => [r.label, r.keyword.id, r.photos]), [["Great Blue Heron", 115, 1]]);
    const { file } = await writeKeywords(fx2.catalog, [day], {}, () => {}, { backupDir: path.join(fx2.dir, "backups") });
    const links = () => keywordRows(fx2.catalog).links.filter((l) => l.image === 1000).map((l) => l.tag);
    assert.ok(!links().includes(115), "the heron keyword is off");
    assert.equal(replacedNames(["IMG-0"]).size, 0, "nothing left to take off");
    // IMG-1 is still a heron: its keyword stays.
    assert.ok(keywordRows(fx2.catalog).links.some((l) => l.image === 1001 && l.tag === 115));
    undoWrite(file);
    assert.ok(links().includes(115), "undo puts it back");
  } finally {
    setLabels(["IMG-0"], "Great Blue Heron");
    fx2.cleanup();
  }
});
