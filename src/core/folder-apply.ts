/**
 * Applies the species-folder plan (folders.ts) to the disk and the catalog, in
 * batches of about `size` photos, never all at once. The catalog rules are the
 * keyword writes' (Lightroom closed, a record before anything changes, a
 * backup, all or nothing), plus, because files move:
 *
 * - Each batch is re-planned from the catalog and disk as they are when it
 *   starts, saves its own record (every step, so it can be undone), then runs
 *   in one exclusive transaction. Disk steps happen inside it; on any failure
 *   the transaction rolls back and the disk steps done are reversed, newest
 *   first. If one can't be, the error names it.
 * - After each batch every moved file and folder is checked on disk and in the
 *   catalog. The next batch starts only if that check passes.
 * - Files and folders are renamed, never copied: they stay on their drive.
 * - The catalog is backed up once per run, before the first batch.
 * - Only Lightroom's folder rows (pathFromRoot), file rows (folder) and new
 *   folder rows change. Folder ids stay, so collections, labels and favourites
 *   on a folder follow it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { configDir } from "./config.ts";
import { planCatalogFolders } from "./folders.ts";
import type { FolderPlan } from "./folders.ts";
import { BACKUP_DIR, isLightroomOpen, KNOWN_DB_VERSIONS, stamp, writeDurable } from "./keywords.ts";
import { moveFolderKeys } from "./labels.ts";

export const DEFAULT_BATCH = 200;

export interface FolderProgress {
  step: "backup" | "batch" | "check" | "done";
  /** The batch at work, from 1. */
  batch: number;
  /** Photos moved so far in the run (a renamed folder counts all of its photos). */
  done: number;
  total: number;
  /** Backup pages, while backing up. */
  backup?: { done: number; total: number };
}

/** One step on disk, in the order done. Paths are full, with forward slashes. */
export type DiskStep = { kind: "mkdir"; path: string } | { kind: "rename"; from: string; to: string };

export interface FolderBatchRecord {
  version: 1;
  kind: "folders";
  /** The run's stamp: batches of one run share it. */
  run: string;
  batch: number;
  at: string;
  catalog: string;
  backup: string;
  createdFolders: { id: number; root: number; path: string }[];
  /** Folder rows whose pathFromRoot changed (a renamed folder and all inside it). */
  folderRows: { id: number; from: string; to: string }[];
  /** File rows moved to another folder; `name` when the target already had its name, so it was given a free one ("DSC0001-1"). */
  fileRows: { id: number; from: number; to: number; name?: { from: string; to: string; ext: string } }[];
  disk: DiskStep[];
  /** This app's own folder keys (regions, Not wildlife) moved with renamed folders. */
  keys: { from: string; to: string }[];
  summary: { renames: number; nests: number; creates: number; photos: number; files: number; /** Photos given a new name because theirs was taken. */ renamedFiles?: number };
  undoneAt?: string;
  /** Set when the batch didn't go through: everything was put back, or the message says what wasn't. */
  failed?: string;
}

/** Where folder-write records go: one JSON file per batch. */
export function folderRecordsDir(): string {
  return path.join(configDir(), "folder writes");
}

const lower = (s: string) => s.toLowerCase();
const leaf = (folder: string) => folder.replace(/\/$/, "").split("/").pop()!;
const parentOf = (folder: string) => folder.replace(/[^/]+\/$/, "");
const noSlash = (p: string) => p.replace(/\/$/, "");

function checkCatalog(catalog: string, db: DatabaseSync): void {
  if (isLightroomOpen(catalog)) throw new Error("Lightroom has this catalog open. Quit Lightroom, then apply the folder changes.");
  const version = String((db.prepare("SELECT value FROM Adobe_variablesTable WHERE name = 'Adobe_DBVersion'").get() as { value: unknown } | undefined)?.value ?? "");
  if (!KNOWN_DB_VERSIONS.includes(version)) throw new Error(`This catalog is version ${version || "unknown"}; folders are only changed in version ${KNOWN_DB_VERSIONS.join(", ")}, the one checked.`);
}

function counter(db: DatabaseSync): number {
  const row = db.prepare("SELECT value FROM Adobe_variablesTable WHERE name = 'Adobe_entityIDCounter'").get() as { value: number } | undefined;
  if (!row) throw new Error("The catalog has no id counter; nothing was changed.");
  return Number(row.value);
}

