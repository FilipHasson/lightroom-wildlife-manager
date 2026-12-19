/**
 * Exports for iNaturalist: the photos of a species, cropped in the app's crop
 * window, saved as new JPEGs in a folder of your choosing. What's cropped is the
 * finished JPEG the camera stored in its raw, so nothing is decoded or developed.
 *
 * Photo files are only ever read. Crops live in the app's own database (like
 * Lightroom's catalog of edits); the only files written are the new JPEGs,
 * each under a name that's free, never over a file that's there.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSettings, saveSettings } from "./config.ts";
import type { Crop } from "./lightroom-crop.ts";
import { workerEnv, workerUnsupported } from "./gpu.ts";
import { lwmNote } from "./lwm-id.ts";
import { previewSource } from "./previews.ts";
import { workerCommand } from "./suggest.ts";

export interface ExportSettings {
  /** Where the JPEGs go. */
  dir: string;
  /** Long edge in pixels; smaller photos aren't enlarged. 3840 is 4K. */
  longEdge: number;
  /** JPEG quality, 1 to 100. */
  quality: number;
  /** File name: {species}, {date} (2025-08-24), {time} (18-09-30), {original} (DSC09021). */
  pattern: string;
  /** Keep the capture date and time, which iNaturalist reads as the observation's date. */
  keepDate: boolean;
  /** Keep the location, when the photo has one, which iNaturalist reads as where. */
  keepGps: boolean;
  /** Put the photo's LWM ID in the notes (src/core/lwm-id.ts), which iNaturalist shows publicly. */
  photoId: boolean;
  /** Close the crop window when Export is clicked; the export carries on. */
  closeAfter: boolean;
}

export const DEFAULT_EXPORT: ExportSettings = {
  dir: path.join(os.homedir(), "Pictures", "iNaturalist"),
  longEdge: 3840,
  quality: 90,
  pattern: "{species} {date}",
  keepDate: true,
  keepGps: true,
  photoId: true,
  closeAfter: true,
};

export function exportSettings(): ExportSettings {
  return { ...DEFAULT_EXPORT, ...(loadSettings().export ?? {}) };
}

/** Checks and saves new export settings; throws with what's wrong. */
export function saveExportSettings(next: Partial<ExportSettings>, photoRoots: string[] = []): ExportSettings {
  const s = { ...exportSettings(), ...next };
  s.dir = String(s.dir ?? "").trim();
  if (!s.dir || !path.isAbsolute(s.dir)) throw new Error("Choose a folder, as a full path (like C:\\Users\\you\\Pictures\\iNaturalist).");
  const dir = norm(s.dir);
  if (photoRoots.some((r) => dir === norm(r) || dir.startsWith(`${norm(r)}/`)))
    throw new Error("That folder is inside your photo library. Exports go somewhere of their own, so Lightroom's folders only ever hold your photos.");
  s.longEdge = Math.round(Number(s.longEdge));
  if (!(s.longEdge >= 256 && s.longEdge <= 20000)) throw new Error("The long edge is between 256 and 20000 pixels.");
  s.quality = Math.round(Number(s.quality));
  if (!(s.quality >= 1 && s.quality <= 100)) throw new Error("JPEG quality is between 1 and 100.");
  s.pattern = String(s.pattern ?? "").trim();
  if (!s.pattern.includes("{species}")) throw new Error("The file name needs {species} in it.");
  s.keepDate = !!s.keepDate;
  s.keepGps = !!s.keepGps;
  s.photoId = !!s.photoId;
  s.closeAfter = !!s.closeAfter;
  const settings = loadSettings();
  settings.export = s;
  saveSettings(settings);
  return s;
}

const norm = (p: string) => p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

/** A file name (no extension) from the pattern, with nothing Windows refuses. */
export function exportName(pattern: string, photo: { species: string; captureTime: string | null; name: string }): string {
  const date = photo.captureTime?.slice(0, 10) ?? "";
  const time = photo.captureTime?.slice(11, 19).replaceAll(":", "-") ?? "";
  const original = photo.name.replace(/\.[^.]+$/, "");
  const name = pattern
    .replaceAll("{species}", photo.species)
    .replaceAll("{date}", date)
    .replaceAll("{time}", time)
    .replaceAll("{original}", original)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  return name || "photo";
}

/** The name itself if free in `dir`, else name-1, name-2…; `taken` holds names given out already in this export. */
export function freeName(dir: string, base: string, taken: Set<string>): string {
  for (let n = 0; ; n++) {
    const name = `${n ? `${base}-${n}` : base}.jpg`;
    if (!taken.has(name.toLowerCase()) && !fs.existsSync(path.join(dir, name))) {
      taken.add(name.toLowerCase());
      return name;
    }
  }
}

