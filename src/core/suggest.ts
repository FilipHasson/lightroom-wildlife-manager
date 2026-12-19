import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { groupBursts } from "./bursts.ts";
import { listFolders, listPhotos } from "./catalog.ts";
import { burstJoins, getFlags, getLabels, getSuggestions, holdsNoWildlife, regionSpecies, speciesNames, saveRegion, setBurstGuess, setDetection } from "./labels.ts";
import { fetchSpecies } from "./inat.ts";
import type { Guess, NotBird, RegionSpecies } from "./labels.ts";
import { workerEnv, workerExtra, workerGpu, workerUnsupported } from "./gpu.ts";
import { canDecode, decodedFor, previewSource } from "./previews.ts";

/**
 * Runs the GPU worker (worker/, Python + PyTorch on an NVIDIA or AMD GPU) on one folder and
 * stores what it finds as suggestions. One job at a time; its state is polled
 * by the UI, so every stage shows progress.
 */

export const WORKER_DIR = path.join(import.meta.dirname, "..", "..", "worker");

export interface QueuedFolder {
  id: number;
  path: string;
  photos: number;
  status: "waiting" | "preparing" | "running" | "done" | "skipped" | "failed";
  /** Why it was skipped or failed. */
  note?: string;
}

export interface JobState {
  /** The folder being worked on now. */
  folderId: number | null;
  /** Every folder in this run, in order. */
  folders: QueuedFolder[];
  running: boolean;
  stage: string;
  message: string;
  done: number;
  total: number;
  unit: string;
  /** Items per second in the current stage. */
  rate: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  /** The last few lines the worker logged, for when something goes wrong. */
  log: string[];
}

const idle = (): JobState => ({
  folderId: null,
  folders: [],
  running: false,
  stage: "",
  message: "",
  done: 0,
  total: 0,
  unit: "",
  rate: 0,
  startedAt: null,
  finishedAt: null,
  error: null,
  log: [],
});

let state: JobState = idle();
let child: ChildProcess | null = null;

/**
 * Roughly how a folder's time splits between its stages: reading the raw
 * previews, finding the animal in each photo, then naming it. Used only to
 * turn "which stage, how far" into one figure for the whole run.
 */
const STAGE_SHARE = { prepare: 0.05, detect: 0.45, species: 0.5 };

/** How far through its own stages the folder on screen is, 0 to 1. */
function folderShare(): number {
  const f = state.total > 0 ? Math.min(1, state.done / state.total) : 0;
  switch (state.stage) {
    case "prepare":
      return STAGE_SHARE.prepare * f;
    case "detect":
      return STAGE_SHARE.prepare + STAGE_SHARE.detect * f;
    case "species":
      return STAGE_SHARE.prepare + STAGE_SHARE.detect + STAGE_SHARE.species * f;
    case "start":
    case "models":
    case "download":
      return STAGE_SHARE.prepare;
    default:
      return 0; // the region's animal list, before any photo is read
  }
}

/**
 * The whole run, every folder and every stage, in photos: finished folders
 * count whole, the one at work by how far through its stages it is. Big
 * folders weigh more, as they take longer.
 */
export function overallProgress(): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const q of state.folders) {
    total += q.photos;
    if (q.status === "done" || q.status === "skipped" || q.status === "failed") done += q.photos;
    else if (q.id === state.folderId) done += q.photos * folderShare();
  }
  return { done: Math.round(done), total };
}

export function jobState(): JobState & { overall: { done: number; total: number } } {
  return { ...state, overall: overallProgress() };
}

/** `uv` from PATH, or LBM_UV if it is somewhere else. */
export function uvCommand(): string {
  return process.env.LBM_UV || "uv";
}

/** `uv run` for one of the worker's scripts, with the PyTorch build for this computer's graphics card. */
export function workerCommand(script: "bird-worker" | "bird-render" | "bird-bench"): [string, string[]] {
  return [uvCommand(), ["run", "--project", WORKER_DIR, "--extra", workerExtra(workerGpu()), script]];
}

/** A label for a non-bird known only by its group: "insect" → "Insect". */
export function groupName(group: string): string {
  return group ? group[0]!.toUpperCase() + group.slice(1) : "Not an animal";
}

/** Proper-case a common name the way field guides write it: "yellow warbler" → "Yellow Warbler". */
export function birdName(common: string, species: string): string {
  const name = common.trim();
  if (!name) return species;
  return name
    .split(" ")
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(" ");
}

export interface SuggestFolder {
  id: number;
  /** The folder's region (an iNaturalist place); null means anywhere. */
  region: { id: number; name: string } | null;
  /** Only the photos with no suggestion yet: the rest of an already-scanned folder is left as it is. */
  onlyMissing?: boolean;
  /** How many photos will be scanned, when fewer than the folder holds: weighs it in the overall progress. */
  photos?: number;
}

