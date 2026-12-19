# How it works

Everything runs on your computer: a Node server on `127.0.0.1:4118`, a page in
your browser, and a Python worker on your GPU (or CPU) for scans. Your own data
(labels, crops, settings, iNaturalist data) is kept in
`%APPDATA%\lightroom-wildlife-manager`, mostly in `labels.db`.

## Reading photos

A Lightroom catalog is a SQLite database. The app reads it directly, even
while Lightroom is open. Photos are known by Lightroom's id for them, so
labels survive renames and moves.

Previews come from the JPEG that cameras store inside each raw file. Files
without one (DNGs from Topaz or DxO, TIFFs from Photoshop) are decoded once,
and the JPEG is kept in the app's own folder. Raw files are only ever read.

## Suggestions

1. **Find the animal.** [MegaDetector](https://github.com/agentmorris/MegaDetector)
   finds animals in each photo's preview. On frames where it finds none, a
   bird detector (Faster R-CNN) has a second look.
2. **Pick frames.** In each burst, the three best frames (largest, sharpest,
   most certain animal) are cropped from the full-size JPEG.
3. **Name it.** [BioCLIP 2](https://huggingface.co/imageomics/bioclip-2)
   compares the crops with the species recorded in the folder's region: its
   birds, mammals, reptiles, amphibians, insects, spiders and fish. Species
   already in your labels and folder names count ten times as much.
4. **Not an animal.** BioCLIP also scores plants, fungi and people, only to
   tell when there's no animal. An animal outside the region's lists gets a
   rough name ("Butterfly or moth").

When a frame has several animals, each one is named. **Identify area** runs
step 3 on a box you draw. The models download on the first scan (about
4.5 GB). Each region's species list downloads from iNaturalist the first time
it's used.

## iNaturalist

The app only uses iNaturalist's public API, and only for:

- each region's species list, and the place search used to choose a region;
- names you type that no region list has, to learn what kind of animal they
  are (only the name is sent);
- your observations, when you press **Sync** (only your username is sent).

**Already uploaded?** A species counts as on your iNaturalist when an
observation has the same scientific or common name. Sightings also compare
the day.

**Already exported?** The page reads the JPEGs in your export folder: the LWM
ID in each one says which photo it came from.

**LWM ID.** A 10-character code made from Lightroom's id for the photo, so it
stays the same through renames and moves, but says nothing about the photo. An
export writes it into the JPEG's description, which iNaturalist copies into
the observation's notes. Sync reads it back and matches the observation to
that exact photo. Corrections only uses these matches. The Catalog page's
checks also match an observation without an ID to the photo taken nearest its
time (within 90 seconds).

## Lightroom

Nothing is written to the catalog unless you press a write button, and only
with Lightroom closed. Each write:

1. copies the catalog to `Lightroom Wildlife Manager Backups`, next to it;
2. saves a record of every change it's about to make, in `keyword writes` or
   `folder writes` in the app's folder;
3. makes the changes in a transaction, all or nothing (one per batch for
   folder moves).

**Past writes** reads a record back to undo it.

**Keywords and flags** add rows that link photos to keywords
(`AgLibraryKeywordImage`), create any missing species keywords
(`AgLibraryKeyword`), and set pick/reject flags (`Adobe_images`). Keywords are
only ever added, except one case: after you accept a correction from
iNaturalist, the old species keyword is removed from those photos.

**Folder moves** rename files (with their sidecars) and folders on disk, and
update the same rows in the catalog (`AgLibraryFile`, `AgLibraryFolder`). They
run in batches. Each batch is planned again from what's on disk, and every file
is checked afterwards before the next one starts. Files are moved, never copied
or rewritten.

Lightroom keeps its folder list in a cache (`<catalog> Helper.lrdata`), which
misses changes made while it was closed. **Clear Lightroom's folder cache**
deletes it, and Lightroom builds a new one.

Crops for export are kept in the app's own database, not the catalog.
Exported JPEGs are new files in the export folder, never written over an
existing one.
