# Lightroom Wildlife Manager

Label the wildlife in a Lightroom Classic catalog by species, a burst at a
time, with suggestions from AI models on your graphics card. Then write the
labels back to Lightroom as keywords, sort photos into species folders, and
find what isn't on your iNaturalist yet.

> [!IMPORTANT]
> **Suggestions need an NVIDIA GPU, or an AMD Radeon RX 7000 or 9000 series
> card, on Windows.** Macs, Intel graphics and older AMD cards aren't
> supported. Without one you can still do everything else: label by hand,
> write to Lightroom, use iNaturalist and export.

![The Catalog page](docs/images/01-catalog.png)

- **[Labelling](docs/labelling.md)**: photos grouped into bursts, labelled
  with a few keys.
- **[Suggestions](docs/suggestions.md)** (NVIDIA or recent AMD GPU): a scan suggests
  each burst's species, limited to what's been seen where you were.
- **[Writing to Lightroom](docs/lightroom.md)**: keywords, pick/reject flags
  and species folders, backed up first and undoable.
- **[iNaturalist](docs/inaturalist.md)**: species and sightings you haven't
  uploaded, and observations others have re-identified.
- **[Exporting](docs/exporting.md)**: crop and export JPEGs for iNaturalist.

[How it works](docs/how-it-works.md) explains the models, what is sent to
iNaturalist, and exactly what is changed in your catalog.

Everything runs on your computer. Raw files are never changed, and nothing is
written to the catalog without Lightroom closed and a backup taken first.

## Requirements

- **Node 24** or newer.
- **Lightroom Classic.** Writing keywords, flags and folders only works on the
  catalog version it was tested with (1504001, Lightroom Classic 14). Other
  versions can still be browsed and labelled.
- **For suggestions: an NVIDIA GPU with CUDA, or an AMD GPU on Windows 11:**
  Radeon RX 7700, 7900 XTX, 9060 XT, 9070, 9070 XT, AI PRO R9700 or PRO W7900,
  with AMD's driver 26.2.2 or newer. The app picks the right one by itself
  (Settings → Graphics card to choose). It won't fall back to the CPU. Also
  [uv](https://docs.astral.sh/uv/) (`winget install astral-sh.uv`), and about
  10 GB of disk for the models and Python packages. Everything else works
  without a GPU; you label by hand.

**Tested on** Windows 11 with an NVIDIA GeForce RTX 3080 (10 GB), an Intel
Core i9-12900K and 32 GB of RAM. macOS, Linux, AMD GPUs and smaller GPUs
haven't been tried: AMD support is built from AMD's instructions, untested.

**Disclaimer.** This was built for one photographer's catalog and is shared
as it is, with no warranty. It writes to your Lightroom catalog and moves your
photo files when you ask it to. It backs the catalog up first and every write
can be undone, but keep your own backup of both before you let it write.

## Running it

```bash
git clone https://github.com/FilipHasson/lightroom-wildlife-manager.git
cd lightroom-wildlife-manager
npm install
npm start -- --catalog "C:\Users\you\Pictures\Lightroom\Lightroom Catalog.lrcat"
```

It opens http://127.0.0.1:4118. The catalog is remembered, so after that it's
just `npm start`.

| Script | What it does |
| --- | --- |
| `npm run dev` | Runs on port 4118 and restarts on change, without opening a tab |
| `npm start` | Runs it and opens the browser |
| `npm test` | Tests, against a throwaway catalog |
| `npm run typecheck` | `tsc --noEmit` |

Settings and labels are kept in `%APPDATA%\lightroom-wildlife-manager`.

## Licence

MIT; see [LICENSE](LICENSE). The models it downloads
([MegaDetector](https://github.com/agentmorris/MegaDetector),
[BioCLIP 2](https://huggingface.co/imageomics/bioclip-2)) and data from
[iNaturalist](https://www.inaturalist.org/pages/terms) have their own terms.
Not affiliated with Adobe or iNaturalist.
