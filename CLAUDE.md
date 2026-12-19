# Lightroom Wildlife Manager: ground rules

A local tool, following the author's conventions for local tools (kept outside
this repo): Node 24 runs the TypeScript directly,
`node:sqlite`, `node:http` on 127.0.0.1:4118, a plain ES-module UI in the
Easy Exif theme.

- **Never write to photo files.** Raw files are only opened for reading. The
  one exception is `src/core/folder-apply.ts`, which *renames* files and
  folders (never changes, copies or deletes them) to sort species folders.
  Files with no preview inside (denoised DNGs, phone DNGs, Photoshop TIFFs)
  are decoded by the worker into JPEGs under the app's own folder
  (`decoded/`, from `decodedFor()` in `src/core/previews.ts`), never beside
  the photo.
- **Exporting for iNaturalist never changes a photo** (Filip, Dec 2026: "this
  should NOT ever edit, change, modify, delete the underlying raws"). Crops are
  kept in the app's own `edits` table in labels.db. `worker/bird_worker/render.py`
  opens photos only to read; exports are new JPEGs in the export folder only,
  under a free name (`-1`, `-2`…), never over a file that's there. The export
  folder may not be inside the catalog's photo folders.
- **Cropping is the only adjustment, and it crops the camera's embedded JPEG,
  not the raw** (Filip, Dec 2026: "export should open a crop window as the only
  possible adjustment", "crop the preview and not the raw"). Don't add light or
  colour here (the full editor was removed; it is kept outside this repo). Its settings may sit
  in the same `edits` rows, so saving a crop keeps the other keys. The
  straightened frame (photo turned `angle`° clockwise about its centre, same
  canvas size, then an upright crop) is written twice: `src/web/crop.js` and
  `crop_transform()` in render.py. Change both together.
- **A name nothing here knows is never assumed to be a bird.** Typed names no
  region list has are looked up on iNaturalist (`src/core/taxa.ts`, table `taxa`)
  and grouped by what it says. Before this, eleven insects, spiders and slugs
  were keyworded under Birds in Lightroom. Lightroom's Birds keyword can't settle
  it either, since the app wrote some of those itself.
- **Corrections never guess** (`src/core/corrections.ts`): an observation counts
  against a photo only by its LWM ID. Never add matching by time back: even
  restricted to "every photo within 90 s is labelled as something else", it paired
  beavers with ducks and rabbits with birds.
  Accepting relabels; the old species keyword is only removed at the next keyword
  write (`replaced_labels`), and only that keyword on those photos. Keywords you
  added in Lightroom are never taken off otherwise.
- **Never change how an LWM ID is made** (`src/core/lwm-id.ts`): they are in the
  notes of observations already on iNaturalist. It goes in EXIF ImageDescription,
  which iNaturalist's uploader copies into the notes. Not in an XMP title, which it
  can take for the species guess. An observation with an ID is matched by it alone,
  never by time.
- **The iNaturalist page's report is cached** (`cachedGaps` in server.ts):
  rebuilt only when `labelsVersion()` (SQLite's change count on the app's one
  labels.db connection, edits left out) or the catalog's file times change. So
  every write to labels.db must go through `store()` in labels.ts, or the page
  will show stale data.
- **Lightroom's crops are only read** (`src/core/lightroom-crop.ts`, from
  `Adobe_imageDevelopSettings.text`): a photo with nothing saved in the app opens
  with its Lightroom crop, and exports with it. It is two corners and a box angle
  on the photo *as stored* (before its orientation), converted exactly; tested
  against real catalog crops. It's dropped when the camera's JPEG isn't the raw's
  shape. No crop is saved as `{}`, not deleted, so resetting a photo doesn't bring
  Lightroom's back.
- **The catalog is read-only everywhere except `src/core/keywords.ts`** (and
  `src/core/folder-apply.ts`, under the same rules: see Species folders),
  which writes WHAT/WHERE keywords and pick/reject flags (Filip chose a
  direct write, with Lightroom closed, over a plugin). Every write there:
  - refuses while `<catalog>.lock` exists, and for a catalog version not in
    `KNOWN_DB_VERSIONS` (only 1504001 was checked);
  - re-plans from the catalog as it is now;
  - saves its record (every row id it will add, the backup name) to
    `%APPDATA%/lightroom-wildlife-manager/keyword writes/` before anything else;
  - backs the catalog up with SQLite's `backup()` (includes the WAL) to
    `<catalog folder>/Lightroom Wildlife Manager Backups/`;
  - adds rows in one `BEGIN EXCLUSIVE` transaction, taking ids from
    `Adobe_entityIDCounter` and advancing it, and refuses if the counter moved.

  It only ever adds `AgLibraryKeyword` and `AgLibraryKeywordImage` rows (and
  touches `lastApplied`), and sets `Adobe_images.pick` (1 pick, -1 reject, 0
  none) for flags set in the tool, recording the old value; undo puts a flag
  back only if Lightroom still has the one written. undo deletes exactly the rows in the record. Lightroom
  keeps no other copy of keywords (not in the stored XMP, not in the search
  index), checked on the real catalog in Dec 2026. Don't add other catalog
  writes without the same steps. Moving photos into species folders is still to
  come, and will go through the same kind of guarded path.
- **Animal or not is the line, not bird or not.** Other animals are
  suggestions like birds; only Plant, Person and Fungus mean "not an animal",
  labelled `(no animal)` (labels.db turns old "(no bird)" labels into that on
  open). Keep `NOT_ANIMALS` in `labels.ts` and `app.js` the same.
- **What's known about a photo** (`src/core/evidence.ts`): iNaturalist
  observation (by capture time), then wildlife keyword, then species folder;
  species before group. It's shown as the burst's suggestion and compared with
  the model's. The model's name is worked out with the same thresholds as
  `app.js` (not a bird ≥ 0.35, weak < 0.15, and Plant/Person/Fungus mean no animal); keep the two in step.
- **Where keywords go is a setting** (`keywordRoots` in `src/core/keywords.ts`):
  species under one keyword path, places under another. With nothing chosen, a
  catalog with Filip's tree (`2. WHAT › Animals › Wildlife`, `1. WHERE`) keeps
  it, and any other gets `Wildlife` / `Places`. Never hard-code a path again:
  the repo is public and other catalogs differ. Missing animal keywords and
  groups are created (once per write, undone newest first); place keywords
  never are. Existing keywords are reused (plurals, grey/gray and small
  typos match); a new one goes next to its relatives, or under the group for a
  non-bird. Labels that aren't wildlife ("(no animal)", Plant, Person) are never
  written.
- **Labels are keyed by `Adobe_images.id_global`**, not by path or `id_local`,
  so they survive folder renames and catalog rebuilds.
- **Previews are the JPEGs embedded in the raw file** (`src/core/previews.ts`).
  No raw decoding, no image dependencies.
- **Virtual copies are ignored** (`masterImage IS NULL`).
- **Tests never touch the real settings or catalog.** `test/setup.ts` sets
  `LBM_HOME`; `configDir()` refuses to run under `node:test` without it.
- Kept separate from lightroom-folder-manager on purpose: that tool stays
  about renaming folders.
- **Deviation from those conventions: the species models run in Python** (`worker/`,
  uv + PyTorch on CUDA, or ROCm for AMD). Node's onnxruntime has no CUDA on Windows (only
  DirectML), Filip wants the RTX 3080 used fully, and BioCLIP 2 ships as a
  PyTorch model. Node stays the app; the worker is a child process that reads
  one JSON job on stdin and writes JSON lines on stdout. Don't move the app
  to Python or the models to Node without a new reason.