export interface StartOptions {
  catalog: string;
  /** Run in this order; each folder's results are saved when it finishes. */
  folders: SuggestFolder[];
  gap: number;
  /** Leave out rejected photos: flagged X here, or in Lightroom unless changed here. */
  skipRejected?: boolean;
  framesPerBurst?: number;
  /** For tests: fetch used to download a region's animal list. */
  fetcher?: typeof fetch;
  /** For tests: the command that runs the worker. */
  command?: [string, string[]];
}

export function startSuggest(options: StartOptions): JobState {
  if (state.running) throw new Error("Already suggesting species. Wait for it, or stop it.");
  if (options.folders.length === 0) throw new Error("No folders to scan.");
  const all = new Map(listFolders(options.catalog).map((f) => [f.id, f]));
  const folders: QueuedFolder[] = options.folders.map((f) => {
    const info = all.get(f.id);
    if (!info) throw new Error("A folder isn't in the catalog any more.");
    return { id: f.id, path: info.path, photos: f.photos ?? info.photos, status: "waiting" };
  });
  state = {
    ...idle(),
    folderId: folders[0]!.id,
    folders,
    running: true,
    stage: "prepare",
    message: "Reading the folder",
    startedAt: new Date().toISOString(),
  };
  void runQueue(options).catch((err: unknown) => finish(err instanceof Error ? err.message : String(err)));
  return state;
}

/**
 * One photo for the worker: where its preview JPEG is (inside the raw file, or
 * decoded earlier), and its full-size one if different (in fullFile when that
 * is another file). With no preview yet, preview is null and decode says where
 * the worker keeps the JPEGs it makes.
 */
type Item = {
  key: string;
  file: string;
  preview: [number, number] | null;
  full: [number, number] | null;
  fullFile?: string;
  decode?: { preview: string; full: string };
  rotate: number;
};
type Part = { items: Item[]; bursts: number[][] };

/** What happens on screen while the worker is busy with an earlier folder. */
let background = false;
/** How many photos the last prepare() left out for their No animal label, and for being rejected. */
let tame = 0;
let rejected = 0;

/**
 * Reads a folder's raw-file headers into a job for the worker. Thousands of
 * headers take seconds, so it works in slices and reports progress, unless the
 * worker is busy on an earlier folder, whose progress is the one on screen.
 * Photos you labelled No animal (or Person, Plant, Fungus) are left out, the
 * way a folder marked Not wildlife is.
 */
async function prepare(catalog: string, folderId: number, gap: number, onlyMissing = false, skipRejected = false): Promise<Part | null> {
  const listed = listPhotos(catalog, folderId);
  const flags = skipRejected ? getFlags(listed.map((p) => p.global)) : {};
  const all = skipRejected ? listed.filter((p) => (flags[p.global] ?? p.pick) !== -1) : listed;
  rejected = listed.length - all.length;
  const labels = getLabels(all.map((p) => p.global));
  const wild = all.filter((p) => !(labels[p.global] && holdsNoWildlife(labels[p.global]!.species)));
  tame = all.length - wild.length;
  const scanned = onlyMissing ? getSuggestions(wild.map((p) => p.global)) : {};
  const photos = wild.filter((p) => !scanned[p.global]);
  if (!background) {
    state = { ...state, stage: "prepare", message: "Finding the previews in the raw files", done: 0, total: photos.length, unit: "photos", rate: 0 };
  }
  const items: Item[] = [];
  const times: (number | null)[] = [];
  const began = performance.now();
  for (let i = 0; i < photos.length; i++) {
    const p = photos[i]!;
    let item: Item | null = null;
    try {
      const preview = previewSource(p.file, "preview");
      const full = previewSource(p.file, "full");
      if (preview) {
        const same = full?.file === preview.file && full.span[0] === preview.span[0];
        item = {
          key: p.global,
          file: preview.file,
          preview: preview.span,
          full: full && !same ? full.span : null,
          fullFile: full && full.file !== preview.file ? full.file : undefined,
          rotate: p.rotate,
        };
      } else if (fs.existsSync(p.file) && canDecode(p.file)) {
        // No preview inside (a denoised or phone DNG, a Photoshop TIFF): the worker decodes it once.
        item = { key: p.global, file: p.file, preview: null, full: null, decode: decodedFor(p.file), rotate: p.rotate };
      }
    } catch {
      // Unreadable or missing file: left out.
    }
    if (item) {
      items.push(item);
      times.push(p.time);
    }
    if (i % 50 === 49) {
      if (!background) {
        // The worker finished the folder before this one was ready: show this one.
        if (state.stage !== "prepare") state = { ...state, stage: "prepare", message: "Finding the previews in the raw files", total: photos.length, unit: "photos" };
        state.done = i + 1;
        state.rate = Math.round(((i + 1) / ((performance.now() - began) / 1000)) * 10) / 10;
      }
      await new Promise((r) => setImmediate(r));
      if (!state.running) return null; // stopped meanwhile
    }
  }
  if (!background) state.done = photos.length;
  // Bursts you combined are scanned as one.
  const joins = burstJoins(items.map((it) => it.key));
  const bursts = groupBursts(
    times,
    gap,
    items.map((it) => joins.has(it.key)),
  ).map((b) => Array.from({ length: b.count }, (_, k) => b.first + k));
  return { items, bursts };
}

