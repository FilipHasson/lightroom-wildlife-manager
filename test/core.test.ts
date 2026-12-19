import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { groupBursts } from "../src/core/bursts.ts";
import { captureMs, listFolders, listPhotos } from "../src/core/catalog.ts";
import { burstJoins, closeLabels, getLabels, setBurstJoins, setLabels, usedSpecies } from "../src/core/labels.ts";
import { canDecode, decodedFor, previewSource, readPreview } from "../src/core/previews.ts";
import { fakeJpeg, fakeRaw, makeFixture, SHOTS } from "./fixtures.ts";

after(() => closeLabels());

test("bursts split where the gap between shots is longer than the limit", () => {
  const times = SHOTS.map((s) => s * 1000);
  assert.deepEqual(
    groupBursts(times, 10).map((b) => [b.first, b.count]),
    [
      [0, 4],
      [4, 2],
      [6, 1],
      [7, 3],
    ],
  );
  assert.equal(groupBursts(times, 1000).length, 1);
  assert.deepEqual(groupBursts([], 10), []);
  // A photo with no capture time stands alone.
  assert.deepEqual(groupBursts([0, null, 1000], 10).map((b) => b.count), [1, 1, 1]);
  // The cover is the middle frame.
  assert.equal(groupBursts(times, 10)[0]!.cover, 1);
});

test("capture times without a zone compare as the same clock", () => {
  assert.equal(captureMs("2026-05-18T07:00:10")! - captureMs("2026-05-18T07:00:00")!, 10_000);
  assert.equal(captureMs("2026-05-18T07:00:00.5")! - captureMs("2026-05-18T07:00:00")!, 500);
  assert.equal(captureMs(null), null);
  assert.equal(captureMs("not a date"), null);
});

