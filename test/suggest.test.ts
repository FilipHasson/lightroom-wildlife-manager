import assert from "node:assert/strict";
import path from "node:path";
import { after, test } from "node:test";
import { listPhotos } from "../src/core/catalog.ts";
import { closeLabels, getSuggestions } from "../src/core/labels.ts";
import { birdName, jobState, startSuggest } from "../src/core/suggest.ts";
import { makeFixture } from "./fixtures.ts";

after(() => closeLabels());

const fake: [string, string[]] = [process.execPath, [path.join(import.meta.dirname, "fake-worker.mjs")]];

async function finished() {
  for (let i = 0; i < 200 && jobState().running; i++) await new Promise((r) => setTimeout(r, 25));
  return jobState();
}

test("common names are written the way field guides write them", () => {
  assert.equal(birdName("yellow warbler", "Setophaga petechia"), "Yellow Warbler");
  assert.equal(birdName("Red-tailed hawk", "Buteo jamaicensis"), "Red-tailed Hawk");
  assert.equal(birdName("Wilson's warbler", "Cardellina pusilla"), "Wilson's Warbler");
  assert.equal(birdName("", "Turdus migratorius"), "Turdus migratorius");
});

test("a suggest job stores detections and burst guesses, and reports progress", async () => {
  const fx = makeFixture();
  try {
    startSuggest({ catalog: fx.catalog, folders: [{ id: fx.folderId, region: null }], gap: 10, command: fake });
    assert.throws(() => startSuggest({ catalog: fx.catalog, folders: [{ id: fx.folderId, region: null }], gap: 10, command: fake }), /Already/);
    const job = await finished();
    assert.equal(job.error, null);
    assert.equal(job.done, 10);
    assert.equal(job.total, 10);
    assert.deepEqual(job.overall, { done: 10, total: 10 }, "the whole run counts in photos, finished folders whole");
    assert.ok(job.finishedAt);
    assert.deepEqual(job.log, ["fake worker log line"]);

    const photos = listPhotos(fx.catalog, fx.folderId);
    const s = getSuggestions(photos.map((p) => p.global));
    // Bursts at 10 s: [0-3], [4-5], [6], [7-9]; the last has no bird.
    assert.equal(s[photos[0]!.global]!.top![0]!.name, "Barn Swallow");
    assert.equal(s[photos[0]!.global]!.used, true);
    assert.equal(s[photos[1]!.global]!.used, false);
    assert.equal(s[photos[6]!.global]!.top![0]!.p, 0.86);
    assert.equal(s[photos[9]!.global]!.bird, null);
    assert.equal(s[photos[9]!.global]!.top, null);
  } finally {
    fx.cleanup();
  }
});

test("a worker that can't start ends the job with a readable error", async () => {
  const fx = makeFixture();
  try {
    startSuggest({ catalog: fx.catalog, folders: [{ id: fx.folderId, region: null }], gap: 1, command: ["definitely-not-a-command-xyz", []] });
    const job = await finished();
    assert.equal(job.running, false);
    assert.match(job.error ?? "", /uv|ENOENT|not/i);
  } finally {
    fx.cleanup();
  }
});

test("several folders run through one worker, in order, each saved as it finishes", async () => {
  const fx = makeFixture();
  try {
    // A second folder holding copies of three of the photos.
    const { DatabaseSync } = await import("node:sqlite");
    const fs = await import("node:fs");
    const dir = path.join(fx.dir, "DSLR Photos", "2026", "5-19-2026-high-park");
    fs.mkdirSync(dir);
    const db = new DatabaseSync(fx.catalog);
    db.prepare("INSERT INTO AgLibraryFolder VALUES (12, 'F12', 10, '2026/5-19-2026-high-park/', 1)").run();
    for (let i = 0; i < 3; i++) {
      fs.copyFileSync(path.join(fx.dir, "DSLR Photos", "2026", "5-18-2026-tommy-thompson", `A930000${i + 1}.ARW`), path.join(dir, `B${i}.ARW`));
      db.prepare("INSERT INTO AgLibraryFile VALUES (?, ?, ?, 'ARW', 12)").run(300 + i, `FILEB${i}`, `B${i}`);
      db.prepare("INSERT INTO Adobe_images VALUES (?, ?, ?, NULL, 'AB', 0, NULL, ?, 'RAW')").run(3000 + i, `IMGB-${i}`, `2026-05-19T07:00:0${i}`, 300 + i);
    }
    db.close();

    startSuggest({ catalog: fx.catalog, folders: [{ id: 11, region: null }, { id: 12, region: null }], gap: 10, command: fake });
    assert.deepEqual(jobState().folders.map((f) => f.path.split("/").at(-2)), ["5-18-2026-tommy-thompson", "5-19-2026-high-park"]);
    const job = await finished();
    assert.equal(job.error, null);
    assert.deepEqual(job.folders.map((f) => f.status), ["done", "done"]);
    assert.equal(job.folderId, 12);

    // Both folders' guesses are stored against their own photos.
    const second = listPhotos(fx.catalog, 12);
    const s = getSuggestions(second.map((p) => p.global));
    // One burst, the last, which has no bird in the fake: detected and stored, no guess.
    assert.deepEqual(Object.keys(s).sort(), ["IMGB-0", "IMGB-1", "IMGB-2"]);
    assert.equal(s["IMGB-0"]!.bird, null);
    assert.ok(getSuggestions(["IMG-0"])["IMG-0"]!.top);
  } finally {
    fx.cleanup();
  }
});