- **Every `uv run` of the worker passes `--extra nvidia`, `amd` or `cpu`**
  (`workerCommand()` in `src/core/suggest.ts`, picked by `src/core/gpu.ts`).
  The `apple` choice (Apple silicon) uses the `cpu` extra, since PyPI's PyTorch
  for Macs has Metal (MPS) built in; the worker picks MPS by itself, and the
  CPU choice keeps it off with `LWM_DEVICE=cpu` (`workerEnv()`, passed to every
  worker spawn). MPS has no GPU JPEG decoder either, so it uses `cpu_decoder`.
  Run once without it and uv swaps the GPU build of PyTorch for PyPI's CPU one,
  a multi-GB reinstall. AMD's build has no nvJPEG, so the worker decodes JPEGs
  on the CPU there (`cpu_decoder`). With no usable GPU the worker runs on the
  CPU rather than failing, and says so in the scan's first message.
- **`npm run benchmark` uses the published sample photos only**
  (`worker/bird_worker/bench.py`: a release asset, checked by sha256). It
  never reads the user's catalog, so results compare across computers. A new
  photo set gets a new release name and hash; don't change the old one.
- **Every stage of a job reports progress** (Filip's rule for anything long):
  the worker emits `stage`/`progress` events, the server keeps the job state,
  the UI polls `/api/job`. Anything new that takes time does the same.
- **Worker stdout is only JSON events.** `sys.stdout` is pointed at stderr
  because libraries print there; `emit()` uses `allow_nan=False`.
- **The species step runs in full precision.** Half precision gave NaN for
  whole batches and silently lost bursts. The detector stays in half precision.
- **MegaDetector first, the bird detector second.** On Filip's sorted folders
  MegaDetector found 806 of 889 photos (bears, moose, deer, insects, frogs)
  against the bird detector's 579, and as many birds. The bird detector only
  looks at frames MegaDetector found nothing in (+14 photos): don't let its
  "bird" win when MegaDetector found something, it calls bears and moose
  "bird" in many frames.
- **Animals only.** Region lists cover birds, mammals, reptiles, amphibians,
  insects, arachnids and ray-finned fish (Filip's choice). Plants, fungi and
  people stay in BioCLIP only to recognise "not an animal"; never suggest them.
- **cuDNN benchmark is off**: it spent 18 s tuning for no speed gain.
- **Filip's own names never steer a scan.** Folder names, keywords and labels
  may be old or wrong, and the scan is there to check and correct them, so they
  are not sent to the worker as hints (an earlier version weighted those species
  10x). Only the folder's iNaturalist region list narrows the candidates.
- **Suggestions never overwrite labels.** They live in their own table
  (`suggestions`) and only become labels when Filip accepts them.

## Species folders

`src/core/folders.ts` plans them (pure, tested in `test/folders.test.ts`);
`src/core/folder-apply.ts` applies the plan. The only code that moves files or
changes folders. Its rules, on top of the catalog-write rules (Lightroom
closed, record then backup, all or nothing, re-plan at apply time, an undo):

- Files and folders are **renamed, never copied or deleted**. Undo removes a
  folder it made only if it is empty.
- Disk steps run inside the catalog transaction; on failure the transaction
  rolls back and the done steps are reversed newest first, and the error names
  anything that couldn't be put back. `test/folder-apply.test.ts` breaks a batch
  partway through to prove it; keep that test.
- Only `AgLibraryFolder.pathFromRoot` (renamed folders and all inside),
  `AgLibraryFile.folder` and new `AgLibraryFolder` rows change. Folder ids stay.
- A photo moves with every sidecar in `sidecarExtensions`. One sharing its
  base name with a photo that isn't moving stops the run. Stacked photos never move.
- This app's path-keyed rows (`folder_regions`, `folder_wildlife`) follow a
  renamed folder (`moveFolderKeys`).
- No scan while files move, and no file moves while a scan runs.

**File moves are applied in batches, never all at once** (Filip, Dec 2026:
"this can be risky"). Each batch is its own write with its own record and
undo, re-planned from disk and catalog before it starts, and the next batch
only starts once the last one has finished cleanly and been checked.

**A name already taken in the target folder gets `-n` appended, starting at
1** (Filip, Dec 2026): DSC09021.ARW becomes DSC09021-1.ARW, with its sidecars
and any file sharing its base name. The catalog's `baseName`, `idx_filename`
and `lc_idx_filename` change with it; `originalFilename` doesn't. Undo puts the
name back. A photo is never moved into the folder it's already in.

Species folders live directly in the day folder. A one-species folder inside a mixed folder goes to the day folder's species folder, never a species folder made inside the mixed one; a folder named exactly for a species inside one for the same species is a level too many and is unwrapped (its contents move up). A folder that only mentions the species ("4-two-coyotes") is the user's own grouping and keeps its place. Between batches the plan may change shape; a run stops only when a plan repeats.

The one Lightroom file besides the catalog the app may touch is the helper cache, `<catalog> Helper.lrdata` (Filip, Dec 2026): **Clear Lightroom's folder cache** deletes that folder and nothing else, only with Lightroom closed. Lightroom rebuilds it.

Filip's rules for renaming folders to species:

- The species name goes on the **highest folder whose photos are all one
  species**, and named folders inside it keep their names. His bear sightings
  are sorted into named folders: `Bears/FemaleBear/` becomes
  `Brown Bear/FemaleBear/`, never `Bears/Brown Bear/` or a renamed FemaleBear.
- A folder holding several species ("Misc Birds") isn't renamed; its subfolders
  are, by the same rule.
- A folder already named for its species is left alone.
- Labelled photos loose in the day folder go to `<day folder>/<Species>/` (the
  species' folder there if there is one, else a new one). Photos directly in a
  folder of several species move **up** to the day folder's species folders
  (Filip's choice, Dec 2026).
- A folder with a name of its own ("FemaleBear", no species or group in it)
  isn't renamed: it moves, name and all, into its species' folder.
- **Labelled photos always move** (Filip, Dec 2026): a folder holding unlabelled
  photos never moves whole, but its labelled photos move out one by one.
  Unlabelled and Not wildlife photos never move. **Rejected photos are treated
  like any other**: they move with their species, get keywords, and Accept all
  takes them. A group label gets a folder named for the group. Stacks that
  can't move whole are listed in the plan, never moved apart.
- "Bears" doesn't count as named for Brown Bear: a folder is named for a species
  only by the whole name (plurals and aliases allowed).
- Folders follow each photo's **main** species only. A label holds a main
  species and the others in the photo ("also"); Filip picks the main (one
  Bald Eagle among 20 cormorants can be the main subject), and every species,
  main or not, gets a WHAT keyword.
- The whole plan is shown for approval first, with Lightroom closed, a record
  written first, a backup, all-or-nothing and undo, the same as keywords.
