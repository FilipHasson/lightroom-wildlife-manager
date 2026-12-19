# Suggestions

> [!IMPORTANT]
> Suggestions are fast on an NVIDIA GPU, on Windows 11 an AMD Radeon RX 7700
> or newer, or on a Mac with Apple silicon. On any other computer they run on
> the CPU, about 10 to 20 times slower, and the scan says so when it starts.
> Intel Macs can't run them.

The app finds which card you have and downloads the software for it the first
time you scan (a few GB for an NVIDIA or AMD card, about 200 MB for the CPU or a Mac, so that
scan starts slowly). If it picks wrong, choose under **Settings → Graphics
card**. To see how fast your computer is, run `npm run benchmark`.

**Scan folder** looks at every photo in the folder and suggests a species for
each burst. Two bars show progress: the whole scan, and the step it's on.
Ctrl-click several folders to scan them in one go. Folders already scanned are
skipped unless you untick **Skip scanned folders**.

![A scanned folder with suggestions](images/09-suggestions.png)

Each unlabelled tile shows the top guess and how sure it is (orange under
60%). **Accept** (A) labels the selected bursts with it. To review a species,
click it under **Suggested**, fix any that are wrong, then **Accept N as …**
labels the rest. Suggestions never replace a label you made.

When a photo has more than one animal, the others show as "Also: …". Click one
to make it the main species, or × to drop it.

**Region.** Each folder has a region, set on it or a folder above. Only
animals seen there are suggested. Choose it with **Region**.

**Identify area** (S in the viewer): drag a box around a small or missed
animal to get suggestions for just that area.

**Checking.** Where the app already knows a burst's species, from your
Lightroom keywords, the folder it's in, or your iNaturalist observations, the
tile says whether the suggestion agrees. **Suggestion disagrees** under
Filters shows the ones that don't.

The first scan takes a while to get started. After that, a folder of 2,000
photos takes a minute or two.

How the suggestions are made is in [How it works](how-it-works.md#suggestions).