/** "2025-08-24T18:09:30" → "2025:08:24 18:09:30", as EXIF writes dates. */
export function exifDate(captureTime: string | null): string | null {
  const m = captureTime?.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}:${m[3]} ${m[4]}:${m[5]}:${m[6]}` : null;
}

// ---- The render process (worker/bird_worker/render.py) ----

let proc: ChildProcess | null = null;
let ready: Promise<void> | null = null;
let nextId = 0;
const waiting = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
let idleTimer: NodeJS.Timeout | null = null;
/** For tests: run something else in place of `uv run … bird-render`. */
export const renderCommand: { cmd?: [string, string[]] } = {};

function start(): Promise<void> {
  if (ready) return ready;
  const unsupported = renderCommand.cmd ? null : workerUnsupported();
  if (unsupported) return Promise.reject(new Error(unsupported));
  const [cmd, args] = renderCommand.cmd ?? workerCommand("bird-render");
  const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: workerEnv(), windowsHide: true });
  proc = p;
  let errText = "";
  ready = new Promise((resolve, reject) => {
    let buf = "";
    p.stdout!.setEncoding("utf8");
    p.stdout!.on("data", (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.ready) resolve();
        const w = waiting.get(Number(msg.id));
        if (!w) continue;
        waiting.delete(Number(msg.id));
        if (msg.error) w.reject(new Error(String(msg.error)));
        else w.resolve(msg);
      }
    });
    p.stderr!.setEncoding("utf8");
    p.stderr!.on("data", (d: string) => (errText = (errText + d).slice(-2000)));
    const fail = (why: string) => {
      const err = new Error(why);
      reject(err);
      for (const w of waiting.values()) w.reject(err);
      waiting.clear();
      proc = null;
      ready = null;
    };
    p.on("error", (err) => fail((err as NodeJS.ErrnoException).code === "ENOENT" ? "Couldn't run uv. Install it (winget install astral-sh.uv), or set LBM_UV to its path." : err.message));
    p.on("exit", (code) => fail(`The photo renderer stopped (${code}). ${errText.trim().split("\n").pop() ?? ""}`.trim()));
  });
  return ready;
}

/** One request to the renderer; it stops itself after two idle minutes. */
async function render(req: Record<string, unknown>): Promise<Record<string, unknown>> {
  await start();
  if (idleTimer) clearTimeout(idleTimer);
  const id = ++nextId;
  const reply = new Promise<Record<string, unknown>>((resolve, reject) => waiting.set(id, { resolve, reject }));
  proc!.stdin!.write(`${JSON.stringify({ ...req, id })}\n`);
  try {
    return await reply;
  } finally {
    if (!waiting.size) idleTimer = setTimeout(stopRenderer, 120_000);
  }
}

export function stopRenderer(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  proc?.stdin?.end();
  proc?.kill();
  proc = null;
  ready = null;
}

export interface ExportItem {
  /** Lightroom's id_global, which the LWM ID is made from. */
  global: string;
  file: string;
  name: string;
  captureTime: string | null;
  species: string;
  /** The turn to upright, degrees clockwise. */
  rotate: number;
  crop: Crop | null;
  /** The raw's upright size, when the crop is Lightroom's: left out if the camera's JPEG is another shape. */
  shape: [number, number] | null;
  gps: { lat: number; lon: number } | null;
}

export interface ExportProgress {
  done: number;
  total: number;
  current: string | null;
  files: string[];
}

/**
 * Exports photos one after another into the settings' folder; returns the files written. A photo
 * with no JPEG inside it doesn't stop the rest: they're exported, then it throws saying which.
 */
export async function exportPhotos(items: ExportItem[], progress: (p: ExportProgress) => void = () => {}): Promise<{ dir: string; files: string[] }> {
  const s = exportSettings();
  fs.mkdirSync(s.dir, { recursive: true });
  const taken = new Set<string>();
  const files: string[] = [];
  const bare: string[] = [];
  for (const [i, item] of items.entries()) {
    progress({ done: i, total: items.length, current: item.name, files });
    const source = previewSource(item.file, "full");
    if (!source) {
      bare.push(item.name);
      continue;
    }
    const name = freeName(s.dir, exportName(s.pattern, item), taken);
    const exif = {
      date: s.keepDate ? exifDate(item.captureTime) : null,
      ...(s.keepGps && item.gps ? item.gps : {}),
      // iNaturalist fills the observation's notes with this.
      description: s.photoId ? lwmNote(item.global) : item.species,
    };
    await render({ op: "export", ...source, rotate: item.rotate, crop: item.crop?.crop ?? null, angle: item.crop?.angle ?? 0, shape: item.shape, out: path.join(s.dir, name), longEdge: s.longEdge, quality: s.quality, exif });
    files.push(name);
  }
  progress({ done: items.length, total: items.length, current: null, files });
  if (bare.length)
    throw new Error(`${bare.slice(0, 3).join(", ")}${bare.length > 3 ? ` and ${bare.length - 3} more` : ""} ${bare.length > 1 ? "have no picture inside them" : "has no picture inside it"} to crop. Scan the folder on the Catalog page first, which makes one.`);
  return { dir: s.dir, files };
}