interface Batch {
  record: Omit<FolderBatchRecord, "version" | "kind" | "run" | "batch" | "at" | "catalog" | "backup">;
  /** Ids used from Adobe_entityIDCounter: the counter's new value. */
  next: number;
  start: number;
}

/**
 * The next batch from a fresh plan: folder renames and folder moves first
 * (each whole, however many photos it holds), then photo moves, until about
 * `size` photos. Checks every step against the disk and catalog first.
 */
function buildBatch(db: DatabaseSync, plan: FolderPlan, size: number): Batch | null {
  const roots = db.prepare("SELECT id_local AS id, absolutePath AS path FROM AgLibraryRootFolder").all() as { id: number; path: string }[];
  const rootOf = (abs: string) => {
    const r = roots.find((x) => lower(abs).startsWith(lower(x.path)));
    if (!r) throw new Error(`${abs} isn't under any of the catalog's folders.`);
    return { root: r.id, rel: abs.slice(r.path.length), base: r.path };
  };
  const folderRows = db.prepare("SELECT id_local AS id, pathFromRoot AS path FROM AgLibraryFolder WHERE rootFolder = ?");
  const rowsByRoot = new Map<number, { id: number; path: string }[]>();
  const rowsOf = (root: number) => {
    if (!rowsByRoot.has(root)) rowsByRoot.set(root, folderRows.all(root) as { id: number; path: string }[]);
    return rowsByRoot.get(root)!;
  };
  const findFolder = (abs: string) => {
    const { root, rel } = rootOf(abs);
    return rowsOf(root).find((r) => lower(r.path) === lower(rel)) ?? null;
  };

  const start = counter(db);
  let next = start;
  const rec: Batch["record"] = { createdFolders: [], folderRows: [], fileRows: [], disk: [], keys: [], summary: { renames: 0, nests: 0, creates: 0, photos: 0, files: 0 } };
  const made = new Map<string, number>();
  /** The catalog row for a folder, made (on disk too) if there isn't one. */
  const ensureFolder = (abs: string): number => {
    const known = findFolder(abs) ?? (made.has(lower(abs)) ? { id: made.get(lower(abs))! } : null);
    if (known) return known.id;
    const parent = parentOf(abs);
    if (!findFolder(parent) && !made.has(lower(parent))) throw new Error(`${noSlash(parent)} isn't in the catalog, so ${leaf(abs)} can't be made inside it.`);
    if (fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) throw new Error(`${noSlash(abs)} exists and isn't a folder.`);
    const { root, rel } = rootOf(abs);
    const id = ++next;
    rec.createdFolders.push({ id, root, path: rel });
    if (!fs.existsSync(abs)) rec.disk.push({ kind: "mkdir", path: abs });
    made.set(lower(abs), id);
    rec.summary.creates++;
    return id;
  };

  // Each whole folder that's renamed or moved, as one step.
  const folderOps = [
    ...plan.renames.map((r) => ({ from: r.from, to: r.to, photos: r.photos, into: null as string | null })),
    ...plan.nests.map((n) => ({ from: n.folder, to: `${n.into}${leaf(n.folder)}/`, photos: n.photos, into: n.into })),
  ];
  let photos = 0;
  for (const op of folderOps) {
    if (photos > 0 && photos + op.photos > size) break;
    if (!fs.existsSync(op.from)) throw new Error(`${noSlash(op.from)} isn't on disk.`);
    if (lower(op.from) === lower(op.to)) throw new Error(`${noSlash(op.from)} would only change its capitals; rename it in Lightroom.`);
    if (fs.existsSync(op.to)) throw new Error(`${noSlash(op.to)} already exists, so ${leaf(op.from)} can't take its place.`);
    if (findFolder(op.to)) throw new Error(`The catalog already has ${noSlash(op.to)}.`);
    const source = findFolder(op.from);
    if (!source) throw new Error(`${noSlash(op.from)} isn't in the catalog.`);
    if (op.into) ensureFolder(op.into);
    const from = rootOf(op.from);
    const to = rootOf(op.to);
    if (from.root !== to.root) throw new Error(`${leaf(op.from)} would move to another drive folder; that's Lightroom's job.`);
    for (const r of rowsOf(from.root)) {
      if (lower(r.path).startsWith(lower(from.rel))) rec.folderRows.push({ id: r.id, from: r.path, to: to.rel + r.path.slice(from.rel.length) });
    }
    rec.disk.push({ kind: "rename", from: noSlash(op.from), to: noSlash(op.to) });
    rec.keys.push({ from: op.from, to: op.to });
    if (op.into) rec.summary.nests++;
    else rec.summary.renames++;
    photos += op.photos;
  }

  // Then photos, a file at a time, with their sidecars.
  const fileOf = db.prepare(
    "SELECT f.id_local AS id, f.baseName AS base, f.extension AS ext, f.sidecarExtensions AS sidecars, f.folder AS folder FROM Adobe_images i JOIN AgLibraryFile f ON f.id_local = i.rootFile WHERE i.id_local = ?",
  );
  const filesIn = db.prepare("SELECT id_local AS id, baseName AS base, extension AS ext FROM AgLibraryFile WHERE folder = ?");
  const listing = new Map<string, string[]>();
  const onDisk = (dir: string) => {
    if (!listing.has(dir)) listing.set(dir, fs.readdirSync(dir));
    return listing.get(dir)!;
  };
  const taken = new Map<string, Set<string>>();
  const namesIn = (folderId: number, dir: string) => {
    const key = `${folderId}`;
    if (!taken.has(key)) {
      const names = new Set((filesIn.all(folderId) as { base: string; ext: string }[]).map((f) => lower(`${f.base}.${f.ext}`)));
      if (fs.existsSync(dir)) for (const n of onDisk(dir)) names.add(lower(n));
      taken.set(key, names);
    }
    return taken.get(key)!;
  };
  for (const move of plan.moves) {
    if (photos >= size) break;
    // Whole groups of photos sharing a base name (a raw and its JPEG, a stack): a batch never splits one.
    const groups = new Map<string, number[]>();
    for (const id of move.ids) {
      const f = fileOf.get(id) as { base: string } | undefined;
      const key = f ? lower(f.base) : `#${id}`;
      groups.set(key, [...(groups.get(key) ?? []), id]);
    }
    const ids: number[] = [];
    for (const g of groups.values()) {
      if (ids.length && photos + ids.length + g.length > size) break;
      ids.push(...g);
    }
    const source = findFolder(move.from);
    if (!source) throw new Error(`${noSlash(move.from)} isn't in the catalog.`);
    const target = ensureFolder(move.to);
    const fromDir = noSlash(move.from);
    const toDir = noSlash(move.to);
    const moving = new Set<number>();
    const rows = ids.map((id) => fileOf.get(id) as { id: number; base: string; ext: string; sidecars: string | null; folder: number } | undefined);
    for (const f of rows) if (f) moving.add(f.id);
    // Files sharing a base name share sidecars (DSC0001.ARW and DSC0001.JPG, one .xmp).
    const sameBase = new Map<string, number[]>();
    for (const f of filesIn.all(source.id) as { id: number; base: string }[]) sameBase.set(lower(f.base), [...(sameBase.get(lower(f.base)) ?? []), f.id]);
    const names = namesIn(target, move.to);
    // Photos sharing a base name keep sharing one when they have to be renamed (DSC0001.ARW and DSC0001.JPG both become DSC0001-1).
    const newBase = new Map<string, string>();
    for (const f of rows) {
      if (!f) continue;
      if (f.folder !== source.id) throw new Error(`A photo planned to leave ${leaf(move.from)} isn't in it any more. Nothing in this batch was changed.`);
      if (rec.fileRows.some((x) => x.id === f.id)) continue;
      const others = (sameBase.get(lower(f.base)) ?? []).filter((id) => !moving.has(id));
      if (others.length) throw new Error(`${f.base}.${f.ext} shares its name (and sidecars) with another photo in ${leaf(move.from)} that isn't moving; move them together in Lightroom.`);
      const main = `${f.base}.${f.ext}`;
      const listed = onDisk(fromDir);
      const actual = listed.find((n) => lower(n) === lower(main));
      if (!actual) throw new Error(`${main} isn't in ${fromDir} on disk.`);
      const sidecars = (f.sidecars ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const files = [actual, ...sidecars.map((ext) => listed.find((n) => lower(n) === lower(`${f.base}.${ext}`))).filter((n): n is string => !!n)];
      // The target already has the name: the next free "-1", "-2"… for the photo and its sidecars alike.
      const ownBase = actual.slice(0, f.base.length);
      const free = (base: string) => files.every((n) => !names.has(lower(base + n.slice(f.base.length))));
      let base = newBase.get(lower(f.base)) ?? (free(ownBase) ? ownBase : null);
      for (let n = 1; base === null && n < 1000; n++) if (free(`${ownBase}-${n}`)) base = `${ownBase}-${n}`;
      if (base === null || !free(base)) throw new Error(`${leaf(move.to)} has no free name for ${main}.`);
      newBase.set(lower(f.base), base);
      for (const name of files) {
        const to = base + name.slice(f.base.length);
        names.add(lower(to));
        rec.disk.push({ kind: "rename", from: `${fromDir}/${name}`, to: `${toDir}/${to}` });
        rec.summary.files++;
      }
      if (base === ownBase) rec.fileRows.push({ id: f.id, from: source.id, to: target });
      else {
        rec.fileRows.push({ id: f.id, from: source.id, to: target, name: { from: f.base, to: base, ext: f.ext } });
        rec.summary.renamedFiles = (rec.summary.renamedFiles ?? 0) + 1;
      }
    }
    photos += ids.length;
  }
  rec.summary.photos = photos;
  if (!rec.disk.length && !rec.folderRows.length && !rec.fileRows.length && !rec.createdFolders.length) return null;
  return { record: rec, next, start };
}

function doStep(step: DiskStep): void {
  if (step.kind === "mkdir") fs.mkdirSync(step.path);
  else {
    if (fs.existsSync(step.to)) throw new Error(`${step.to} already exists.`);
    fs.renameSync(step.from, step.to);
  }
}

function undoStep(step: DiskStep): void {
  if (step.kind === "mkdir") fs.rmdirSync(step.path);
  else {
    if (fs.existsSync(step.from)) throw new Error(`${step.from} is back already.`);
    fs.renameSync(step.to, step.from);
  }
}

/** Reverses steps, newest first; the error names any it couldn't. */
function reverse(steps: DiskStep[], why: unknown): Error {
  const stuck: string[] = [];
  for (const s of [...steps].reverse()) {
    try {
      undoStep(s);
    } catch {
      stuck.push(s.kind === "mkdir" ? `folder ${s.path} (made new)` : `${s.to} (was ${s.from})`);
    }
  }
  const message = why instanceof Error ? why.message : String(why);
  return new Error(
    stuck.length
      ? `${message} The catalog wasn't changed, but these couldn't be put back on disk; move them back by hand: ${stuck.join("; ")}.`
      : `${message} Nothing was changed: the catalog rolled back and every file was put back.`,
  );
}

/** Runs one batch's record against the catalog and disk, all or nothing. */
/** Lets the server answer in between (progress polls): without it a whole run blocks, and the page sits on "Backing up". */
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

async function runBatch(db: DatabaseSync, catalog: string, b: Batch, rec: FolderBatchRecord, tick: (n: number) => void, failAfter?: number): Promise<void> {
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch {
    throw new Error("Something else is using the catalog. Is Lightroom still running? Nothing was changed.");
  }
  const done: DiskStep[] = [];
  try {
    if (counter(db) !== b.start) throw new Error("The catalog changed while this batch was being planned.");
    if (isLightroomOpen(catalog)) throw new Error("Lightroom opened the catalog.");
    const addFolder = db.prepare("INSERT INTO AgLibraryFolder (id_local, id_global, parentId, pathFromRoot, rootFolder) VALUES (?, ?, NULL, ?, ?)");
    for (const f of rec.createdFolders) addFolder.run(f.id, crypto.randomUUID().toUpperCase(), f.path, f.root);
    const moveFolder = db.prepare("UPDATE AgLibraryFolder SET pathFromRoot = ? WHERE id_local = ? AND pathFromRoot = ?");
    // Deepest first, so no two rows ever share a path on the way.
    for (const f of [...rec.folderRows].sort((x, y) => y.from.length - x.from.length)) {
      if (Number(moveFolder.run(f.to, f.id, f.from).changes) !== 1) throw new Error(`The catalog's folder ${f.from} changed.`);
    }
    const moveFile = db.prepare("UPDATE AgLibraryFile SET folder = ? WHERE id_local = ? AND folder = ?");
    const moveRenamed = db.prepare("UPDATE AgLibraryFile SET folder = ?, baseName = ?, idx_filename = ?, lc_idx_filename = ? WHERE id_local = ? AND folder = ? AND baseName = ?");
    for (const f of rec.fileRows) {
      const changed = f.name
        ? moveRenamed.run(f.to, f.name.to, `${f.name.to}.${f.name.ext}`, lower(`${f.name.to}.${f.name.ext}`), f.id, f.from, f.name.from).changes
        : moveFile.run(f.to, f.id, f.from).changes;
      if (Number(changed) !== 1) throw new Error("A photo's file changed folder or name in the catalog.");
    }
    if (b.next !== b.start) db.prepare("UPDATE Adobe_variablesTable SET value = ? WHERE name = 'Adobe_entityIDCounter'").run(b.next);
    const progressFile = `${recordFile(rec)}.progress`;
    for (const step of rec.disk) {
      if (failAfter !== undefined && done.length === failAfter) throw new Error("Stopped on purpose (test).");
      doStep(step);
      done.push(step);
      fs.appendFileSync(progressFile, `${JSON.stringify(step)}\n`);
      if (step.kind === "rename") tick(1);
      if (done.length % 25 === 0) await breathe();
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // nothing to roll back
    }
    throw reverse(done, err);
  }
  // This app's own folder keys follow renamed folders.
  for (const k of rec.keys) moveFolderKeys(k.from, k.to);
}

/** After a batch: every step on disk and every row in the catalog is where the record says. */
function checkBatch(db: DatabaseSync, rec: FolderBatchRecord): void {
  const wrong: string[] = [];
  for (const s of rec.disk) {
    if (s.kind === "mkdir" && !fs.existsSync(s.path)) wrong.push(`${s.path} wasn't made`);
    if (s.kind === "rename" && (!fs.existsSync(s.to) || fs.existsSync(s.from))) wrong.push(`${s.from} → ${s.to}`);
  }
  const folder = db.prepare("SELECT pathFromRoot AS path FROM AgLibraryFolder WHERE id_local = ?");
  for (const f of rec.folderRows) if ((folder.get(f.id) as { path: string } | undefined)?.path !== f.to) wrong.push(`catalog folder ${f.to}`);
  for (const f of rec.createdFolders) if ((folder.get(f.id) as { path: string } | undefined)?.path !== f.path) wrong.push(`catalog folder ${f.path}`);
  const file = db.prepare("SELECT folder, baseName FROM AgLibraryFile WHERE id_local = ?");
  for (const f of rec.fileRows) {
    const row = file.get(f.id) as { folder: number; baseName: string } | undefined;
    if (row?.folder !== f.to || (f.name && row.baseName !== f.name.to)) wrong.push(`catalog file ${f.id}`);
  }
  if (wrong.length) throw new Error(`Batch ${rec.batch} didn't check out, so no more batches ran: ${wrong.slice(0, 5).join("; ")}${wrong.length > 5 ? ` and ${wrong.length - 5} more` : ""}. Its record can undo it.`);
}

function recordFile(rec: Pick<FolderBatchRecord, "run" | "batch">): string {
  return path.join(folderRecordsDir(), `${rec.run} folders ${String(rec.batch).padStart(3, "0")}.json`);
}

/** What a plan would do, to tell whether a batch changed it. */
function signature(plan: FolderPlan): string {
  return JSON.stringify([plan.renames.map((r) => [r.from, r.to]), plan.nests.map((n) => [n.folder, n.into]), plan.moves.map((m) => [m.from, m.to, m.photos]), plan.creates.map((c) => c.folder)]);
}

/** Photos the plan would move: whole folders count all their photos. */
export function planPhotos(plan: FolderPlan): number {
  return plan.renames.reduce((t, r) => t + r.photos, 0) + plan.nests.reduce((t, n) => t + n.photos, 0) + plan.moves.reduce((t, m) => t + m.photos, 0);
}

/**
 * Applies the folder plan for `paths` in batches of about `size` photos, one
 * after another, stopping at the first problem. Returns the batches' records.
 */
export async function applyFolderChanges(
  catalog: string,
  paths: string[],
  size = DEFAULT_BATCH,
  progress: (p: FolderProgress) => void = () => {},
  options: { backupDir?: string; plan?: (catalog: string, paths: string[]) => FolderPlan; /** Tests only: fail each batch after this many disk steps. */ failAfter?: number } = {},
): Promise<FolderBatchRecord[]> {
  if (!(size >= 1)) throw new Error("A batch needs at least one photo.");
  const planFor = options.plan ?? planCatalogFolders;
  const db = new DatabaseSync(catalog);
  const done: FolderBatchRecord[] = [];
  try {
    checkCatalog(catalog, db);
    let plan = planFor(catalog, paths);
    let total = planPhotos(plan);
    if (!total && !plan.creates.length) throw new Error("Every species here is already in its own folder. Nothing to change.");
    fs.mkdirSync(folderRecordsDir(), { recursive: true });
    const dir = options.backupDir ?? path.join(path.dirname(catalog), BACKUP_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(catalog, ".lrcat");
    let run = stamp();
    for (let n = 2; fs.existsSync(path.join(dir, `${base} ${run}.lrcat`)); n++) run = `${stamp()} (${n})`;
    const backupFile = path.join(dir, `${base} ${run}.lrcat`);
    let moved = 0;
    // Every plan seen in this run: one coming back means batches are going round in a circle.
    const seen = new Set<string>([signature(plan)]);
    for (let batch = 1; ; batch++) {
      checkCatalog(catalog, db);
      const b = buildBatch(db, plan, size);
      if (!b) break;
      const rec: FolderBatchRecord = { version: 1, kind: "folders", run, batch, at: new Date().toISOString(), catalog, backup: backupFile, ...b.record };
      try {
        writeDurable(recordFile(rec), `${JSON.stringify(rec, null, 2)}\n`);
      } catch (err) {
        throw new Error(`Couldn't save the record of batch ${batch}, so it wasn't run. ${err instanceof Error ? err.message : String(err)}`);
      }
      if (batch === 1) {
        progress({ step: "backup", batch, done: 0, total, backup: { done: 0, total: 1 } });
        await backup(db, backupFile, {
          rate: 2000,
          progress: ({ totalPages, remainingPages }) => progress({ step: "backup", batch, done: 0, total, backup: { done: totalPages - remainingPages, total: totalPages } }),
        });
      }
      progress({ step: "batch", batch, done: moved, total });
      const before = moved;
      const files = rec.disk.filter((s) => s.kind === "rename").length;
      let stepped = 0;
      try {
        await runBatch(db, catalog, b, rec, () => {
        stepped++;
        progress({ step: "batch", batch, done: Math.min(total, before + Math.round((rec.summary.photos * stepped) / Math.max(1, files))), total });
      }, options.failAfter);
      } catch (err) {
        rec.failed = err instanceof Error ? err.message : String(err);
        fs.writeFileSync(recordFile(rec), `${JSON.stringify(rec, null, 2)}\n`);
        throw err;
      }
      moved = before + rec.summary.photos;
      progress({ step: "check", batch, done: moved, total });
      await breathe();
      checkBatch(db, rec);
      done.push(rec);
      // Re-planned for the next batch.
      await breathe();
      plan = planFor(catalog, paths);
      // A plan that comes back the same after a batch would go round for ever.
      const now = planPhotos(plan) + plan.creates.length;
      const sig = signature(plan);
      if (now > 0 && seen.has(sig)) throw new Error(`After batch ${batch} the plan came back to one it had already done, so no more batches ran. Nothing is wrong with the batches that went through.`);
      seen.add(sig);
      // What's left can grow (a folder that's whole now moves as one): the bar follows it.
      total = Math.max(total, moved + now);
      if (now === 0) break;
    }
    progress({ step: "done", batch: done.length, done: moved, total });
    return done;
  } finally {
    db.close();
  }
}

/** Every batch record, newest first. */
export function listFolderWrites(): { file: string; record: FolderBatchRecord }[] {
  const dir = folderRecordsDir();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => / folders \d+\.json$/.test(f))
    .sort()
    .reverse()
    .map((f) => ({ file: path.join(dir, f), record: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as FolderBatchRecord }));
}

/**
 * Puts one batch back, with Lightroom closed: files and folders back on disk,
 * the catalog's rows back, new folders removed if empty. A run's batches are
 * undone newest first.
 */
export function undoFolderBatch(file: string): { files: number; folders: number } {
  const rec = JSON.parse(fs.readFileSync(file, "utf8")) as FolderBatchRecord;
  if (rec.undoneAt) throw new Error("That batch has already been undone.");
  if (rec.failed) throw new Error("That batch didn't go through, so there's nothing to undo.");
  const later = listFolderWrites().find((w) => w.record.run === rec.run && w.record.batch > rec.batch && !w.record.undoneAt && !w.record.failed);
  if (later) throw new Error(`Undo batch ${later.record.batch} of that run first: batches are undone newest first.`);
  const db = new DatabaseSync(rec.catalog);
  const back: { from: string; to: string }[] = [];
  const removed: string[] = [];
  try {
    checkCatalog(rec.catalog, db);
    db.exec("BEGIN EXCLUSIVE");
    try {
      const file = db.prepare("UPDATE AgLibraryFile SET folder = ? WHERE id_local = ? AND folder = ?");
      const renamed = db.prepare("UPDATE AgLibraryFile SET folder = ?, baseName = ?, idx_filename = ?, lc_idx_filename = ? WHERE id_local = ? AND folder = ? AND baseName = ?");
      for (const f of rec.fileRows) {
        const changed = f.name
          ? renamed.run(f.from, f.name.from, `${f.name.from}.${f.name.ext}`, lower(`${f.name.from}.${f.name.ext}`), f.id, f.to, f.name.to).changes
          : file.run(f.from, f.id, f.to).changes;
        if (Number(changed) !== 1) throw new Error("A photo moved or was renamed again since this batch; it can't be undone here.");
      }
      const folder = db.prepare("UPDATE AgLibraryFolder SET pathFromRoot = ? WHERE id_local = ? AND pathFromRoot = ?");
      for (const f of [...rec.folderRows].sort((x, y) => y.to.length - x.to.length)) {
        if (Number(folder.run(f.from, f.id, f.to).changes) !== 1) throw new Error(`The folder ${f.to} changed since this batch; it can't be undone here.`);
      }
      const used = db.prepare("SELECT 1 FROM AgLibraryFile WHERE folder = ? LIMIT 1");
      const del = db.prepare("DELETE FROM AgLibraryFolder WHERE id_local = ?");
      for (const f of rec.createdFolders) if (!used.get(f.id)) del.run(f.id);
      // Disk: newest step first. A folder made new is only removed if it's empty.
      for (const s of [...rec.disk].reverse()) {
        if (s.kind === "mkdir") {
          if (fs.existsSync(s.path) && fs.readdirSync(s.path).length === 0) {
            fs.rmdirSync(s.path);
            removed.push(s.path);
          }
          continue;
        }
        if (!fs.existsSync(s.to)) throw new Error(`${s.to} isn't there any more.`);
        if (fs.existsSync(s.from)) throw new Error(`${s.from} already exists.`);
        fs.renameSync(s.to, s.from);
        back.push(s);
      }
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // nothing to roll back
      }
      // Put the files undone so far back where the batch had them.
      const stuck: string[] = [];
      for (const p of removed) {
        try {
          fs.mkdirSync(p);
        } catch {
          stuck.push(p);
        }
      }
      for (const s of [...back].reverse()) {
        try {
          fs.renameSync(s.from, s.to);
        } catch {
          stuck.push(s.from);
        }
      }
      throw new Error(`${err instanceof Error ? err.message : String(err)}${stuck.length ? ` These couldn't be put back where the batch had them: ${stuck.join("; ")}.` : " Nothing was changed."}`);
    }
  } finally {
    db.close();
  }
  for (const k of [...rec.keys].reverse()) moveFolderKeys(k.to, k.from);
  rec.undoneAt = new Date().toISOString();
  fs.writeFileSync(file, `${JSON.stringify(rec, null, 2)}\n`);
  return { files: rec.fileRows.length, folders: rec.folderRows.length + rec.createdFolders.length };
}