test("a stopped worker closing late doesn't fail the next scan", async () => {
  const { startSuggest, stopSuggest, jobState } = await import("../src/core/suggest.ts");
  const { makeFixture } = await import("./fixtures.ts");
  const path = await import("node:path");
  const fx = makeFixture();
  try {
    // A worker that ignores its job and lingers, then a normal one.
    const slow: [string, string[]] = [process.execPath, ["-e", "setTimeout(() => {}, 600)"]];
    startSuggest({ catalog: fx.catalog, folders: [{ id: fx.folderId, region: null }], gap: 10, command: slow });
    await new Promise((r) => setTimeout(r, 100));
    stopSuggest();
    const fake: [string, string[]] = [process.execPath, [path.join(import.meta.dirname, "fake-worker.mjs")]];
    startSuggest({ catalog: fx.catalog, folders: [{ id: fx.folderId, region: null }], gap: 10, command: fake });
    for (let i = 0; i < 200 && jobState().running; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(jobState().error, null);
  } finally {
    fx.cleanup();
  }
});

test("photos labelled No animal (or Person, Plant) are left out of a scan and count as done", async () => {
  const { setLabels, doneWithScan } = await import("../src/core/labels.ts");
  const fx = makeFixture();
  try {
    const photos = listPhotos(fx.catalog, fx.folderId);
    setLabels([photos[2]!.global], "(no animal)", "you");
    setLabels([photos[3]!.global], "Person", "you");
    setLabels([photos[4]!.global], "Barn Swallow", "you");
    startSuggest({ catalog: fx.catalog, folders: [{ id: fx.folderId, region: null }], gap: 10, command: fake });
    const job = await finished();
    assert.equal(job.error, null);
    // 10 photos; the No animal and Person ones never reach the worker, the Barn Swallow one does.
    assert.equal(job.total, 8);
    assert.equal(job.done, 8);
    const done = doneWithScan();
    assert.ok(photos.every((p) => done.has(p.global)));
  } finally {
    fx.cleanup();
  }
});

test("scanning again with onlyMissing sends just the photos that have no suggestion yet", async () => {
  const fx = makeFixture();
  try {
    startSuggest({ catalog: fx.catalog, folders: [{ id: fx.folderId, region: null }], gap: 10, command: fake });
    assert.equal((await finished()).error, null);
    // A photo added to the folder since (or one a scan couldn't read then).
    const { DatabaseSync } = await import("node:sqlite");
    const fs = await import("node:fs");
    const folder = path.join(fx.dir, "DSLR Photos", "2026", "5-18-2026-tommy-thompson");
    fs.copyFileSync(path.join(folder, "A9300001.ARW"), path.join(folder, "NEW1.ARW"));
    const db = new DatabaseSync(fx.catalog);
    db.prepare("INSERT INTO AgLibraryFile VALUES (500, 'FILE-new', 'NEW1', 'ARW', 11)").run();
    db.prepare("INSERT INTO Adobe_images VALUES (5000, 'IMG-new', '2026-05-18T09:00:00', NULL, 'AB', 0, NULL, 500, 'RAW')").run();
    db.close();

    startSuggest({ catalog: fx.catalog, folders: [{ id: fx.folderId, region: null, onlyMissing: true }], gap: 10, command: fake });
    const job = await finished();
    assert.equal(job.error, null);
    assert.equal(job.total, 1, "only the new photo");
    assert.ok(getSuggestions(["IMG-new"])["IMG-new"]);
  } finally {
    fx.cleanup();
  }
});
