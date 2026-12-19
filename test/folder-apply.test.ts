import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { applyFolderChanges, listFolderWrites, undoFolderBatch } from "../src/core/folder-apply.ts";
import { planCatalogFolders } from "../src/core/folders.ts";
import { setLabels } from "../src/core/labels.ts";
import { makeFixture } from "./fixtures.ts";
import type { Fixture } from "./fixtures.ts";

let fx: Fixture;
let day: string;

/** The fixture's day folder, plus what applying needs: Lightroom's counter and version, sidecars, a "Ducks" folder and a stack. */
before(() => {
  fx = makeFixture();
  day = path.join(fx.dir, "DSLR Photos", "2026", "5-18-2026-tommy-thompson");
  const db = new DatabaseSync(fx.catalog);
  db.exec(`
    CREATE TABLE Adobe_variablesTable (id_local INTEGER PRIMARY KEY, id_global UNIQUE NOT NULL, name, type, value NOT NULL DEFAULT '');
    INSERT INTO Adobe_variablesTable VALUES (1, 'V1', 'Adobe_entityIDCounter', NULL, 5000), (2, 'V2', 'Adobe_DBVersion', NULL, '1504001');
    ALTER TABLE AgLibraryFile ADD COLUMN sidecarExtensions;
    ALTER TABLE AgLibraryFile ADD COLUMN idx_filename;
    ALTER TABLE AgLibraryFile ADD COLUMN lc_idx_filename;
    UPDATE AgLibraryFile SET idx_filename = baseName || '.' || extension, lc_idx_filename = lower(baseName || '.' || extension);
    CREATE UNIQUE INDEX index_AgLibraryFile_nameAndFolder ON AgLibraryFile (lc_idx_filename, folder);
    CREATE TABLE AgLibraryFolderStackImage (id_local INTEGER PRIMARY KEY, collapsed INTEGER NOT NULL DEFAULT 0, image INTEGER NOT NULL DEFAULT 0, position NOT NULL DEFAULT '', stack INTEGER NOT NULL DEFAULT 0);
    INSERT INTO AgLibraryFolder VALUES (12, 'F12', NULL, '2026/5-18-2026-tommy-thompson/Ducks/', 1);
    UPDATE AgLibraryFile SET folder = 12 WHERE id_local IN (108, 109);
    UPDATE AgLibraryFile SET sidecarExtensions = 'xmp' WHERE id_local = 100;
    INSERT INTO AgLibraryFolderStackImage (image, stack) VALUES (1007, 1), (1006, 1);
  `);
  db.close();
  fs.mkdirSync(path.join(day, "Ducks"));
  for (const n of ["A9300009", "A9300010"]) fs.renameSync(path.join(day, `${n}.ARW`), path.join(day, "Ducks", `${n}.ARW`));
  fs.writeFileSync(path.join(day, "A9300001.xmp"), "<x/>");
  // Mallards loose and in Ducks; bears loose; a stack of a bear and an unlabelled photo; the rest unlabelled.
  setLabels(["IMG-0", "IMG-1", "IMG-2", "IMG-8", "IMG-9"], "Mallard");
  setLabels(["IMG-3", "IMG-4", "IMG-7"], "Brown Bear");
});
after(() => fx.cleanup());

const where = (file: number) => {
  const db = new DatabaseSync(fx.catalog, { readOnly: true });
  try {
    return (db.prepare("SELECT d.pathFromRoot AS p FROM AgLibraryFile f JOIN AgLibraryFolder d ON d.id_local = f.folder WHERE f.id_local = ?").get(file) as { p: string }).p;
  } finally {
    db.close();
  }
};
const DAY = "2026/5-18-2026-tommy-thompson/";

