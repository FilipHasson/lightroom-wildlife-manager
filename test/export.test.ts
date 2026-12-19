import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { exifDate, exportName, exportPhotos, exportSettings, freeName, renderCommand, saveExportSettings, stopRenderer } from "../src/core/export.ts";
import { lwmId, lwmNote, readLwmIds } from "../src/core/lwm-id.ts";
import { getEdits, labelsVersion, setEdits, setLabels } from "../src/core/labels.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lbm-export-"));
after(() => {
  stopRenderer();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("file names come from the pattern, with nothing Windows refuses", () => {
  const photo = { species: "Atlantic Puffin", captureTime: "2025-08-24T18:09:30", name: "DSC09021.ARW" };
  assert.equal(exportName("{species} {date}", photo), "Atlantic Puffin 2025-08-24");
  assert.equal(exportName("{species} {date} {time} {original}", photo), "Atlantic Puffin 2025-08-24 18-09-30 DSC09021");
  assert.equal(exportName("{species}: what?", { ...photo, species: "Rock/Feral Pigeon" }), "RockFeral Pigeon what");
});

test("a name in use gets -1, -2…, counting the export's own names", () => {
  fs.writeFileSync(path.join(dir, "Mallard 2025-01-01.jpg"), "there already");
  const taken = new Set<string>();
  assert.equal(freeName(dir, "Mallard 2025-01-01", taken), "Mallard 2025-01-01-1.jpg");
  assert.equal(freeName(dir, "Mallard 2025-01-01", taken), "Mallard 2025-01-01-2.jpg");
  assert.equal(freeName(dir, "Bald Eagle", taken), "Bald Eagle.jpg");
});

test("an LWM ID never changes, and is read back from notes with anything around it", () => {
  // Fixed for good: IDs like these are on iNaturalist.
  assert.equal(lwmId("4CA543CE-1327-4E1D-9D9F-D7EF204C3D31"), "9Q2CX8V4ZK");
  const [a, b] = [lwmId("A"), lwmId("B")];
  assert.notEqual(a, b);
  assert.deepEqual(readLwmIds(`Seen from the dock.\n\n${lwmNote("A")}, ${lwmNote("B").toLowerCase()} ${lwmNote("A")}`), [a, b]);
  assert.deepEqual(readLwmIds("LWM ID pending"), []);
  assert.deepEqual(readLwmIds(null), []);
});

test("EXIF dates", () => {
  assert.equal(exifDate("2025-08-24T18:09:30.739"), "2025:08:24 18:09:30");
  assert.equal(exifDate(null), null);
});

test("settings are checked: a full path outside the photo library, a sane size, {species} in the name", () => {
  assert.throws(() => saveExportSettings({ dir: "relative/folder" }), /full path/);
  // A drive letter is only a full path on Windows.
  const library = process.platform === "win32" ? "A:/DSLR Photos" : "/Volumes/DSLR Photos";
  assert.throws(() => saveExportSettings({ dir: `${library}/exports` }, [`${library}/`]), /inside your photo library/);
  assert.throws(() => saveExportSettings({ dir, longEdge: 10 }), /long edge/);
  assert.throws(() => saveExportSettings({ dir, pattern: "{date}" }), /\{species\}/);
  const s = saveExportSettings({ dir, longEdge: 3840, quality: 85, pattern: "{species} {date}" });
  assert.equal(exportSettings().quality, 85);
  assert.equal(exportSettings().closeAfter, true, "Export closes the crop window unless told not to");
  assert.equal(saveExportSettings({ closeAfter: false }).closeAfter, false);
  assert.equal(exportSettings().closeAfter, false);
  assert.equal(s.dir, dir);
});

test("edits are kept in the app, and cleared with null", () => {
  setEdits({ "PHOTO-A": { exposure: 0.5, crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } }, "PHOTO-B": { temp: 10 } });
  assert.deepEqual(getEdits(["PHOTO-A", "PHOTO-B", "PHOTO-C"]), { "PHOTO-A": { exposure: 0.5, crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } }, "PHOTO-B": { temp: 10 } });
  setEdits({ "PHOTO-B": null });
  assert.deepEqual(Object.keys(getEdits(["PHOTO-A", "PHOTO-B"])), ["PHOTO-A"]);
});

