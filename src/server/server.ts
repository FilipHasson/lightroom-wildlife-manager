import { spawn } from "node:child_process";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { groupBursts } from "../core/bursts.ts";
import { planCatalogFolders } from "../core/folders.ts";
import { applyFolderChanges, DEFAULT_BATCH, listFolderWrites, undoFolderBatch } from "../core/folder-apply.ts";
import type { FolderProgress } from "../core/folder-apply.ts";
import { countInFolders, countLabelled, getPhoto, gpsFor, listFolders, listPhotos, developFor, listPhotosUnder, listPhotosUnderAll, photoRoots, withCatalog } from "../core/catalog.ts";
import { DEFAULT_EXPORT, exportPhotos, exportSettings, saveExportSettings } from "../core/export.ts";
import type { ExportProgress } from "../core/export.ts";
import { loadSettings, loadSpecies, saveSettings } from "../core/config.ts";
import { getEdits, labelsVersion, setEdits } from "../core/labels.ts";
import fsSync from "node:fs";
import { type Crop, lightroomCrop } from "../core/lightroom-crop.ts";

/**
 * The iNaturalist page's report takes seconds to work out, and the page asks for it each time
 * you come back to it: kept until the app's data or the catalog changes.
 */
let gapsCache: { key: string; report: GapsReport } | null = null;
/** The Corrections list: kept like the report, until the app's data or the catalog changes. */
let correctionsCache: { key: string; value: ReturnType<typeof findCorrections> } | null = null;
function cachedCorrections(catalogPath: string): ReturnType<typeof findCorrections> {
  const mtime = (f: string) => {
    try {
      return fsSync.statSync(f).mtimeMs;
    } catch {
      return 0;
    }
  };
  const gap = loadSettings().burstGap ?? DEFAULT_GAP;
  const key = [catalogPath, gap, labelsVersion(), mtime(catalogPath), mtime(`${catalogPath}-wal`)].join("|");
  if (correctionsCache?.key !== key) correctionsCache = { key, value: findCorrections(catalogPath, gap) };
  return correctionsCache.value;
}

function cachedGaps(catalogPath: string): GapsReport {
  const mtime = (f: string) => {
    try {
      return fsSync.statSync(f).mtimeMs;
    } catch {
      return 0;
    }
  };
  const key = [catalogPath, labelsVersion(), mtime(catalogPath), mtime(`${catalogPath}-wal`)].join("|");
  if (gapsCache?.key !== key) gapsCache = { key, report: libraryGaps(catalogPath) };
  return gapsCache.report;
}

/** The crop part of what's saved for a photo. */
const cropOnly = ({ crop, angle, aspect }: Crop): Crop => ({ ...(crop && { crop }), ...(angle && { angle }), ...(aspect && { aspect }) });

/**
 * Each photo's crop: the one made in the app, else Lightroom's (read from the catalog only).
 * `shape` is the raw's upright size, with Lightroom's crops, which are measured on it.
 */
function cropsFor(catalogPath: string, photos: { id: number; global: string }[]): Map<number, { crop: Crop; shape: [number, number] | null }> {
  const out = new Map<number, { crop: Crop; shape: [number, number] | null }>();
  const own = getEdits(photos.map((p) => p.global));
  const lightroom = developFor(catalogPath, photos.filter((p) => !own[p.global]).map((p) => p.id));
  for (const p of photos) {
    const mine = own[p.global] as Crop | undefined;
    if (mine) {
      out.set(p.id, { crop: cropOnly(mine), shape: null });
      continue;
    }
    const d = lightroom.get(p.id);
    const crop = d && lightroomCrop(d.text, d.rotate, d.w, d.h);
    if (crop) out.set(p.id, { crop, shape: d.rotate === 90 || d.rotate === 270 ? [d.h, d.w] : [d.w, d.h] });
  }
  return out;
}
import { allFlags, labelledPhotos, burstJoins, doneWithScan, setBurstJoins, inatUsers, saveObservations, folderRegion, regionsBelow, getLabels, hasNoWildlife, setNoWildlife, setOwnNoWildlife, wildlifeMarks, getSuggestions, knownRegions, saveRegion, setFolderRegion, setLabels, usedSpecies, setSpeciesName, getFlags, setFlags } from "../core/labels.ts";
import { identifyArea, identifyState, stopIdentify } from "../core/identify.ts";
import { type GapsReport, libraryGaps, markExported } from "../core/gaps.ts";
import { exportedFiles } from "../core/exported.ts";
import { acceptCorrection, findCorrections, keepMine } from "../core/corrections.ts";
import { lwmId, lwmNote } from "../core/lwm-id.ts";
import { fetchObservations, searchPlaces } from "../core/inat.ts";
import { checkPhotos } from "../core/evidence.ts";
import { graphicsCards, gpuSetting, pickGpu, saveGpuSetting, workerGpu } from "../core/gpu.ts";
import { clearHelperCache, DEFAULT_ROOTS, joinPath, keywordChoices, keywordRoots, listWrites, planKeywords, readKeywordTree, saveKeywordRoots, undoWrite, writeKeywords } from "../core/keywords.ts";
import type { KeywordChoices, WriteProgress } from "../core/keywords.ts";
import { lightroomPreview, readPreview } from "../core/previews.ts";
import type { PreviewKind } from "../core/previews.ts";
import { jobState, startSuggest, stopSuggest } from "../core/suggest.ts";
import { lookUpNames } from "../core/taxa.ts";