test("the plan: Ducks (no keyword tree here, so a name of its own) moves into Mallard, loose mallards and bears move in, the bear stacked with an unlabelled photo stays", () => {
  const plan = planCatalogFolders(fx.catalog, [`${path.join(fx.dir, "DSLR Photos").replaceAll("\\", "/")}/2026/`]);
  assert.deepEqual(plan.nests.map((n) => [path.basename(n.folder), path.basename(n.into)]), [["Ducks", "Mallard"]]);
  assert.deepEqual(plan.moves.map((m) => [m.species, m.photos]).sort(), [["Brown Bear", 2], ["Mallard", 3]]);
  assert.equal(plan.stacked, 1);
});

test("applies in batches, checks each, and undoes them newest first", async () => {
  const root = `${path.join(fx.dir, "DSLR Photos").replaceAll("\\", "/")}/2026/`;
  const seen: string[] = [];
  const records = await applyFolderChanges(fx.catalog, [root], 2, (p) => seen.push(`${p.step}:${p.batch}`), { backupDir: path.join(fx.dir, "backups") });
  // Ducks (2 photos) alone, then 2 mallards, then 1 mallard + 1 bear, then the last bear.
  assert.ok(records.length >= 3, `batches: ${records.length}`);
  assert.ok(seen.includes("backup:1") && !seen.includes("backup:2"), "backed up once, before the first batch");
  assert.ok(seen.includes("check:1"));
  assert.equal(where(108), `${DAY}Mallard/Ducks/`);
  assert.equal(where(100), `${DAY}Mallard/`);
  assert.equal(where(103), `${DAY}Brown Bear/`);
  assert.equal(where(107), DAY, "the stacked photo stays");
  assert.equal(where(105), DAY, "unlabelled photos stay");
  assert.ok(fs.existsSync(path.join(day, "Mallard", "A9300001.ARW")));
  assert.ok(fs.existsSync(path.join(day, "Mallard", "A9300001.xmp")), "the sidecar moves with it");
  assert.ok(fs.existsSync(path.join(day, "Mallard", "Ducks", "A9300009.ARW")), "Ducks moved in, name and all");
  assert.ok(!fs.existsSync(path.join(day, "Ducks")));
  assert.ok(fs.existsSync(path.join(day, "Brown Bear", "A9300004.ARW")));
  assert.equal(planCatalogFolders(fx.catalog, [root]).moves.length, 0, "nothing left to do");

  const writes = listFolderWrites();
  assert.throws(() => undoFolderBatch(writes[writes.length - 1]!.file), /newest first/);
  for (const w of writes) undoFolderBatch(w.file);
  assert.equal(where(108), `${DAY}Ducks/`);
  assert.equal(where(100), DAY);
  assert.equal(where(103), DAY);
  assert.ok(fs.existsSync(path.join(day, "A9300001.ARW")) && fs.existsSync(path.join(day, "A9300001.xmp")));
  assert.ok(fs.existsSync(path.join(day, "Ducks", "A9300009.ARW")));
  assert.ok(!fs.existsSync(path.join(day, "Mallard")) && !fs.existsSync(path.join(day, "Brown Bear")), "folders it made are gone again");
});

test("a failure partway through a batch rolls the catalog back and puts every file back", async () => {
  const root = `${path.join(fx.dir, "DSLR Photos").replaceAll("\\", "/")}/2026/`;
  // Batch 1 makes Mallard, moves Ducks into it, then the first loose mallard and its sidecar: stop after 3 steps.
  await assert.rejects(applyFolderChanges(fx.catalog, [root], 10, () => {}, { backupDir: path.join(fx.dir, "backups"), failAfter: 3 }), /Nothing was changed/);
  assert.equal(where(108), `${DAY}Ducks/`);
  assert.equal(where(100), DAY);
  assert.ok(fs.existsSync(path.join(day, "Ducks", "A9300009.ARW")));
  assert.ok(fs.existsSync(path.join(day, "A9300001.ARW")) && fs.existsSync(path.join(day, "A9300001.xmp")));
  assert.ok(!fs.existsSync(path.join(day, "Mallard")));
  const db = new DatabaseSync(fx.catalog, { readOnly: true });
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM AgLibraryFolder WHERE pathFromRoot LIKE '%Mallard%'").get() as { n: number }).n, 0);
  db.close();
});