test("saving edits isn't a change to labels (the iNaturalist page's report stays cached); labelling is", () => {
  const v = labelsVersion();
  setEdits({ "PHOTO-V": { exposure: 1 } });
  setEdits({ "PHOTO-V": null });
  assert.equal(labelsVersion(), v);
  setLabels(["PHOTO-V"], "Mallard");
  assert.notEqual(labelsVersion(), v);
});

test("export writes new files only, never over one that's there, and never touches the photo", async () => {
  // A stand-in renderer: writes the JPEG it's asked for, refusing an existing file as render.py does.
  const fake = path.join(dir, "fake-render.mjs");
  fs.writeFileSync(
    fake,
    `import fs from "node:fs"; import readline from "node:readline";
console.log(JSON.stringify({ ready: true }));
for await (const line of readline.createInterface({ input: process.stdin })) {
  const r = JSON.parse(line);
  try { fs.writeFileSync(r.out, JSON.stringify(r), { flag: "wx" }); console.log(JSON.stringify({ id: r.id, ok: true })); }
  catch (e) { console.log(JSON.stringify({ id: r.id, error: e.message })); }
}`,
  );
  renderCommand.cmd = [process.execPath, [fake]];
  const raw = path.join(dir, "DSC00001.JPG");
  fs.writeFileSync(raw, "photo bytes");
  const before = fs.statSync(raw).mtimeMs;
  saveExportSettings({ dir: path.join(dir, "out"), pattern: "{species} {date}" });
  fs.mkdirSync(path.join(dir, "out"), { recursive: true });
  fs.writeFileSync(path.join(dir, "out", "Mallard 2025-01-01.jpg"), "keep me");
  const item = { global: "PHOTO-X", file: raw, name: "DSC00001.JPG", captureTime: "2025-01-01T08:00:00", species: "Mallard", rotate: 90, crop: { crop: { x: 0.1, y: 0.2, w: 0.5, h: 0.5 }, angle: 2 }, shape: null, gps: { lat: 43.6, lon: -79.4 } };
  const seen: number[] = [];
  const r = await exportPhotos([item, item], (p) => seen.push(p.done));
  assert.deepEqual(r.files, ["Mallard 2025-01-01-1.jpg", "Mallard 2025-01-01-2.jpg"]);
  assert.equal(fs.readFileSync(path.join(dir, "out", "Mallard 2025-01-01.jpg"), "utf8"), "keep me");
  const written = JSON.parse(fs.readFileSync(path.join(dir, "out", r.files[0]!), "utf8"));
  assert.deepEqual([written.file, written.span], [raw, [0, 11]], "the JPEG is read from where it sits in the photo");
  assert.deepEqual([written.rotate, written.crop, written.angle], [90, { x: 0.1, y: 0.2, w: 0.5, h: 0.5 }, 2]);
  assert.equal(written.exif.date, "2025:01:01 08:00:00");
  assert.equal(written.exif.lat, 43.6);
  assert.equal(written.exif.description, lwmNote("PHOTO-X"), "iNaturalist copies this into the notes");
  assert.deepEqual(seen, [0, 1, 2], "progress for each photo");
  assert.equal(fs.readFileSync(raw, "utf8"), "photo bytes");
  assert.equal(fs.statSync(raw).mtimeMs, before);
  // A raw with no JPEG inside is skipped, and says what to do.
  const bare = path.join(dir, "bare.DNG");
  fs.writeFileSync(bare, "not a tiff at all");
  let saved: string[] = [];
  await assert.rejects(exportPhotos([{ ...item, file: bare, name: "bare.DNG" }, item], (p) => (saved = [...p.files])), /bare\.DNG has no picture inside it.*Scan the folder/);
  assert.deepEqual(saved, ["Mallard 2025-01-01-3.jpg"], "the rest of the batch is still exported");
  stopRenderer();
  delete renderCommand.cmd;
});