const GROUP_PLURAL: Record<string, string> = {
  bird: "birds",
  mammal: "mammals",
  reptile: "reptiles",
  amphibian: "amphibians",
  insect: "insects",
  arachnid: "spiders",
  fish: "fish",
};

/** The region's animal list (birds, mammals, reptiles…), downloaded the first time it's used. */
export async function birdsFor(region: { id: number; name: string }, fetcher?: typeof fetch): Promise<RegionSpecies[]> {
  const saved = regionSpecies(region.id);
  if (saved) return saved;
  const before = { stage: state.stage, message: state.message, done: state.done, total: state.total, unit: state.unit, rate: state.rate };
  const base = `Downloading the animal list for ${region.name} from iNaturalist`;
  if (!background) state = { ...state, stage: "region", message: base, done: 0, total: 0, unit: "pages", rate: 0 };
  const began = performance.now();
  // Which group and page is being fetched, and how long iNaturalist has been
  // thinking about it: a big group (11,000 insects) can take minutes, and this
  // shows it is moving, or exactly where it's stuck.
  let pageSince = began;
  let now = "";
  let retry = "";
  const show = () => {
    if (background || state.stage !== "region") return;
    const waited = Math.round((performance.now() - pageSince) / 1000);
    state.message = `${base} · ${now}${retry ? ` · ${retry}` : ""}${waited >= 5 ? ` · waiting ${waited} s` : ""}`;
  };
  const ticker = setInterval(show, 1000);
  let birds: RegionSpecies[];
  try {
    birds = await fetchSpecies(
      region.id,
      (done, total) => {
        if (background) return;
        state.done = done;
        state.total = total;
        state.rate = Math.round((done / ((performance.now() - began) / 1000)) * 10) / 10;
      },
      fetcher,
      fetcher ? 0 : 1000,
      (why, waitMs) => {
        pageSince = performance.now() + waitMs;
        retry = `${why}, trying again`;
        show();
      },
      ({ group, page, pages, species }) => {
        pageSince = performance.now();
        retry = "";
        now = `${GROUP_PLURAL[group] ?? group}, page ${page}${pages > 1 ? ` of ${pages}` : ""} · ${species.toLocaleString()} species so far`;
        show();
      },
    );
  } finally {
    clearInterval(ticker);
  }
  if (background) Object.assign(state, before);
  if (!birds.some((b) => b.group === "bird")) throw new Error(`iNaturalist has no birds recorded in ${region.name}. Choose a bigger region for that folder.`);
  saveRegion(region.id, region.name, birds);
  return birds;
}