test("a name already taken in the target gets the next free one, on disk and in the catalog, and undo puts it back", async () => {
  const root = `${path.join(fx.dir, "DSLR Photos").replaceAll("\\", "/")}/2026/`;
  fs.mkdirSync(path.join(day, "Brown Bear"));
  fs.writeFileSync(path.join(day, "Brown Bear", "A9300004.ARW"), "someone else's");
  const db = new DatabaseSync(fx.catalog);
  db.exec("INSERT INTO AgLibraryFolder VALUES (13, 'F13', NULL, '2026/5-18-2026-tommy-thompson/Brown Bear/', 1)");
  db.close();
  const before = fs.readFileSync(path.join(day, "A9300004.ARW"));
  const records = await applyFolderChanges(fx.catalog, [root], 10, () => {}, { backupDir: path.join(fx.dir, "backups") });
  assert.equal(where(103), `${DAY}Brown Bear/`);
  const row = () => {
    const c = new DatabaseSync(fx.catalog, { readOnly: true });
    try {
      return c.prepare("SELECT baseName, idx_filename AS idx, lc_idx_filename AS lc FROM AgLibraryFile WHERE id_local = 103").get() as { baseName: string; idx: string; lc: string };
    } finally {
      c.close();
    }
  };
  assert.deepEqual({ ...row() }, { baseName: "A9300004-1", idx: "A9300004-1.ARW", lc: "a9300004-1.arw" });
  assert.deepEqual(fs.readFileSync(path.join(day, "Brown Bear", "A9300004-1.ARW")), before);
  assert.equal(fs.readFileSync(path.join(day, "Brown Bear", "A9300004.ARW"), "utf8"), "someone else's");
  assert.equal(records.reduce((t, r) => t + (r.summary.renamedFiles ?? 0), 0), 1);
  // Undo, newest first: the photo comes back under its own name; the other file is untouched.
  for (const w of listFolderWrites().filter((w) => w.record.run === records[0]!.run)) undoFolderBatch(w.file);
  assert.equal(where(103), DAY);
  assert.equal(row().baseName, "A9300004");
  assert.deepEqual(fs.readFileSync(path.join(day, "A9300004.ARW")), before);
  assert.equal(fs.readFileSync(path.join(day, "Brown Bear", "A9300004.ARW"), "utf8"), "someone else's");
});

test("refuses while Lightroom has the catalog open", async () => {
  fs.writeFileSync(`${fx.catalog}.lock`, "");
  try {
    await assert.rejects(applyFolderChanges(fx.catalog, [`${path.join(fx.dir, "DSLR Photos").replaceAll("\\", "/")}/2026/`], 10), /Lightroom has this catalog open/);
  } finally {
    fs.rmSync(`${fx.catalog}.lock`);
  }
});

test("a run lets the server answer between batches, so progress can be polled", async () => {
  const root = `${path.join(fx.dir, "DSLR Photos").replaceAll("\\", "/")}/2026/`;
  let polls = 0;
  const timer = setInterval(() => polls++, 0);
  const seen: number[] = [];
  let records;
  try {
    records = await applyFolderChanges(fx.catalog, [root], 1, (p) => p.step === "batch" && seen.push(polls), { backupDir: path.join(fx.dir, "backups") });
  } finally {
    clearInterval(timer);
  }
  assert.ok(records.length >= 3, `batches: ${records.length}`);
  // The poll counter moved on while batches ran, not only once the run was over.
  assert.ok(new Set(seen).size >= records.length - 1, `polls seen during batches: ${[...new Set(seen)].join(", ")}`);
  for (const w of listFolderWrites().filter((w) => w.record.run === records[0]!.run)) undoFolderBatch(w.file);
});