test("previews come out of the raw file by size", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lbm-raw-"));
  try {
    const three = path.join(dir, "a.ARW");
    fs.writeFileSync(three, fakeRaw({ thumb: fakeJpeg(40, 1), preview: fakeJpeg(200, 2), full: fakeJpeg(900, 3) }));
    assert.equal(readPreview(three, "thumb")!.length, 40);
    assert.equal(readPreview(three, "preview")!.length, 200);
    assert.equal(readPreview(three, "full")!.length, 900);

    // Older bodies have no full-size JPEG: the preview stands in for it.
    const two = path.join(dir, "b.ARW");
    fs.writeFileSync(two, fakeRaw({ thumb: fakeJpeg(40, 1), preview: fakeJpeg(200, 2) }));
    assert.equal(readPreview(two, "full")!.length, 200);
    assert.equal(readPreview(two, "preview")!.length, 200);

    const jpg = path.join(dir, "c.jpg");
    fs.writeFileSync(jpg, fakeJpeg(50, 4));
    assert.equal(readPreview(jpg, "thumb")!.length, 50);

    const video = path.join(dir, "d.m2ts");
    fs.writeFileSync(video, "x");
    assert.equal(readPreview(video, "preview"), null);

    const junk = path.join(dir, "e.ARW");
    fs.writeFileSync(junk, "not a tiff at all");
    assert.equal(readPreview(junk, "preview"), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the catalog gives folders with photos and their photos in capture order", () => {
  const fx = makeFixture();
  try {
    const folders = listFolders(fx.catalog);
    assert.equal(folders.length, 1, "folders without photos are left out");
    assert.equal(folders[0]!.photos, SHOTS.length, "virtual copies and videos are not counted");
    assert.match(folders[0]!.path, /DSLR Photos\/2026\/5-18-2026-tommy-thompson\/$/);

    const photos = listPhotos(fx.catalog, fx.folderId);
    assert.equal(photos.length, SHOTS.length);
    assert.equal(photos[0]!.name, "A9300001.ARW");
    assert.ok(fs.existsSync(photos[0]!.file));
    assert.equal(photos[4]!.time! - photos[0]!.time!, 30_000);
    assert.equal(readPreview(photos[0]!.file, "preview")!.length, 200);
  } finally {
    fx.cleanup();
  }
});

test("a catalog is opened read-only and never changed", () => {
  const fx = makeFixture();
  try {
    const before = fs.readFileSync(fx.catalog);
    listFolders(fx.catalog);
    listPhotos(fx.catalog, fx.folderId);
    assert.deepEqual(fs.readFileSync(fx.catalog), before);
    assert.throws(() => listFolders(path.join(fx.dir, "nope.lrcat")), /no catalog/);
    const notCatalog = path.join(fx.dir, "other.db");
    fs.writeFileSync(notCatalog, "");
    assert.throws(() => listFolders(notCatalog), /doesn't look like a Lightroom Classic catalog/);
  } finally {
    fx.cleanup();
  }
});

test("labels are set, replaced and cleared per photo", () => {
  setLabels(["a", "b", "c"], "Red-tailed Hawk");
  setLabels(["c"], "Cooper's Hawk");
  setLabels(["d"], "(no animal)");
  let labels = getLabels(["a", "b", "c", "d", "e"]);
  assert.equal(labels.a!.species, "Red-tailed Hawk");
  assert.equal(labels.c!.species, "Cooper's Hawk");
  assert.equal(labels.a!.source, "you");
  assert.equal(labels.e, undefined);
  assert.deepEqual(usedSpecies(), ["Red-tailed Hawk", "Cooper's Hawk"], "most used first, no-bird left out");

  setLabels(["a", "b"], "  ");
  labels = getLabels(["a", "b", "c"]);
  assert.equal(labels.a, undefined);
  assert.equal(labels.c!.species, "Cooper's Hawk");

  // More photos than SQLite allows as parameters in one statement.
  const many = Array.from({ length: 1500 }, (_, i) => `m${i}`);
  setLabels(many, "Mallard");
  assert.equal(Object.keys(getLabels(many)).length, 1500);
});

test("a file with no preview inside is read from the JPEG the worker decoded, kept in the app's folder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lbm-decoded-"));
  try {
    // A denoised DNG: a TIFF with image data and no JPEG.
    const dng = path.join(dir, "DSC0001.dng");
    fs.writeFileSync(dng, Buffer.from([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    assert.equal(readPreview(dng, "preview"), null);
    assert.equal(previewSource(dng, "full"), null);
    assert.ok(canDecode(dng));
    assert.ok(!canDecode(path.join(dir, "C0001.MP4")), "videos are never decoded");

    const where = decodedFor(dng);
    assert.ok(!where.full.startsWith(dir), "never written next to the photo");
    fs.mkdirSync(path.dirname(where.full), { recursive: true });
    fs.writeFileSync(where.preview, fakeJpeg(300, 5));
    fs.writeFileSync(where.full, fakeJpeg(900, 6));
    assert.equal(readPreview(dng, "thumb")!.length, 300);
    assert.equal(readPreview(dng, "full")!.length, 900);
    assert.deepEqual(previewSource(dng, "full"), { file: where.full, span: [0, 900] });

    // Saved again (say, denoised again): decoded again, under a new name.
    fs.appendFileSync(dng, Buffer.alloc(4));
    assert.notEqual(decodedFor(dng).full, where.full);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bursts you combine stay one burst whatever the gap, and split back", () => {
  const t = [0, 1_000, 60_000, 61_000, 200_000];
  assert.deepEqual(groupBursts(t, 10).map((b) => b.count), [2, 2, 1]);
  assert.deepEqual(groupBursts(t, 10, [false, false, true, false, true]).map((b) => b.count), [5], "joined photos stay with the one before");

  setBurstJoins(["J1", "J2", "J3"], true);
  assert.deepEqual([...burstJoins(["J1", "J2", "J3", "J4"])].sort(), ["J2", "J3"], "the first photo starts the burst");
  setBurstJoins(["J1", "J2", "J3"], false);
  assert.equal(burstJoins(["J1", "J2", "J3"]).size, 0);
});
