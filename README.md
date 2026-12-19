# Lightroom Wildlife Manager

Label the wildlife in a Lightroom Classic catalog by species, a burst at a
time, with suggestions from AI models on your graphics card. Then write the
labels back to Lightroom as keywords, sort photos into species folders, and
find what isn't on your iNaturalist yet.

> [!IMPORTANT]
> **Suggestions are fast on an NVIDIA GPU, on Windows 11 a recent AMD
> Radeon, or on a Mac with Apple silicon.** Anything else runs them on the
> CPU, about 10 to 20 times slower: roughly 18 minutes per 1,000 photos on a
> fast desktop processor. Everything else works the same on any computer.

![The Catalog page](docs/images/01-catalog.png)

- **[Labelling](docs/labelling.md)**: photos grouped into bursts, labelled
  with a few keys.
- **[Suggestions](docs/suggestions.md)** (best on an NVIDIA or recent AMD GPU): a scan suggests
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
- **For suggestions:** [uv](https://docs.astral.sh/uv/)
  (`winget install astral-sh.uv`, or `brew install uv` on a Mac) and about 10 GB of disk for the models and
  Python packages. Then, for speed, an NVIDIA GPU with CUDA, or on Windows 11
  an AMD Radeon RX 7700 or newer (7800 XT, 7900 XTX, 9060 XT, 9070, 9070 XT,
  PRO W7800/W7900, AI PRO R9700) with AMD's driver 26.2.2 or newer, or a Mac
  with Apple silicon (M1 or later), which uses its own GPU. Without one,
  suggestions run on the CPU. The app picks by itself; Settings →
  Graphics card to choose. **Intel Macs** can't run suggestions or export
  photos: PyTorch isn't made for them any more. Everything else works there.

**Tested on** Windows 11 with an NVIDIA GeForce RTX 3080 (10 GB), an Intel
Core i9-12900K and 32 GB of RAM, on the GPU and on the CPU, and on macOS 27
with an Apple M6 (16 GB), on its GPU and CPU. Linux, AMD GPUs and smaller
GPUs haven't been tried: AMD support is built from AMD's instructions,
untested.

**How fast is it on yours?** `npm run benchmark` times a scan of the same 50
photos on your GPU and CPU (it downloads them the first time, 14 MB) and
prints a table, then a link that fills in an issue with it. Please share
yours, above all from an AMD card or Linux; everyone's are
[here](https://github.com/FilipHasson/lightroom-wildlife-manager/issues?q=label%3Abenchmark).

| Computer | Whole scan, 50 photos | 1,000 photos |
| --- | --- | --- |
| RTX 3080 | 4.2 s | about 1.4 min |
| i9-12900K (CPU) | 54 s | about 18 min |
| Apple M6 (GPU) | 14 s | about 4.7 min |
| Apple M6 (CPU) | 39 s | about 13 min |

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
| `npm run benchmark` | Times a scan of 50 sample photos on your GPU and CPU, for comparing computers |

Settings and labels are kept in `%APPDATA%\lightroom-wildlife-manager`
(`~/Library/Application Support/lightroom-wildlife-manager` on a Mac).

## Licence

MIT; see [LICENSE](LICENSE). The models it downloads
([MegaDetector](https://github.com/agentmorris/MegaDetector),
[BioCLIP 2](https://huggingface.co/imageomics/bioclip-2)) and data from
[iNaturalist](https://www.inaturalist.org/pages/terms) have their own terms.
Not affiliated with Adobe or iNaturalist. The photos `npm run benchmark` downloads
are © the author, for use with this benchmark only.