const WEB_ROOT = path.join(import.meta.dirname, "..", "web");
const HOST = "127.0.0.1";
const DEFAULT_GAP = 1;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

/**
 * The server reads photos off local disks, so it binds to loopback, refuses
 * any Host header that isn't local (DNS rebinding), and only accepts writes as
 * JSON (a cross-site form can't send that without a preflight).
 */
export function isLocalHost(header: string | undefined): boolean {
  if (!header) return false;
  const host = header.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) {
    throw new HttpError(415, "Send JSON.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 5_000_000) throw new HttpError(413, "Too much data.");
    chunks.push(chunk as Buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (typeof value !== "object" || value === null) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "That isn't valid JSON.");
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

export interface ServerOptions {
  port: number;
  catalog?: string;
  /** For tests: keep settings untouched. */
  remember?: boolean;
  /** Look up typed species names on iNaturalist (src/core/taxa.ts); off in tests. */
  lookUpNames?: boolean;
}

export interface StartedServer {
  url: string;
  port: number;
  close: () => Promise<void>;
}

export async function startServer(options: ServerOptions): Promise<StartedServer> {
  const remember = options.remember ?? true;
  let catalog: string | null = options.catalog ?? (remember ? loadSettings().catalog ?? null : null);

  function requireCatalog(): string {
    if (!catalog) throw new HttpError(409, "Choose a catalog first.");
    return catalog;
  }

  /** A folder in the tree: a catalog folder, or one above them (a year), by path or id. */
  function viewPath(path: unknown, id: unknown): string {
    if (typeof path === "string" && path) {
      const p = path.endsWith("/") ? path : `${path}/`;
      if (!listFolders(requireCatalog()).some((f) => f.path.startsWith(p))) throw new HttpError(404, "That folder isn't in the catalog.");
      return p;
    }
    const n = Number(id);
    if (!Number.isInteger(n)) throw new HttpError(400, "Which folder?");
    return folderPath(n);
  }

  function viewPhotos(url: URL) {
    // One or more ?path= folders, each with everything inside it, merged in capture order.
    const paths = url.searchParams.getAll("path").filter(Boolean);
    if (paths.length) {
      const all = listPhotosUnderAll(requireCatalog(), paths.map((p) => viewPath(p, null)));
      return paths.length > 1 ? all.sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.name.localeCompare(b.name, undefined, { numeric: true })) : all;
    }
    const id = Number(url.searchParams.get("id"));
    if (!Number.isInteger(id)) throw new HttpError(400, "Which folder?");
    return listPhotos(requireCatalog(), id);
  }

  function folderPath(id: number): string {
    const folder = listFolders(requireCatalog()).find((f) => f.id === id);
    if (!folder) throw new HttpError(404, "That folder isn't in the catalog.");
    return folder.path;
  }

  /** The folder batches in progress or last finished. */
  let folderJob: { running: boolean; progress: FolderProgress | null; error: string | null; done: { batches: number; photos: number; files: number; renamed: number; backup: string } | null } = {
    running: false,
    progress: null,
    error: null,
    done: null,
  };

  /** The keyword write in progress or last finished: the backup alone takes minutes on a big catalog. */
  let exportJob: { running: boolean; progress: ExportProgress | null; error: string | null; dir: string; files: string[] } = { running: false, progress: null, error: null, dir: "", files: [] };
  let keywordJob: { running: boolean; progress: WriteProgress | null; error: string | null; done: { adds: number; creates: number; flags: number; backup: string } | null } = {
    running: false,
    progress: null,
    error: null,
    done: null,
  };

  /** Downloading your iNaturalist observations: a page a second, so a few minutes for thousands. */
  let inatJob: { running: boolean; user: string | null; done: number; total: number; error: string | null } = { running: false, user: null, done: 0, total: 0, error: null };

  function keywordRequest(body: Record<string, unknown>): { paths: string[]; choices: KeywordChoices } {
    const paths = Array.isArray(body.paths) ? body.paths.filter((p): p is string => typeof p === "string") : [];
    if (!paths.length) throw new HttpError(400, "Which folders?");
    const raw = (body.choices ?? {}) as { parents?: unknown; places?: unknown };
    const numbers = (o: unknown) =>
      Object.fromEntries(Object.entries(o && typeof o === "object" ? o : {}).filter(([, v]) => Number.isInteger(v)) as [string, number][]);
    return { paths: paths.map((p) => viewPath(p, null)), choices: { parents: numbers(raw.parents), places: numbers(raw.places) } };
  }

  function gapFrom(url: URL): number {
    const value = Number(url.searchParams.get("gap"));
    return Number.isFinite(value) && value > 0 ? value : (loadSettings().burstGap ?? DEFAULT_GAP);
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const route = `${req.method} ${url.pathname}`;
    const image = url.pathname.match(/^\/api\/photo\/(\d+)\/(thumb|preview|full)$/);
    if (req.method === "GET" && image) {
      const photo = getPhoto(requireCatalog(), Number(image[1]));
      if (!photo) throw new HttpError(404, "No such photo.");
      let jpeg: Buffer | null = null;
      try {
        jpeg = readPreview(photo.file, image[2] as PreviewKind);
      } catch {
        jpeg = null;
      }
      // Nothing in the file and not decoded yet: Lightroom's own preview, with
      // the turn it needs (the page turns by this instead of the photo's).
      let turn: number | null = null;
      if (!jpeg) {
        const lr = lightroomPreview(requireCatalog(), photo.id);
        if (lr) (jpeg = lr.jpeg), (turn = lr.rotate);
      }
      if (!jpeg) {
        res.writeHead(404, { "content-type": "text/plain" }).end("No preview.");
        return true;
      }
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "cache-control": "private, max-age=3600",
        "content-length": jpeg.length,
        ...(turn != null ? { "x-turn": String(turn) } : {}),
      });
      res.end(jpeg);
      return true;
    }

    switch (route) {
      case "GET /api/state": {
        if (!catalog) return send(res, 200, { catalog: null }), true;
        try {
          const scanned = countInFolders(catalog, doneWithScan());
          const labelled = countLabelled(catalog, labelledPhotos(), allFlags());
          send(res, 200, { catalog, folders: listFolders(catalog).map((f) => ({ ...f, scanned: scanned[f.id] ?? 0, labelled: labelled[f.id] ?? 0 })), gap: loadSettings().burstGap ?? DEFAULT_GAP, noWildlife: wildlifeMarks() });
        } catch (err) {
          send(res, 200, { catalog, error: err instanceof Error ? err.message : String(err) });
        }
        return true;
      }
      case "POST /api/catalog": {
        const body = await readJson(req);
        const requested = typeof body.path === "string" ? body.path.trim().replace(/^"|"$/g, "") : "";
        if (!requested) throw new HttpError(400, "Enter the path to a .lrcat file.");
        const resolved = path.resolve(requested);
        const folders = listFolders(resolved); // throws a readable error if it isn't a catalog
        catalog = resolved;
        if (remember) saveSettings({ ...loadSettings(), catalog });
        send(res, 200, { catalog, folders, gap: loadSettings().burstGap ?? DEFAULT_GAP });
        return true;
      }
      case "POST /api/settings": {
        const body = await readJson(req);
        const gap = Number(body.gap);
        if (!Number.isFinite(gap) || gap <= 0 || gap > 3600) throw new HttpError(400, "The gap is a number of seconds.");
        if (remember) saveSettings({ ...loadSettings(), burstGap: gap });
        send(res, 200, { gap });
        return true;
      }
      case "GET /api/folder": {
        // ?path=: the folder and everything inside it. ?id=: one catalog folder's own photos.
        const gap = gapFrom(url);
        const photos = viewPhotos(url);
        const labels = getLabels(photos.map((p) => p.global));
        const flags = getFlags(photos.map((p) => p.global));
        const suggestions = getSuggestions(photos.map((p) => p.global), new Map(photos.map((p) => [p.global, p.folder])));
        const checks = checkPhotos(requireCatalog(), photos, suggestions);
        const joins = burstJoins(photos.map((p) => p.global));
        send(res, 200, {
          gap,
          photos: photos.map(({ file: _file, ...p }) => ({
            ...p,
            label: labels[p.global] ?? null,
            // A pick/reject set here, not yet written to Lightroom (p.pick is Lightroom's).
            flag: flags[p.global] ?? null,
            suggestion: suggestions[p.global] ?? null,
            check: checks[p.global] ?? null,
            // Kept in the same burst as the photo before it (bursts you combined).
            joined: joins.has(p.global),
          })),
          bursts: groupBursts(
            photos.map((p) => p.time),
            gap,
            photos.map((p) => joins.has(p.global)),
          ),
        });
        return true;
      }
      case "POST /api/identify": {
        // { photo: id, box: [x0, y0, x1, y1] } as fractions of the photo as stored: an area drawn in the viewer.
        const body = await readJson(req);
        const photo = Number(body.photo);
        const box = body.box;
        if (!Number.isInteger(photo)) throw new HttpError(400, "Which photo?");
        if (!Array.isArray(box) || box.length !== 4 || !box.every((n) => typeof n === "number" && n >= 0 && n <= 1) || box[2] <= box[0] || box[3] <= box[1]) {
          throw new HttpError(400, "Draw a box on the photo first.");
        }
        try {
          send(res, 200, await identifyArea(requireCatalog(), photo, box as number[]));
        } catch (err) {
          throw new HttpError(409, err instanceof Error ? err.message : String(err));
        }
        return true;
      }
      case "GET /api/identify": {
        send(res, 200, identifyState);
        return true;
      }
      case "POST /api/bursts": {
        // { photos: [in capture order], join: true }: one burst from them all. join: false splits them back.
        const body = await readJson(req);
        const photos = body.photos;
        if (!Array.isArray(photos) || !photos.length || !photos.every((p) => typeof p === "string")) throw new HttpError(400, "Expected a list of photos.");
        if (typeof body.join !== "boolean") throw new HttpError(400, "Combine or split?");
        setBurstJoins(photos as string[], body.join);
        send(res, 200, { ok: true });
        return true;
      }
      case "POST /api/flags": {
        // { photos, flag: 1 pick | -1 reject | 0 none | null forget }: written to Lightroom with the keywords.
        const body = await readJson(req);
        const photos = body.photos;
        if (!Array.isArray(photos) || !photos.every((p) => typeof p === "string")) throw new HttpError(400, "Expected a list of photos.");
        const flag = body.flag === null ? null : Number(body.flag);
        if (flag !== null && ![1, 0, -1].includes(flag)) throw new HttpError(400, "A flag is 1 (pick), -1 (reject) or 0 (none).");
        send(res, 200, { updated: setFlags(photos as string[], flag) });
        return true;
      }
      case "POST /api/labels": {
        const body = await readJson(req);
        const photos = body.photos;
        if (!Array.isArray(photos) || !photos.every((p) => typeof p === "string")) {
          throw new HttpError(400, "Expected a list of photos.");
        }
        const species = typeof body.species === "string" ? body.species : "";
        if (species.length > 120) throw new HttpError(400, "That species name is too long.");
        const also = body.also;
        if (also !== undefined && (!Array.isArray(also) || also.length > 10 || !also.every((a) => typeof a === "string" && a.length <= 120))) {
          throw new HttpError(400, "Expected a short list of other species.");
        }
        send(res, 200, { updated: setLabels(photos as string[], species, "you", null, also as string[] | undefined) });
        // A name no region list has: find out what kind of animal it is.
        if (options.lookUpNames) void lookUpNames();
        return true;
      }
      case "POST /api/suggest": {
        if (folderJob.running) throw new HttpError(409, "Folder changes are being applied; scan once they've finished.");
        // One folder ({ id }) or several ({ ids }), run in order by one worker.
        const body = await readJson(req);
        stopIdentify(); // a scan needs the whole GPU
        const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).map(Number);
        if (ids.length === 0 || !ids.every(Number.isInteger)) throw new HttpError(400, "Which folders?");
        const gap = Number(body.gap);
        const catalog = requireCatalog();
        const paths = new Map(listFolders(catalog).map((f) => [f.id, f.path]));
        const folders = [];
        const noRegion = [];
        let skipped = 0;
        let noWildlife = 0;
        const marks = wildlifeMarks();
        const done = body.skipScanned ? doneWithScan() : new Set<string>();
        const skipRejected = body.skipRejected === true;
        for (const id of [...new Set(ids)]) {
          const p = paths.get(id);
          if (!p) throw new HttpError(404, "A folder isn't in the catalog.");
          if (hasNoWildlife(p, marks)) {
            noWildlife++;
            continue;
          }
          // Already scanned: skipped unless asked to scan again. One scanned only
          // in part (photos a scan couldn't read then) has just the rest scanned.
          let onlyMissing = false;
          let toScan: number | undefined;
          if (body.skipScanned) {
            const listed = listPhotos(catalog, id);
            // Rejected photos left out of the scan don't count as still to scan.
            const flags = skipRejected ? getFlags(listed.map((x) => x.global)) : {};
            const photos = listed.filter((x) => !skipRejected || (flags[x.global] ?? x.pick) !== -1).map((x) => x.global);
            const left = photos.filter((g) => !done.has(g)).length;
            if (photos.length && left === 0) {
              skipped++;
              continue;
            }
            onlyMissing = left < photos.length;
            if (onlyMissing) toScan = left;
          }
          const where = folderRegion(p);
          if (!where) noRegion.push(p);
          else folders.push({ id, region: where.region ? { id: where.region.id, name: where.region.name } : null, onlyMissing, photos: toScan });
        }
        if (noRegion.length) {
          send(res, 409, { error: `Choose where these photos were taken first: ${noRegion.join(", ")}`, needRegion: true, folders: noRegion });
          return true;
        }
        if (folders.length === 0) {
          send(res, 409, {
            error: noWildlife && !skipped ? "These folders are marked as having no wildlife." : skipped ? "Every folder chosen has been scanned already, or has no wildlife." : "No folders to scan.",
          });
          return true;
        }
        try {
          send(res, 200, { ...startSuggest({ catalog, folders, skipRejected, gap: gap > 0 ? gap : (loadSettings().burstGap ?? DEFAULT_GAP) }), skipped, noWildlife });
        } catch (err) {
          throw new HttpError(409, err instanceof Error ? err.message : String(err));
        }
        return true;
      }
      case "POST /api/suggest/stop": {
        await readJson(req);
        stopSuggest();
        send(res, 200, jobState());
        return true;
      }
      case "GET /api/job": {
        send(res, 200, jobState());
        return true;
      }
      case "GET /api/places": {
        try {
          send(res, 200, { places: await searchPlaces(url.searchParams.get("q") ?? "") });
        } catch (err) {
          throw new HttpError(502, err instanceof Error ? err.message : String(err));
        }
        return true;
      }
      case "GET /api/region": {
        const folder = viewPath(url.searchParams.get("path"), url.searchParams.get("id"));
        send(res, 200, { folder, current: folderRegion(folder), below: regionsBelow(folder), known: knownRegions() });
        return true;
      }
      case "POST /api/region": {
        const body = await readJson(req);
        // The region can be set on this folder or any folder above it (a trip,
        // or the whole photo drive as a home region); folders below inherit it.
        const own = viewPath(body.path, body.id);
        const folder = typeof body.at === "string" && body.at ? body.at : own;
        if (!own.startsWith(folder) || !folder.endsWith("/")) throw new HttpError(400, "The region has to go on this folder or one above it.");
        const region = body.region as { id?: unknown; name?: unknown } | null | 0;
        if (region === 0) setFolderRegion(folder, 0);
        else if (region === null) setFolderRegion(folder, null);
        else if (region && Number.isInteger(region.id) && typeof region.name === "string") {
          saveRegion(region.id as number, region.name, null);
          setFolderRegion(folder, region.id as number);
        } else throw new HttpError(400, "Which region?");
        send(res, 200, { folder: own, current: folderRegion(own), known: knownRegions() });
        return true;
      }
      case "POST /api/wildlife": {
        // Mark folders (each with everything inside it) as holding no wildlife, or undo that.
        const body = await readJson(req);
        const paths = Array.isArray(body.paths) ? body.paths : [];
        if (!paths.length || typeof body.none !== "boolean") throw new HttpError(400, "Which folders?");
        // own: only the photos directly in each folder, not the folders inside it.
        const all = body.own ? listFolders(requireCatalog()).map((f) => f.path) : [];
        for (const p of paths) {
          const folder = viewPath(p, null);
          if (!body.own) setNoWildlife(folder, body.none);
          else {
            const children = new Set(all.filter((f) => f.startsWith(folder) && f !== folder).map((f) => folder + f.slice(folder.length).split("/")[0] + "/"));
            setOwnNoWildlife(folder, body.none, [...children]);
          }
        }
        send(res, 200, { noWildlife: wildlifeMarks() });
        return true;
      }
      case "POST /api/keywords/plan": {
        const { paths, choices } = keywordRequest(await readJson(req));
        const catalog = requireCatalog();
        send(res, 200, { plan: planKeywords(catalog, paths, choices), folders: planCatalogFolders(catalog, paths), keywords: keywordChoices(catalog), job: keywordJob, folderJob });
        return true;
      }
      case "POST /api/keywords/write": {
        const { paths, choices } = keywordRequest(await readJson(req));
        if (keywordJob.running) throw new HttpError(409, "Keywords are being written already.");
        if (folderJob.running) throw new HttpError(409, "Folder changes are being applied; wait for them to finish.");
        const catalog = requireCatalog();
        keywordJob = { running: true, progress: { step: "plan", done: 0, total: 1 }, error: null, done: null };
        writeKeywords(catalog, paths, choices, (p) => (keywordJob.progress = p))
          .then(({ record }) => {
            keywordJob = { running: false, progress: keywordJob.progress, error: null, done: { adds: record.keywordImages.length, creates: record.createdKeywords.length, flags: record.flags?.length ?? 0, backup: record.backup } };
          })
          .catch((err: unknown) => {
            keywordJob = { running: false, progress: null, error: err instanceof Error ? err.message : String(err), done: null };
          });
        send(res, 200, keywordJob);
        return true;
      }
      case "POST /api/folders/apply": {
        const body = await readJson(req);
        const { paths } = keywordRequest(body);
        const size = Number(body.size ?? DEFAULT_BATCH);
        if (!Number.isInteger(size) || size < 1 || size > 100000) throw new HttpError(400, "A batch is 1 or more photos.");
        if (folderJob.running) throw new HttpError(409, "Folder changes are being applied already.");
        if (keywordJob.running) throw new HttpError(409, "Keywords are being written; wait for them to finish.");
        // A scan reads the files by path: moving them under it would break it.
        if (jobState().running) throw new HttpError(409, "A scan is running. Wait for it to finish, or stop it, before moving files.");
        const catalog = requireCatalog();
        folderJob = { running: true, progress: null, error: null, done: null };
        applyFolderChanges(catalog, paths, size, (p) => (folderJob.progress = p))
          .then((records) => {
            folderJob = {
              running: false,
              progress: folderJob.progress,
              error: null,
              done: { batches: records.length, photos: records.reduce((t, r) => t + r.summary.photos, 0), files: records.reduce((t, r) => t + r.summary.files, 0), renamed: records.reduce((t, r) => t + (r.summary.renamedFiles ?? 0), 0), backup: records[0]?.backup ?? "" },
            };
          })
          .catch((err: unknown) => {
            folderJob = { running: false, progress: folderJob.progress, error: err instanceof Error ? err.message : String(err), done: null };
          });
        send(res, 200, folderJob);
        return true;
      }
      case "GET /api/folders/job": {
        send(res, 200, folderJob);
        return true;
      }
      case "GET /api/folders/writes": {
        send(res, 200, {
          writes: listFolderWrites().map(({ file, record }) => ({
            file: path.basename(file),
            at: record.at,
            run: record.run,
            batch: record.batch,
            summary: record.summary,
            failed: record.failed ?? null,
            undoneAt: record.undoneAt ?? null,
          })),
        });
        return true;
      }
      case "POST /api/lightroom/clear-cache": {
        if (folderJob.running || keywordJob.running) throw new HttpError(409, "Wait for the write to finish.");
        try {
          send(res, 200, clearHelperCache(requireCatalog()));
        } catch (err) {
          throw new HttpError(409, err instanceof Error ? err.message : String(err));
        }
        return true;
      }
      case "POST /api/folders/undo": {
        const body = await readJson(req);
        const write = listFolderWrites().find((w) => path.basename(w.file) === body.file);
        if (!write) throw new HttpError(404, "No such batch.");
        if (folderJob.running) throw new HttpError(409, "Folder changes are being applied; wait for them to finish.");
        try {
          send(res, 200, undoFolderBatch(write.file));
        } catch (err) {
          throw new HttpError(409, err instanceof Error ? err.message : String(err));
        }
        return true;
      }
      case "GET /api/keywords/job": {
        send(res, 200, keywordJob);
        return true;
      }
      case "GET /api/keywords/writes": {
        send(res, 200, {
          writes: listWrites().map(({ file, record }) => ({
            file: path.basename(file),
            at: record.at,
            adds: record.keywordImages.length,
            creates: record.createdKeywords.map((k) => k.name),
            undoneAt: record.undoneAt ?? null,
          })),
        });
        return true;
      }
      case "POST /api/keywords/undo": {
        const body = await readJson(req);
        const write = listWrites().find((w) => path.basename(w.file) === body.file);
        if (!write) throw new HttpError(404, "No such write.");
        try {
          send(res, 200, undoWrite(write.file));
        } catch (err) {
          throw new HttpError(409, err instanceof Error ? err.message : String(err));
        }
        return true;
      }
      case "GET /api/scanned": {
        // Photos the model has looked at, and photos labelled or rejected, per catalog folder id.
        send(res, 200, { scanned: countInFolders(requireCatalog(), doneWithScan()), labelled: countLabelled(requireCatalog(), labelledPhotos(), allFlags()) });
        return true;
      }
      case "GET /api/inat": {
        send(res, 200, { users: inatUsers(), job: inatJob, saved: loadSettings().inatUser ?? "" });
        return true;
      }
      case "POST /api/inat/fetch": {
        const body = await readJson(req);
        const user = typeof body.user === "string" ? body.user.trim().replace(/^@/, "") : "";
        if (!user) throw new HttpError(400, "Enter your iNaturalist username.");
        if (inatJob.running) throw new HttpError(409, "Already downloading.");
        inatJob = { running: true, user, done: 0, total: 0, error: null };
        fetchObservations(user, (done, total) => Object.assign(inatJob, { done, total }))
          .then((observations) => {
            saveObservations(user, observations);
            if (remember) saveSettings({ ...loadSettings(), inatUser: user });
            inatJob = { ...inatJob, running: false, done: observations.length, total: observations.length };
          })
          .catch((err: unknown) => {
            inatJob = { ...inatJob, running: false, error: err instanceof Error ? err.message : String(err) };
          });
        send(res, 200, { users: inatUsers(), job: inatJob, saved: loadSettings().inatUser ?? "" });
        return true;
      }
      case "POST /api/species/name": {
        // Your own name for a species: { species: "Ursus arctos", name: "Grizzly Bear", old: "Brown Bear" }.
        const body = await readJson(req);
        const species = typeof body.species === "string" ? body.species.trim() : "";
        if (!/^[A-Z][a-z-]+ [a-z-]+$/.test(species)) throw new HttpError(400, "Which species?");
        const name = typeof body.name === "string" ? body.name : "";
        if (name.length > 80) throw new HttpError(400, "That name is too long.");
        send(res, 200, { relabelled: setSpeciesName(species, name, typeof body.old === "string" ? body.old : "") });
        return true;
      }
      case "GET /api/gaps": {
        // Species in your photos, and whether each is on your iNaturalist yet.
        // What's in the export folder is looked at each time: you may have deleted something there.
        const full = cachedGaps(requireCatalog());
        const { byLwm: _, ...report } = full;
        const species = markExported(full, exportedFiles(exportSettings().dir));
        send(res, 200, { ...report, species, inat:{ users: inatUsers(), job: inatJob, saved: loadSettings().inatUser ?? "" } });
        return true;
      }
      case "GET /api/export/photos": {
        // A species' photos for the crop window: labelled with it (or with it in the frame too), not rejected; one day's, for a sighting.
        const catalog = requireCatalog();
        const names = new Set(url.searchParams.getAll("species"));
        const day = url.searchParams.get("day");
        const all = listPhotosUnderAll(catalog, url.searchParams.getAll("folder"));
        const globals = all.map((p) => p.global);
        const labels = getLabels(globals);
        const flags = getFlags(globals);
        const kept = all.filter((p) => {
          const l = labels[p.global];
          if (!l || (flags[p.global] ?? Number(p.pick ?? 0)) === -1) return false;
          if (day && !p.captureTime?.startsWith(day)) return false;
          return names.has(l.species) || (l.also ?? []).some((n) => names.has(n));
        });
        const crops = cropsFor(catalog, kept);
        const photos = kept
          .sort((a, b) => (a.captureTime ?? "").localeCompare(b.captureTime ?? "") || a.name.localeCompare(b.name))
          .map((p) => ({ id: p.id, global: p.global, name: p.name, captureTime: p.captureTime, rotate: p.rotate, pick: flags[p.global] ?? Number(p.pick ?? 0), crop: crops.get(p.id)?.crop ?? {}, shape: crops.get(p.id)?.shape ?? null }));
        send(res, 200, { photos, settings: exportSettings() });
        return true;
      }
      case "POST /api/export/crops": {
        const body = await readJson(req);
        if (!body.crops || typeof body.crops !== "object") throw new HttpError(400, "No crops.");
        const crops = body.crops as Record<string, Crop>;
        // Light and colour saved by the photo editor (the `editor` branch) stay as they are.
        const saved = getEdits(Object.keys(crops));
        setEdits(
          Object.fromEntries(
            Object.entries(crops).map(([photo, c]) => {
              const { crop: _c, angle: _a, aspect: _s, ...rest } = saved[photo] ?? {};
              return [photo, { ...rest, ...cropOnly(c ?? {}) }];
            }),
          ),
        );
        send(res, 200, { ok: true });
        return true;
      }
      case "GET /api/keyword-roots": {
        // Where keywords go: as set, or as found in the catalog.
        const roots = catalog ? withCatalog(catalog, (db) => keywordRoots(readKeywordTree(db))) : keywordRoots();
        send(res, 200, { animals: joinPath(roots.animals), places: joinPath(roots.places), defaults: { animals: joinPath(DEFAULT_ROOTS.animals), places: joinPath(DEFAULT_ROOTS.places) } });
        return true;
      }
      case "POST /api/keyword-roots": {
        const body = await readJson(req);
        try {
          const roots = saveKeywordRoots({ animals: String(body.animals ?? ""), places: String(body.places ?? "") });
          send(res, 200, { animals: joinPath(roots.animals), places: joinPath(roots.places) });
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        return true;
      }
      case "GET /api/gpu": {
        // Which PyTorch build suggestions use: as chosen, or picked from the graphics card.
        const cards = graphicsCards();
        send(res, 200, { setting: gpuSetting(), detected: pickGpu(cards), using: workerGpu(), cards });
        return true;
      }
      case "POST /api/gpu": {
        const body = await readJson(req);
        try {
          saveGpuSetting(String(body.gpu ?? ""));
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        send(res, 200, { setting: gpuSetting(), using: workerGpu() });
        return true;
      }
      case "GET /api/export/settings": {
        send(res, 200, { settings: exportSettings(), defaults: DEFAULT_EXPORT });
        return true;
      }
      case "POST /api/export/settings": {
        const body = await readJson(req);
        try {
          send(res, 200, { settings: saveExportSettings(body.settings ?? {}, catalog ? photoRoots(catalog) : []) });
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        return true;
      }
      case "POST /api/export": {
        const body = await readJson(req);
        if (exportJob.running) throw new HttpError(409, "An export is running already.");
        const catalogPath = requireCatalog();
        const species = String(body.species ?? "").trim();
        if (!species) throw new HttpError(400, "No species to name the files by.");
        const ids: number[] = (Array.isArray(body.photos) ? body.photos : []).map(Number);
        if (!ids.length) throw new HttpError(400, "Tick the photos to export.");
        const photos = ids.map((id) => getPhoto(catalogPath, id)).filter((p) => p !== null);
        const gps = gpsFor(catalogPath, photos.map((p) => p.id));
        const crops = cropsFor(catalogPath, photos);
        const settings = exportSettings();
        exportJob = { running: true, progress: { done: 0, total: photos.length, current: null, files: [] }, error: null, dir: settings.dir, files: [] };
        exportPhotos(
          photos.map((p) => ({ global: p.global, file: p.file, name: p.name, captureTime: p.captureTime, species, rotate: p.rotate, crop: crops.get(p.id)?.crop ?? null, shape: crops.get(p.id)?.shape ?? null, gps: gps.get(p.id) ?? null })),
          (pr) => (exportJob.progress = { ...pr, files: [...pr.files] }),
        )
          .then((r) => (exportJob = { ...exportJob, running: false, files: r.files }))
          .catch((err) => (exportJob = { ...exportJob, running: false, error: err instanceof Error ? err.message : String(err), files: [...(exportJob.progress?.files ?? [])] }));
        send(res, 200, exportJob);
        return true;
      }
      case "GET /api/inat/corrections": {
        // Your observations whose identification now differs from your label.
        send(res, 200, cachedCorrections(requireCatalog()));
        return true;
      }
      case "POST /api/inat/corrections/accept": {
        const body = await readJson(req);
        const photos = body.photos;
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!Array.isArray(photos) || !photos.length || photos.length > 500 || !photos.every((p) => typeof p === "string")) throw new HttpError(400, "Expected a list of photos.");
        if (!name || name.length > 120) throw new HttpError(400, "Expected a species name.");
        send(res, 200, { updated: acceptCorrection(photos as string[], name) });
        return true;
      }
      case "POST /api/inat/corrections/keep": {
        const body = await readJson(req);
        const observation = Number(body.observation);
        const taxon = typeof body.taxon === "string" ? body.taxon : "";
        if (!Number.isInteger(observation) || observation <= 0 || !taxon) throw new HttpError(400, "Expected an observation and its taxon.");
        keepMine(observation, taxon);
        // labelsVersion moved: the list is worked out again.
        send(res, 200, { kept: true });
        return true;
      }
      case "GET /api/lwm-id": {
        // A photo's LWM ID, to paste into an observation uploaded without one.
        const photo = url.searchParams.get("photo") ?? "";
        if (!photo || photo.length > 100) throw new HttpError(400, "Expected a photo.");
        send(res, 200, { id: lwmId(photo), note: lwmNote(photo) });
        return true;
      }
      case "GET /api/export/job": {
        send(res, 200, exportJob);
        return true;
      }
      case "POST /api/export/open": {
        // Shows the export folder in Explorer (or Finder): the folder only, never a photo file.
        const dir = exportSettings().dir;
        await fs.mkdir(dir, { recursive: true });
        const [cmd, args] = process.platform === "win32" ? ["explorer.exe", [dir]] : process.platform === "darwin" ? ["open", [dir]] : ["xdg-open", [dir]];
        spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: false }).unref();
        send(res, 200, { ok: true });
        return true;
      }
      case "GET /api/species": {
        send(res, 200, { species: [...new Set([...usedSpecies(), ...loadSpecies()])] });
        return true;
      }
      default:
        return url.pathname.startsWith("/api/") ? (send(res, 404, { error: "No such endpoint." }), true) : false;
    }
  }

  async function serveStatic(url: URL, res: ServerResponse): Promise<boolean> {
    // "/inat" serves inat.html.
    const requested = url.pathname === "/" ? "/index.html" : path.extname(url.pathname) ? url.pathname : url.pathname + ".html";
    const resolved = path.join(WEB_ROOT, path.normalize(requested));
    if (!resolved.startsWith(WEB_ROOT)) {
      res.writeHead(403).end("Forbidden");
      return true;
    }
    try {
      const body = await fs.readFile(resolved);
      res.writeHead(200, {
        "content-type": CONTENT_TYPES[path.extname(resolved).toLowerCase()] ?? "application/octet-stream",
        "cache-control": "no-cache",
      });
      res.end(body);
      return true;
    } catch {
      return false;
    }
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      if (!isLocalHost(req.headers.host)) {
        res.writeHead(403, { "content-type": "text/plain" }).end("Local requests only.");
        return;
      }
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      try {
        if (await api(req, res, url)) return;
        if (await serveStatic(url, res)) return;
        res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        if (!res.headersSent) send(res, status, { error: err instanceof Error ? err.message : String(err) });
        else res.end();
      }
    })();
  });

  const port = await listen(server, options.port);
  if (options.lookUpNames) void lookUpNames();
  return {
    url: `http://${HOST}:${port}`,
    port,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

/** Uses the requested port, falling back to any free one if it is taken. */
function listen(server: http.Server, preferred: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE" && preferred !== 0) {
        server.removeListener("error", onError);
        server.listen(0, HOST, () => resolve((server.address() as { port: number }).port));
        return;
      }
      reject(err);
    };
    server.once("error", onError);
    server.listen(preferred, HOST, () => {
      server.removeListener("error", onError);
      resolve((server.address() as { port: number }).port);
    });
  });
}