async function runQueue(options: StartOptions): Promise<void> {
  const [cmd, args] = options.command ?? workerCommand("bird-worker");
  if (!options.command && !fs.existsSync(path.join(WORKER_DIR, "pyproject.toml"))) {
    finish(`The worker isn't at ${WORKER_DIR}.`);
    return;
  }
  const unsupported = options.command ? null : workerUnsupported();
  if (unsupported) {
    finish(unsupported);
    return;
  }
  background = false;
  // Parts sent to the worker, in the order it answers them.
  const sent: { queued: QueuedFolder; part: Part }[] = [];
  let proc: ChildProcess | null = null;
  let current = -1;

  const startWorker = (): ChildProcess => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: workerEnv(), windowsHide: true });
    child = p;
    state = { ...state, stage: "start", message: "Starting the GPU worker", done: 0, total: 0, unit: "", rate: 0 };
    p.on("error", (err) => {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      finish(missing ? "Couldn't run uv. Install it (winget install astral-sh.uv), or set LBM_UV to its path." : err.message);
    });
    let buffer = "";
    p.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      if (child !== p) return; // a stopped worker's last words
      buffer += chunk;
      let n: number;
      while ((n = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, n).trim();
        buffer = buffer.slice(n + 1);
        if (!line) continue;
        const e = parse(line);
        if (!e) continue;
        if (e.event === "part") {
          current = Number(e.index);
          const q = sent[current]!.queued;
          q.status = "running";
          state.folderId = q.id;
          background = true;
        } else if (e.event === "partDone") {
          sent[Number(e.index)]!.queued.status = "done";
          background = sent.length > Number(e.index) + 1;
        } else if (e.event === "done") {
          finish(null);
        } else if (current >= 0) {
          handle(e, sent[current]!.part);
        } else {
          handle(e, { items: [], bursts: [] });
        }
      }
    });
    p.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      for (const line of chunk.split(/[\r\n]+/)) if (line.trim()) state.log = [...state.log, line.trim()].slice(-20);
    });
    p.on("close", (code) => {
      // A stopped worker can close after the next scan has started: only this
      // scan's own worker may end it.
      if (child !== p) return;
      child = null;
      if (state.running) finish(code === 0 ? null : (state.error ?? `The worker stopped (exit ${code}).`));
    });
    p.stdin!.on("error", () => {});
    return p;
  };

  // Only your own names: iNaturalist's come from each folder's region list.
  const commonNames = speciesNames();
  for (let i = 0; i < options.folders.length; i++) {
    if (!state.running) return;
    const want = options.folders[i]!;
    const queued = state.folders[i]!;
    if (!proc) state.folderId = queued.id;
    queued.status = "preparing";
    let allowed: RegionSpecies[] | null = null;
    try {
      if (want.region) allowed = await birdsFor(want.region, options.fetcher);
    } catch (err) {
      queued.status = "failed";
      queued.note = err instanceof Error ? err.message : String(err);
      continue;
    }
    const part = await prepare(options.catalog, want.id, options.gap, want.onlyMissing, options.skipRejected);
    if (!part) return;
    if (part.items.length === 0) {
      queued.status = "skipped";
      queued.note = tame || rejected ? (tame && rejected ? "Every photo is rejected or labelled Not wildlife." : rejected ? "Every photo is rejected." : "Every photo is labelled Not wildlife.") : "No readable raw previews.";
      continue;
    }
    queued.status = "waiting";
    proc ??= startWorker();
    sent.push({ queued, part });
    proc.stdin!.write(
      JSON.stringify({
        folder: queued.path,
        photos: part.items,
        bursts: part.bursts,
        framesPerBurst: options.framesPerBurst ?? 3,
        commonNames,
        region: want.region?.name ?? null,
        allowed,
      }) + "\n",
    );
    // Once the worker has something to do, its progress is what's on screen.
    background = true;
  }
  if (proc) proc.stdin!.end();
  else finish(null);
}

function parse(line: string): Record<string, unknown> | null {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    state.log = [...state.log, line].slice(-20);
    // A result line the app can't read would silently lose suggestions: say so.
    if (line.startsWith('{"event"')) state.error = "The worker sent a result the app could not read; some bursts have no suggestion. See the log below.";
    return null;
  }
}

function handle(e: Record<string, unknown>, part: Part): void {
  const { items, bursts } = part;
  switch (e.event) {
    case "stage":
      state.stage = String(e.stage);
      state.message = String(e.message);
      state.done = 0;
      state.total = 0;
      state.rate = 0;
      state.unit = "";
      break;
    case "progress":
      state.stage = String(e.stage);
      state.done = Number(e.done);
      state.total = Number(e.total);
      state.rate = Number(e.rate);
      state.unit = typeof e.unit === "string" ? e.unit : "";
      break;
    case "photo":
      setDetection(String(e.key), e.bird ?? null);
      break;
    case "burst": {
      const members = bursts[Number(e.index)] ?? [];
      const top = ((e.top as { species: string; common: string; family: string; p: number }[]) ?? []).map(
        (t): Guess => ({ name: birdName(t.common, t.species), species: t.species, family: t.family, p: t.p }),
      );
      const notBird = (e.notBird as NotBird | null) ?? null;
      if (notBird) notBird.label = notBird.name || groupName(notBird.group);
      const also = ((e.also as { species: string; common: string; family: string; p: number; where?: Guess["where"] }[]) ?? []).map(
        (t): Guess => ({ name: birdName(t.common, t.species), species: t.species, family: t.family, p: t.p, ...(t.where?.length ? { where: t.where } : {}) }),
      );
      if (top.length || notBird) setBurstGuess(members.map((i) => items[i]!.key), (e.frames as string[]) ?? [], top, notBird, also);
      break;
    }
    case "error":
      state.error = String(e.message);
      break;
  }
}

function finish(error: string | null): void {
  for (const q of state.folders) if (q.status !== "done" && q.status !== "skipped" && q.status !== "failed") q.status = error ? "failed" : q.status;
  const failed = state.folders.filter((q) => q.status === "failed" && q.note);
  state = { ...state, running: false, finishedAt: new Date().toISOString(), error: error ?? state.error ?? (failed.length ? failed.map((q) => q.note).join(" ") : null) };
  if (!state.error) state.message = "Done";
}

export function stopSuggest(): void {
  if (!state.running) return;
  const stopping = child;
  child = null; // its late output and exit no longer belong to any scan
  stopping?.kill();
  finish("Stopped.");
}
