/**
 * Names what's in an area you draw on a photo in the viewer. A worker loads
 * the models on the first request (about 30 s) and stays loaded for the next
 * ones, until it has been idle for ten minutes or a scan needs the GPU.
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { getPhoto } from "./catalog.ts";
import { workerEnv, workerUnsupported } from "./gpu.ts";
import { folderRegion, speciesNames } from "./labels.ts";
import type { Guess, NotBird } from "./labels.ts";
import { canDecode, decodedFor, previewSource } from "./previews.ts";
import { birdName, birdsFor, groupName, jobState, workerCommand } from "./suggest.ts";

const IDLE_MS = 10 * 60 * 1000;

export interface AreaResult {
  top: Guess[];
  notBird: NotBird | null;
  /** When the area isn't a bird or a listed animal: the best of every animal species. */
  anyAnimal: (Guess & { group: string })[];
  /** The area's size in the full-size image, in pixels. */
  pixels: [number, number];
}

/** What the identify worker is doing, for the viewer to show while it waits. */
export const identifyState = { busy: false, message: "" };

let proc: ChildProcess | null = null;
let idle: ReturnType<typeof setTimeout> | null = null;
let nextId = 1;
const waiting = new Map<number, { resolve: (r: AreaResult) => void; reject: (e: Error) => void }>();

function failAll(message: string): void {
  for (const w of waiting.values()) w.reject(new Error(message));
  waiting.clear();
  identifyState.busy = false;
}

/** Frees the GPU: a scan is starting, or nothing has been asked for a while. */
export function stopIdentify(): void {
  if (idle) clearTimeout(idle);
  idle = null;
  const p = proc;
  proc = null;
  p?.kill();
  failAll("Stopped: a scan needed the GPU.");
}

function worker(command?: [string, string[]]): ChildProcess {
  if (proc) return proc;
  const [cmd, args] = command ?? workerCommand("bird-worker");
  const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: workerEnv(), windowsHide: true });
  proc = p;
  identifyState.message = "Loading the models (the first area takes about half a minute)";
  let buffer = "";
  p.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    if (proc !== p) return;
    buffer += chunk;
    let n: number;
    while ((n = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, n).trim();
      buffer = buffer.slice(n + 1);
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (e.event === "stage") identifyState.message = String(e.message);
      else if (e.event === "error") failAll(String(e.message));
      else if (e.event === "identified") {
        const w = waiting.get(Number(e.id));
        waiting.delete(Number(e.id));
        identifyState.busy = waiting.size > 0;
        identifyState.message = "";
        if (!w) continue;
        if (e.error) {
          w.reject(new Error(String(e.error)));
          continue;
        }
        const top = ((e.top as { species: string; common: string; family: string; p: number }[]) ?? []).map(
          (t): Guess => ({ name: birdName(t.common, t.species), species: t.species, family: t.family, p: t.p }),
        );
        const notBird = (e.notBird as NotBird | null) ?? null;
        if (notBird) notBird.label = notBird.name || groupName(notBird.group);
        const anyAnimal = ((e.anyAnimal as { species: string; common: string; family: string; group: string; p: number }[]) ?? []).map((t) => ({
          name: birdName(t.common, t.species),
          species: t.species,
          family: t.family,
          group: t.group,
          p: t.p,
        }));
        w.resolve({ top, notBird, anyAnimal, pixels: e.pixels as [number, number] });
      }
    }
  });
  p.stderr!.resume();
  p.on("close", () => {
    if (proc !== p) return;
    proc = null;
    failAll("The worker stopped.");
  });
  p.stdin!.on("error", () => {});
  return p;
}

/**
 * Identifies the area `box` ([x0, y0, x1, y1] as fractions of the photo as
 * stored, before turning it upright) of one photo, from its full-size JPEG.
 */
export async function identifyArea(catalog: string, photoId: number, box: number[], command?: [string, string[]]): Promise<AreaResult> {
  if (jobState().running) throw new Error("A scan is using the GPU. Try again when it finishes.");
  const unsupported = command ? null : workerUnsupported();
  if (unsupported) throw new Error(unsupported);
  const photo = getPhoto(catalog, photoId);
  if (!photo) throw new Error("That photo isn't in the catalog.");
  const preview = previewSource(photo.file, "preview");
  const full = previewSource(photo.file, "full") ?? preview;
  // No preview inside and none decoded yet: the worker decodes it, as a scan would.
  const decode = !full && canDecode(photo.file) ? decodedFor(photo.file) : undefined;
  if (!full && !decode) throw new Error("This photo has no readable preview.");
  const where = folderRegion(photo.folder)?.region;
  const allowed = where ? await birdsFor({ id: where.id, name: where.name }) : null;
  const p = worker(command);
  if (idle) clearTimeout(idle);
  idle = setTimeout(stopIdentify, IDLE_MS);
  const id = nextId++;
  identifyState.busy = true;
  const result = new Promise<AreaResult>((resolve, reject) => waiting.set(id, { resolve, reject }));
  p.stdin!.write(
    JSON.stringify({
      identify: id,
      // The worker crops from the full-size JPEG: file and span say where it is.
      photo: full ? { file: full.file, preview: full.span, full: null, rotate: photo.rotate } : { file: photo.file, preview: null, full: null, decode, rotate: photo.rotate },
      box,
      allowed,
      region: where?.name ?? null,
      commonNames: speciesNames(),
    }) + "\n",
  );
  return result;
}
