// Lightroom Wildlife Manager UI: pick a folder, see its bursts, label them.

import { uprightUrl } from "./upright.js";
import { lwmChip } from "./lwm.js";

const NO_ANIMAL = "(no animal)";
/**
 * The No animal label is stored as "(no animal)" but called Not wildlife, as
 * folders are; typing "Not wildlife" gives the same label.
 */
const shownName = (name) => (name === NO_ANIMAL ? "Not wildlife" : name);
const typedName = (text) => (/^not wildlife$|^no animal$/i.test(text.trim()) ? NO_ANIMAL : text.trim());
const NOT_BIRD = 0.35;
/** A bird guess this sure wins even when another animal fills much of the crop (its prey). */
const SURE_BIRD = 0.6;
/** What the model can see that isn't an animal. Everything else it names is wildlife. */
const NOT_ANIMALS = new Set(["Plant", "Person", "Fungus"]);

/**
 * What a non-bird gets labelled: "American Alligator", or "Insect" when only
 * its family is known. Runs before labels were stored are worked out here.
 */
function notBirdLabel(nb) {
  if (nb.label) return nb.label;
  const name = typeof nb.name === "string" && !/(idae|aceae|ales)$/.test(nb.name) ? nb.name : "";
  if (name) return name.split(" ").map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(" ");
  return nb.group ? nb.group[0].toUpperCase() + nb.group.slice(1) : "Not an animal";
}

const isAnimal = (nb) => !NOT_ANIMALS.has(notBirdLabel(nb));

function notBirdText(nb) {
  return isAnimal(nb) ? notBirdLabel(nb) : `Not an animal: ${notBirdLabel(nb)}`;
}
const $ = (id) => document.getElementById(id);

const state = {
  catalog: null,
  folders: [],
  folder: null, // what's open: { paths (tree folders picked), path (the first), ids (catalog folders in them), photos }
  gap: 1,
  photos: [],
  bursts: [],
  filter: "all",
  // { picks: [{ name, suggested }] }: bursts labelled with any picked name, or suggested it and not yet labelled
  // (Ctrl-click a chip to pick more than one); or { name, names } from the iNaturalist page.
  speciesFilter: null,
  selected: new Set(), // burst indexes
  region: null, // { folder, current, known } for the open folder
  pickAnchor: null, // last tree folder clicked, for Shift ranges
  noWildlife: [], // [{ folder, none }]: folders marked as holding no wildlife (or unmarked inside one)
  anchor: null,
  viewer: null, // { burst, frame, zoomed }
};

// ---------- helpers ----------

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "dataset") Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c);
  return el;
}

const img = (id, kind) => `/api/photo/${id}/${kind}`;

// ---------- upright pictures (see upright.js) ----------

/** Turned when it comes near the screen, like loading="lazy". */
const lazyUpright = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      lazyUpright.unobserve(e.target);
      uprightUrl(e.target.dataset.src, Number(e.target.dataset.rot))
        .then((u) => (e.target.src = u))
        .catch(() => {});
    }
  },
  { rootMargin: "600px" },
);

/** An <img> of a photo, upright. */
function photoImg(photo, kind, attrs = {}) {
  const url = img(photo.id, kind);
  if (!photo.rotate) return h("img", { ...attrs, src: url });
  const el = h("img", { ...attrs, dataset: { src: url, rot: photo.rotate } });
  lazyUpright.observe(el);
  return el;
}

/** The detected box ([x0, y0, x1, y1] of the photo as stored) on the upright picture. */
function uprightBox([x0, y0, x1, y1], deg) {
  if (deg === 90) return [1 - y1, x0, 1 - y0, x1];
  if (deg === 180) return [1 - x1, 1 - y1, 1 - x0, 1 - y0];
  if (deg === 270) return [y0, 1 - x1, y1, 1 - x0];
  return [x0, y0, x1, y1];
}
const time = (photo) => (photo?.captureTime ? photo.captureTime.slice(11, 19) : "");
const shortPath = (p) => p.replace(/\/$/, "").split("/").slice(-2).join(" / ");

function burstPhotos(index) {
  const b = state.bursts[index];
  return state.photos.slice(b.first, b.first + b.count);
}

/** What a burst is labelled as: one species, several, or nothing yet. */
// ---------- pick and reject ----------

/** A photo's flag: set here and not written yet, else Lightroom's. 1 pick, -1 reject, 0 none. */
const flagOf = (p) => (p.flag ?? Number(p.pick ?? 0)) || 0;

/** The burst's flag if every frame shares it, "mixed" otherwise; and how many frames are rejected or waiting to be written. */
function burstFlag(index) {
  const photos = burstPhotos(index);
  const flags = new Set(photos.map(flagOf));
  return {
    flag: flags.size === 1 ? [...flags][0] : "mixed",
    rejected: photos.filter((p) => flagOf(p) === -1).length,
    pending: photos.filter((p) => p.flag != null && p.flag !== (Number(p.pick ?? 0) || 0)).length,
  };
}

const isRejected = (index) => burstFlag(index).flag === -1;

/** A burst with a frame neither labelled nor rejected: what the tree's % labelled still counts. */
const hasTodo = (index) => burstPhotos(index).some((p) => !p.label && flagOf(p) !== -1);

/** Flags to show (1 picked, -1 rejected, 0 none); empty shows them all. Kept between visits. */
const flagFilter = new Set(JSON.parse(localStorage.getItem("flagFilter") ?? "[]"));

/** Sets a flag on photos, as Lightroom's P, X and U do. Matching Lightroom's own flag forgets the change. */
async function flagPhotos(photos, flag) {
  const same = photos.filter((p) => (Number(p.pick ?? 0) || 0) === flag);
  const differ = photos.filter((p) => (Number(p.pick ?? 0) || 0) !== flag);
  if (same.length) await api("/api/flags", { photos: same.map((p) => p.global), flag: null });
  if (differ.length) await api("/api/flags", { photos: differ.map((p) => p.global), flag });
  for (const p of same) p.flag = null;
  for (const p of differ) p.flag = flag;
  refreshMarks();
}

async function flagSelected(flag) {
  if (state.selected.size === 0) return;
  const done = [...state.selected].sort((a, b) => a - b);
  try {
    await flagPhotos(done.flatMap(burstPhotos), flag);
  } catch (err) {
    $("selection").textContent = err.message;
    return;
  }
  // On to the next burst, as Lightroom does.
  const visible = visibleBursts();
  const last = done[done.length - 1];
  const next = visible.find((i) => i > last) ?? null;
  if (done.length === 1 && next != null) {
    state.selected = new Set([next]);
    state.anchor = next;
  }
  renderBoard();
  if (done.length === 1 && next != null) focusBurst(next);
}

function burstLabel(index) {
  const names = new Map();
  let unlabelled = 0;
  for (const p of burstPhotos(index)) {
    if (p.label) names.set(p.label.species, (names.get(p.label.species) ?? 0) + 1);
    else unlabelled++;
  }
  if (names.size === 0) return { kind: "none", text: "Not labelled" };
  const list = [...names.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
  const shown = list.map(shownName);
  if (names.size === 1 && unlabelled === 0) return { kind: "one", text: shown[0], species: list };
  return { kind: "mixed", text: unlabelled ? `${shown.join(", ")} + unlabelled` : shown.join(", "), species: list };
}

/**
 * What the model suggests for a burst: its best guesses, and whether it found
 * a bird at all. Guesses were made per burst at the gap in use when it ran; a
 * burst that was several then (you combined them, or the gap has changed since)
 * gets each guess averaged over its frames, so four parts saying House Sparrow
 * outvote one saying Spanish Sparrow.
 */
function burstSuggestion(index) {
  const sums = new Map();
  let guessed = 0;
  let checked = 0;
  let birds = 0;
  for (const p of burstPhotos(index)) {
    const s = p.suggestion;
    if (!s) continue;
    checked++;
    if (s.bird) birds++;
    if (!s.top?.length) continue;
    guessed++;
    for (const t of s.top) {
      const had = sums.get(t.name);
      sums.set(t.name, { ...t, p: (had?.p ?? 0) + t.p });
    }
  }
  if (checked === 0) return null;
  const top = guessed ? [...sums.values()].map((t) => ({ ...t, p: t.p / guessed })).sort((a, b) => b.p - a.p).slice(0, 5) : null;
  // BioCLIP also weighs other animals and plants: when they take over a third
  // of the probability, the detector fired on an alligator, a person, branches.
  let notBird = null;
  for (const p of burstPhotos(index)) if (p.suggestion?.notBird && (!notBird || p.suggestion.notBird.p > notBird.p)) notBird = p.suggestion.notBird;
  // A sure bird wins over another animal's score: the model links some birds
  // with what they eat (any Osprey scores high for "fish", fish or not).
  const prey = !!notBird && notBird.p >= NOT_BIRD && isAnimal(notBird) && !!top && top[0].p >= SURE_BIRD ? notBird : null;
  const isNotBird = !!notBird && notBird.p >= NOT_BIRD && !prey;
  // Another animal (alligator, deer) is a suggestion like a bird; a plant or a person means no animal.
  const animal = isNotBird && isAnimal(notBird) ? notBird : null;
  const notAnimal = isNotBird && !animal ? notBird : null;
  // A top bird guess this weak means there's no bird, from runs before that check.
  const weak = isNotBird || (!!top && top[0].p < 0.15);
  return { top, noAnimal: !animal && (birds === 0 || weak), weak, animal, notAnimal, prey };
}

const SOURCE = { inat: "iNat", keyword: "keyword", folder: "folder" };
const evidenceRank = (e) => ({ inat: 0, keyword: 2, folder: 4 })[e.source] + (e.kind === "group" ? (e.source === "inat" ? 5 : 1) : 0);

/**
 * What's already known about a burst, and how the suggestion compares: from
 * your iNaturalist observation, a Lightroom keyword, or its species folder.
 */
function burstCheck(index) {
  let best = null;
  for (const p of burstPhotos(index)) if (p.check && (!best || evidenceRank(p.check.evidence) < evidenceRank(best.evidence))) best = p.check;
  return best;
}

/** The suggestion a burst would get from Accept, or null: what's known about it first, then the model's. */
/**
 * What Accept labels a burst: the scan's own guess, since your folder names
 * and keywords may be the thing to correct. Only when the scan found nothing
 * (a small or hidden subject) does a species you already named fill in.
 */
function acceptable(i) {
  const g = burstSuggestion(i);
  if (g?.animal) return notBirdLabel(g.animal);
  if (g?.top && !g.weak) return g.top[0].name;
  const known = burstCheck(i);
  if (known?.evidence.kind === "species") return known.evidence.name;
  if (g?.notAnimal) return NO_ANIMAL;
  return null;
}

function matchesSpecies(i, label) {
  const { picks, names } = state.speciesFilter;
  // Labelled with it as the main species or as another animal in the frame.
  const labelled = label.kind === "none" ? [] : [...(label.species ?? []), ...burstPhotos(i).flatMap((p) => p.label?.also ?? [])];
  // From the iNaturalist page: labelled with it, or not labelled and the tile names it.
  if (names) return label.kind === "none" ? names.includes(acceptable(i)) : labelled.some((n) => names.includes(n));
  return picks.some(({ name, suggested }) => (suggested ? label.kind === "none" && acceptable(i) === name : labelled.includes(name)));
}

/** Whether a chip is one of the species picked to filter by. */
const isPicked = (name, suggested) => !!state.speciesFilter?.picks?.some((p) => p.name === name && p.suggested === suggested);

/** The one chip picked, when only one is: its review bar offers Accept and Rename. */
const onePick = () => (state.speciesFilter?.picks?.length === 1 ? state.speciesFilter.picks[0] : null);

/**
 * A burst with no wildlife in it: every photo is in a folder marked Not
 * wildlife, or labelled Not wildlife, Person, Plant or Fungus. Folder marks only
 * count when what's open isn't itself marked: opening a Not wildlife folder is
 * asking to see it.
 */
function isTame(index) {
  const openTame = state.folder?.paths.every(noWildlife);
  return burstPhotos(index).every(
    (p) => (p.label && (p.label.species === NO_ANIMAL || NOT_ANIMALS.has(p.label.species))) || (!openTame && noWildlife(p.folder)),
  );
}

/** A scan has looked at this burst: any of its frames has a suggestion, which is what its tile shows. */
const isScanned = (i) => burstPhotos(i).some((p) => p.suggestion);

/**
 * Bursts with frames still to label that something other than the Not labelled
 * filter is hiding, by what hides them: said when the grid comes up empty, so
 * "99% labelled" in the tree never leads to an empty grid with no reason.
 */
function hiddenTodo() {
  const why = new Map();
  const own = ownOnly();
  const add = (reason) => why.set(reason, (why.get(reason) ?? 0) + 1);
  state.bursts.forEach((_, i) => {
    if (!hasTodo(i)) return;
    if (own && !state.folder.paths.includes(state.photos[state.bursts[i].cover].folder)) return add("Hide photos in subfolders");
    if (hideTame && isTame(i)) return add("Hide not wildlife");
    if (hideScanned && isScanned(i)) return add("Hide scanned");
    if (flagFilter.size && !burstPhotos(i).some((p) => flagFilter.has(flagOf(p)))) return add("the Flag filter");
    if (state.speciesFilter && !matchesSpecies(i, burstLabel(i))) return add("the species chosen above the grid");
  });
  return [...why].map(([reason, n]) => `${n} by ${reason}`);
}

function visibleBursts() {
  const out = [];
  let hidden = 0;
  let scannedHidden = 0;
  const own = ownOnly();
  state.bursts.forEach((_, i) => {
    if (own && !state.folder.paths.includes(state.photos[state.bursts[i].cover].folder)) return;
    if (hideTame && isTame(i)) return void hidden++;
    if (hideScanned && isScanned(i)) return void scannedHidden++;
    const label = burstLabel(i);
    // Not labelled: any frame still to do, as the folder tree counts them (a burst labelled
    // Black Bear with two frames that missed the label shows too).
    if (state.filter === "todo" && !hasTodo(i)) return;
    // Flag: any ticked flag on any of the burst's frames; nothing ticked shows every burst.
    if (flagFilter.size && !burstPhotos(i).some((p) => flagFilter.has(flagOf(p)))) return;
    if (state.filter === "done" && label.kind === "none") return;
    if (state.filter === "unsure" || state.filter === "nobird") {
      const s = burstSuggestion(i);
      if (label.kind !== "none" || !s) return;
      if (state.filter === "unsure" && !(s.animal ? s.animal.p < 0.6 : s.top && !s.weak && s.top[0].p < 0.6)) return;
      if (state.filter === "nobird" && !s.noAnimal) return;
    }
    if (state.filter === "disagree" && !["disagrees", "missed"].includes(burstCheck(i)?.verdict)) return;
    if (state.speciesFilter && !matchesSpecies(i, label)) return;
    out.push(i);
  });
  state.tameHidden = hidden;
  state.scannedHidden = scannedHidden;
  return out;
}

// ---------- catalog and folders ----------

/** Updates the tree's scanned and labelled marks after part of a run finishes, or labels or flags change. */
async function refreshScanned() {
  try {
    const { scanned, labelled } = await api("/api/scanned");
    for (const f of state.folders) (f.scanned = scanned[f.id] ?? 0), (f.labelled = labelled[f.id] ?? 0);
    renderFolders();
  } catch {
    // The marks catch up on the next load.
  }
}

/** The same, a moment after the last of a run of labels or flags. */
let refreshSoon = 0;
const refreshMarks = () => (clearTimeout(refreshSoon), (refreshSoon = setTimeout(refreshScanned, 800)));

async function loadState() {
  const data = await api("/api/state");
  applyState(data);
}

function applyState(data) {
  state.catalog = data.catalog;
  state.folders = data.folders ?? [];
  state.noWildlife = data.noWildlife ?? [];
  if (data.gap) state.gap = data.gap;
  $("catalog-form").hidden = !!state.catalog && !data.error;
  $("catalog-path").value = state.catalog ?? "";
  if (data.error) $("folder-list").replaceChildren(h("p", { class: "empty error-text" }, data.error));
  renderFolders();
}

// The folder tree, as Lightroom shows it: each catalog root, then its
// subfolders, which open and close. Counts include everything inside.

/** Which folders are open, kept between visits. */
const expanded = new Set(JSON.parse(localStorage.getItem("expanded") || "[]"));
function saveExpanded() {
  localStorage.setItem("expanded", JSON.stringify([...expanded]));
}

/** Builds { key, name, folder, own, total, wild, scanned, labelled, children } from the catalog's flat folder list; wild leaves out folders marked Not wildlife. */
function buildTree(folders) {
  const roots = [];
  const nodes = new Map();
  const node = (key, name, parent) => {
    let n = nodes.get(key);
    if (!n) {
      n = { key, name, folder: null, own: 0, total: 0, ownWild: 0, wild: 0, ownScanned: 0, scanned: 0, ownLabelled: 0, labelled: 0, children: [] };
      nodes.set(key, n);
      (parent ? parent.children : roots).push(n);
    }
    return n;
  };
  for (const f of folders) {
    const parts = f.path.replace(/\/$/, "").split("/");
    // The root is the drive and its first folder, as Lightroom shows it ("DSLR Photos").
    let n = node(parts.slice(0, 2).join("/") + "/", parts[1] || parts[0], null);
    n.drive = parts[0];
    for (let i = 2; i < parts.length; i++) n = node(parts.slice(0, i + 1).join("/") + "/", parts[i], n);
    n.folder = f;
    n.own = f.photos;
    // Folders marked Not wildlife are left out of the % scanned: there is nothing in them to scan.
    const tame = noWildlife(f.path);
    n.ownWild = tame ? 0 : f.photos;
    n.ownScanned = tame ? 0 : Math.min(f.scanned ?? 0, f.photos);
    n.ownLabelled = tame ? 0 : Math.min(f.labelled ?? 0, f.photos);
  }
  const sum = (n) => {
    for (const c of n.children) sum(c);
    n.total = n.own + n.children.reduce((t, c) => t + c.total, 0);
    n.wild = n.ownWild + n.children.reduce((t, c) => t + c.wild, 0);
    n.scanned = n.ownScanned + n.children.reduce((t, c) => t + c.scanned, 0);
    n.labelled = n.ownLabelled + n.children.reduce((t, c) => t + c.labelled, 0);
  };
  roots.forEach(sum);
  return roots;
}

/** A folder row's height, matching .folder in style.css: open folders stack this far apart at the top. */
const FOLDER_ROW = 28;

function renderFolders() {
  if (!localStorage.getItem("expanded")) {
    for (const f of state.folders) expanded.add(f.path.split("/").slice(0, 2).join("/") + "/");
    saveExpanded();
  }
  const query = $("folder-search").value.trim().toLowerCase();
  $("folder-count").textContent = state.catalog ? `${state.folders.length}` : "";
  if (!state.catalog) return;
  const roots = buildTree(state.folders);

  // Searching matches folder names. A match shows with everything inside it
  // (closed); folders on the way to a match open.
  const matches = (n) => n.name.toLowerCase().includes(query);
  const leadsTo = (n) => matches(n) || n.children.some(leadsTo);

  // An open folder and what's inside it share a group, so its row stays at the
  // top of the pane (under the rows above it) while its contents scroll past.
  const order = []; // tree folders in the order shown: for Shift ranges
  const nodes = new Map();
  const walk = (n, depth, inMatch) => {
    if (query && !inMatch && !leadsTo(n)) return;
    const under = !query || inMatch || matches(n);
    const kids = under ? n.children : n.children.filter(leadsTo);
    const isOpen = kids.length > 0 && (expanded.has(n.key) || (!!query && n.children.some(leadsTo)));
    const toggle = (e) => {
      e.stopPropagation();
      if (expanded.has(n.key)) expanded.delete(n.key);
      else expanded.add(n.key);
      saveExpanded();
      renderFolders();
    };
    const row =
      h(
        "div",
        {
          class: `folder${state.folder?.paths.includes(n.key) ? " is-open" : ""}${n.folder ? "" : " is-empty"}${noWildlife(n.key) ? " is-nowild" : ""}${isOpen ? " is-parent" : ""}`,
          style: `padding-left: ${6 + depth * 14}px; scroll-margin-top: ${depth * FOLDER_ROW}px${isOpen ? `; top: ${depth * FOLDER_ROW}px; z-index: ${20 - depth}` : ""}`,
          title: n.key + (n.folder ? "" : " (no photos directly in it)"),
          role: "treeitem",
          "aria-expanded": kids.length ? String(isOpen) : null,
          tabindex: "0",
          onclick: (e) => pickFolders(n, e, order, nodes),
          onkeydown: (e) => {
            if (e.key === "Enter") pickFolders(n, e, order, nodes);
            else if ((e.key === "ArrowRight" && kids.length && !isOpen) || (e.key === "ArrowLeft" && isOpen)) toggle(e);
          },
        },
        h("span", { class: `twisty${kids.length ? "" : " is-leaf"}${isOpen ? " is-down" : ""}`, onclick: kids.length ? toggle : null, "aria-hidden": "true" }),
        h("span", { class: "folder-name" }, n.name),
        ownMark(n.key) ? h("span", { class: "folder-tag" }, "no wildlife") : null,
        scanMark(n),
        depth === 0 && n.drive ? h("span", { class: "folder-drive" }, n.drive) : null,
        h("span", { class: "folder-meta" }, n.total.toLocaleString()),
      );
    order.push(n.key);
    nodes.set(n.key, n);
    if (!isOpen) return row;
    const inside = kids.map((c) => walk(c, depth + 1, under && !!query)).filter(Boolean);
    return h("div", { class: "folder-group", role: "group" }, row, ...inside);
  };
  const rows = roots.map((r) => walk(r, 0, false)).filter(Boolean);
  $("folder-list").replaceChildren(...(rows.length ? rows : [h("p", { class: "empty" }, "No folders match.")]));
  $("folder-list").querySelector(".is-open")?.scrollIntoView({ block: "nearest" });
}

/**
 * Where a folder is up to: "40% scanned", then "✓ scanned", then "scanned ·
 * 60% labelled", then a green "✓ labelled" once every photo is labelled or
 * rejected. Folders marked Not wildlife don't count. Labelling still to do on a
 * scanned folder is in orange, so it stands out from folders not yet scanned.
 */
function scanMark(n) {
  if (!n.wild || (!n.scanned && !n.labelled)) return null;
  const pct = (x) => Math.min(99, Math.max(1, Math.floor((100 * x) / n.wild)));
  const tame = n.wild < n.total ? ` (${(n.total - n.wild).toLocaleString()} more are in folders marked Not wildlife)` : "";
  const title = `Labelled or rejected: ${n.labelled.toLocaleString()} of ${n.wild.toLocaleString()} photos. Species suggested for ${n.scanned.toLocaleString()}.${tame}`;
  if (n.labelled >= n.wild) return h("span", { class: "folder-scan is-labelled", title }, "✓ labelled");
  const scanned = n.scanned >= n.wild ? "scanned" : `${pct(n.scanned)}% scanned`;
  if (!n.labelled) return h("span", { class: `folder-scan${n.scanned >= n.wild ? " is-all" : ""}`, title }, n.scanned >= n.wild ? h("span", { class: "folder-scan-todo" }, "✓ scanned") : scanned);
  const labelled = h("span", { class: "folder-scan-todo" }, `${pct(n.labelled)}% labelled`);
  return h("span", { class: `folder-scan${n.scanned >= n.wild ? " is-all" : ""}`, title }, ...(n.scanned ? [`${scanned} · `, labelled] : [labelled]));
}

/** Whether a folder holds no wildlife: its own mark, or the nearest folder above it. */
function noWildlife(path) {
  let best = null;
  for (const m of state.noWildlife) if (path.startsWith(m.folder) && (!best || m.folder.length > best.folder.length)) best = m;
  return best?.none ?? false;
}

/** Marked here, rather than inherited: where the tag shows. */
function ownMark(path) {
  return noWildlife(path) && !noWildlife(path.replace(/[^/]+\/$/, ""));
}

/** "Not in a subfolder" is ticked, and there are subfolders to leave out. */
function ownOnly() {
  return !$("own-only").disabled && $("own-only").checked;
}

function renderWildlifeButton() {
  const btn = $("nowild-btn");
  if (!state.folder) return;
  const own = ownOnly();
  const all = state.folder.paths.every(noWildlife);
  btn.textContent = all ? "No wildlife · undo" : own ? "Not wildlife (not subfolders)" : "Not wildlife";
  btn.classList.toggle("is-on", all);
  btn.title = all
    ? `Marked as having no wildlife: scans skip it. Click to undo${own ? " (the folders inside keep their own setting)" : ""}.`
    : own
      ? "Mark only the photos directly in this folder as having no wildlife: the folders inside keep their own setting"
      : "Mark as having no wildlife, with everything inside it: scans skip it";
}

async function toggleNoWildlife() {
  if (!state.folder) return;
  const none = !state.folder.paths.every(noWildlife);
  try {
    const data = await api("/api/wildlife", { paths: state.folder.paths, none, own: ownOnly() });
    state.noWildlife = data.noWildlife;
  } catch (err) {
    $("nowild-btn").textContent = err.message;
    return;
  }
  renderFolders();
  renderWildlifeButton();
}

/** What opening tree folders shows: their photos and those of every folder inside them. */
function viewOf(picked) {
  const paths = picked.map((n) => n.key);
  // A folder inside another picked folder adds nothing.
  const top = picked.filter((n) => !paths.some((p) => p !== n.key && n.key.startsWith(p)));
  const ids = [...new Set(top.flatMap(foldersIn))];
  return { paths, path: paths[0], ids, photos: top.reduce((t, n) => t + n.total, 0) };
}

/** Every folder with photos in a tree node, itself included. */
function foldersIn(n) {
  const out = n.folder ? [n.folder.id] : [];
  for (const c of n.children) out.push(...foldersIn(c));
  return out;
}

/**
 * Click: open the folder (with everything inside it). Ctrl-click: add or take
 * away a folder. Shift-click: every folder shown between the last click and
 * this one. All the folders picked show together, and are what gets scanned.
 */
function pickFolders(n, e, order, nodes) {
  const current = state.folder?.paths ?? [];
  let paths;
  if (e.shiftKey && state.pickAnchor && order.includes(state.pickAnchor)) {
    const i = order.indexOf(state.pickAnchor);
    const j = order.indexOf(n.key);
    const range = order.slice(Math.min(i, j), Math.max(i, j) + 1);
    paths = e.ctrlKey || e.metaKey ? [...new Set([...current, ...range])] : range;
  } else if (e.ctrlKey || e.metaKey) {
    paths = current.includes(n.key) ? current.filter((p) => p !== n.key) : [...current, n.key];
    state.pickAnchor = n.key;
  } else {
    paths = [n.key];
    state.pickAnchor = n.key;
  }
  if (!paths.length) return;
  // Shift ranges keep the nodes that are shown; a year in a range covers its folders.
  openFolder(viewOf(paths.map((p) => nodes.get(p) ?? findNode(p)).filter(Boolean)));
}

/**
 * After files or folders move: the tree read again from the catalog (new
 * species folders, renamed ones), and what's open reopened from it, so its
 * photos include the folders just made. A folder that was renamed away is
 * dropped from what's open.
 */
async function refreshFolders() {
  try {
    await loadState();
  } catch {
    return;
  }
  if (!state.folder) return;
  const nodes = state.folder.paths.map(findNode).filter(Boolean);
  if (nodes.length) await openFolder(viewOf(nodes));
}

function findNode(path) {
  const walk = (list) => {
    for (const n of list) {
      if (n.key === path) return n;
      if (path.startsWith(n.key)) return walk(n.children);
    }
    return null;
  };
  return walk(buildTree(state.folders));
}

function folderQuery(folder) {
  return folder.paths.map((p) => `path=${encodeURIComponent(p)}`).join("&");
}

async function openFolder(folder) {
  // Opening a folder opens the folders above it.
  for (const path of folder.paths) {
    const parts = path.replace(/\/$/, "").split("/");
    for (let i = 2; i < parts.length; i++) expanded.add(parts.slice(0, i).join("/") + "/");
  }
  saveExpanded();
  state.folder = folder;
  state.region = null;
  state.selected.clear();
  state.anchor = null;
  state.speciesFilter = null;
  renderFolders();
  const several = folder.paths.length > 1;
  $("folder-title").textContent = several ? `${folder.paths.length} folders` : shortPath(folder.path);
  $("folder-title").title = folder.paths.join("\n");
  // Menu items that don't apply here stay listed, greyed out.
  $("scan-skip").disabled = folder.ids.length < 2;
  $("skip-wrap").classList.toggle("is-disabled", folder.ids.length < 2);
  // Leaving out subfolders needs some, and photos of its own to show.
  const mixed = folder.paths.some((p) => findNode(p)?.children.length && findNode(p)?.folder);
  $("own-only").disabled = !mixed;
  $("own-wrap").classList.toggle("is-disabled", !mixed);
  $("own-only").checked = false;
  renderWildlifeButton();
  $("region-btn").disabled = several;
  $("region-btn").classList.toggle("sk-pending", !several);
  if (several) {
    $("region-btn").textContent = "Region: each folder's own";
    $("region-btn").title = "Open one folder to see or change its region";
    $("region-btn").classList.remove("is-unset");
  }
  // Until the folder arrives the board is its own outline: the tools in grey
  // at their real sizes, a line for the counts, rows of chips, and tiles.
  $("board").classList.remove("is-idle");
  $("board").classList.add("is-loading");
  $("board-tools").hidden = false;
  $("species-bar").hidden = false;
  // The photo count is known already; the rest comes with the folder.
  const num = () => h("span", { class: "sk-num" });
  $("burst-count").replaceChildren(`${folder.photos.toLocaleString()} photos · `, num(), " bursts · ", num(), " labelled");
  const chipRow = (label, widths) =>
    h("div", { class: "summary-row sk-row", "aria-hidden": "true" }, h("span", { class: "summary-label" }, label), ...widths.map((w) => h("span", { class: "sk-chip", style: `width: ${w}px` })));
  $("species-summary").replaceChildren(chipRow("Suggested", [118, 84, 140, 96, 122, 74, 104]), chipRow("Labelled", [92, 130]));
  $("bursts").replaceChildren(
    ...Array.from({ length: tilesThatFit($("bursts"), 230, 10, 60) }, () =>
      h("div", { class: "burst skeleton", "aria-hidden": "true" }, h("div", { class: "sk-img" }), h("div", { class: "sk-lines" }, h("span", { class: "sk-line" }), h("span", { class: "sk-line short" }))),
    ),
  );
  $("bursts").setAttribute("aria-busy", "true");
  // The region is a quick read of its own: shown without waiting for the photos.
  if (!several) loadRegion();
  try {
    // A big one takes a few seconds: say how many, above the placeholders.
    if (folder.photos > 5000) $("bursts").prepend(h("p", { class: "sk-note" }, `Reading ${folder.photos.toLocaleString()} photos…`));
    const data = await api(`/api/folder?${folderQuery(folder)}&gap=${state.gap}`);
    if (state.folder !== folder) return;
    state.photos = data.photos;
    state.bursts = data.bursts;
    $("board-tools").hidden = false;
    $("species-bar").hidden = false;
    $("gap").value = state.gap;
    $("board").classList.remove("is-loading");
    renderBoard();
    api("/api/job").then(renderJob).catch(() => {});
  } catch (err) {
    if (state.folder !== folder) return;
    $("board").classList.remove("is-loading");
    $("species-summary").replaceChildren();
    $("burst-count").textContent = "";
    $("bursts").replaceChildren(h("p", { class: "empty error-text" }, err.message));
  }
}

// ---------- the board ----------

/** Hide bursts with no wildlife (see isTame); on unless turned off. */
let hideTame = localStorage.getItem("hideTame") !== "0";
/** Hide bursts a scan has named (any of its frames, as the tile shows it); off unless turned on. */
let hideScanned = localStorage.getItem("hideScanned") === "1";

function renderBoard() {
  $("bursts").removeAttribute("aria-busy");
  const visible = visibleBursts();
  renderFiltersBadge();
  $("hide-scanned-count").textContent = state.scannedHidden ? `(${state.scannedHidden.toLocaleString()})` : "";
  $("hide-tame-count").textContent = state.tameHidden ? `(${state.tameHidden.toLocaleString()})` : "";
  const labelled = state.photos.filter((p) => p.label).length;
  $("burst-count").textContent =
    `${state.photos.length.toLocaleString()} photos · ${state.bursts.length.toLocaleString()} bursts · ${labelled.toLocaleString()} labelled`;
  $("copy-labels").disabled = labelled === 0;

  renderSummary();
  const grid = $("bursts");
  if (visible.length === 0) {
    const hiding = state.filter === "todo" ? hiddenTodo() : [];
    grid.replaceChildren(
      h(
        "p",
        { class: "empty" },
        state.photos.length
          ? state.tameHidden && visible.length === 0 && state.filter === "all" && !state.speciesFilter
            ? "Everything here is marked Not wildlife. Untick Hide not wildlife to see it."
            : hiding.length
              ? `No bursts match. Bursts with unlabelled frames are hidden: ${hiding.join(", ")}.`
              : "No bursts match."
          : "This folder has no photos.",
      ),
    );
  } else {
    grid.replaceChildren(...visible.map(burstTile));
  }
  // Only what's on screen stays selected: a burst labelled in the viewer that the
  // filters now hide would otherwise take the next label or chip click unseen.
  const shown = new Set(visible);
  for (const i of state.selected) if (!shown.has(i)) state.selected.delete(i);
  renderSelection();
}

/**
 * Where a photo is, relative to the picked folder it's in: "Bald Eagle" inside
 * a trip, "5-18-2026-tommy-thompson/Swallows" inside a year. With several
 * folders picked, a photo directly in one shows that folder's name. Empty when
 * there's only one folder to be in.
 */
function subfolder(path) {
  const base = state.folder.paths.filter((p) => path.startsWith(p)).sort((a, b) => b.length - a.length)[0] ?? "";
  const rel = path.slice(base.length).replace(/\/$/, "");
  if (rel) return rel;
  return state.folder.paths.length > 1 ? base.replace(/\/$/, "").split("/").pop() : "";
}

/** The subfolder a burst is in; clicking it opens that folder on its own. */
function folderBadge(path) {
  const go = (e) => {
    e.stopPropagation();
    const node = findNode(path);
    if (node) openFolder(viewOf([node]));
  };
  return h(
    "span",
    {
      class: "burst-folder",
      title: `Open ${path}`,
      role: "link",
      onclick: go,
      ondblclick: (e) => e.stopPropagation(),
      onmousedown: (e) => e.stopPropagation(),
    },
    subfolder(path),
  );
}

function burstTile(index) {
  const b = state.bursts[index];
  const cover = state.photos[b.cover];
  const label = burstLabel(index);
  const guess = label.kind === "none" ? burstSuggestion(index) : null;
  const pct = (p) => `${Math.round(p * 100)}%`;
  const known = burstCheck(index);
  // The same order as acceptable(): the scan's guess, then a name you gave it when the scan found nothing.
  const species = guess?.animal
    ? h("span", { class: `burst-species suggested${guess.animal.p < 0.6 ? " low" : ""}`, title: "Not a bird" }, notBirdLabel(guess.animal), h("span", { class: "p" }, pct(guess.animal.p)))
    : guess?.top && !guess.weak
    ? h(
        "span",
        { class: `burst-species suggested${guess.top[0].p < 0.6 ? " low" : ""}`, title: guess.top.slice(0, 3).map((t) => `${t.name} ${pct(t.p)}`).join(" · ") },
        guess.top[0].name,
        h("span", { class: "p" }, pct(guess.top[0].p)),
      )
    : label.kind === "none" && known?.evidence.kind === "species"
    ? h("span", { class: "burst-species suggested", title: `The scan found nothing here; ${KNOWN_FROM[known.evidence.source]} says ${known.evidence.name}. Accept labels it this.` }, known.evidence.name, h("span", { class: "p" }, `from ${SOURCE[known.evidence.source]}`))
    : guess?.noAnimal
      ? h("span", { class: "burst-species none", title: guess.top ? `Best bird guess ${guess.top[0].name}, only ${pct(guess.top[0].p)}` : "" }, guess.notAnimal ? notBirdText(guess.notAnimal) : guess.weak ? "Probably no animal" : "No animal found")
      : h("span", { class: `burst-species ${label.kind === "mixed" ? "mixed" : label.kind === "none" ? "none" : ""}`, title: label.text }, label.text);
  const fl = burstFlag(index);
  return h(
    "div",
    {
      class: `burst${state.selected.has(index) ? " is-selected" : ""}${label.kind === "one" ? " is-done" : ""}${fl.flag === -1 ? " is-rejected" : ""}`,
      tabindex: 0,
      role: "button",
      dataset: { index },
      onclick: (e) => select(index, e),
      ondblclick: () => openViewer(index),
    },
    photoImg(cover, "preview", { class: "burst-img", loading: "lazy", decoding: "async", alt: "" }),
    // Flag and subfolder share the top-left corner, side by side.
    h("div", { class: "burst-tags" }, flagBadge(fl, b.count), subfolder(cover.folder) ? folderBadge(cover.folder) : null),
    h(
      "div",
      { class: "burst-info" },
      species,
      h("span", { class: "burst-frames" }, `${time(cover)} · ${b.count} ${b.count === 1 ? "frame" : "frames"}`),
    ),
    known ? checkLine(known) : null,
    alsoLine(index),
    h("button", { type: "button", class: "burst-open", onclick: (e) => (e.stopPropagation(), openViewer(index)) }, "View"),
  );
}

/** One line under a tile: what's known, and whether the suggestion agrees. */
/** "Rejected", "Picked" or "3 of 12 rejected", marked when not yet written to Lightroom. */
function flagBadge(fl, count) {
  const text = fl.flag === 1 ? "Picked" : fl.flag === -1 ? "Rejected" : fl.flag === "mixed" && fl.rejected ? `${fl.rejected} of ${count} rejected` : fl.flag === "mixed" ? "Some picked" : null;
  if (!text) return null;
  const waiting = fl.pending ? " · not in Lightroom yet" : "";
  return h(
    "span",
    { class: `flag-badge${fl.flag === 1 ? " is-pick" : fl.flag === -1 ? " is-reject" : ""}${fl.pending ? " is-pending" : ""}`, title: `${text}${waiting}. P pick, X reject, U clear.` },
    text,
    fl.pending ? "*" : "",
  );
}

/** Other species the model found in a burst beside its main suggestion. */
/** Each "also" in a burst has its own colour, on its name and its boxes in the viewer (the main animal's box is green). */
const ALSO_COLORS = ["#e8913a", "#4aa3df", "#d46aa8", "#9b7be8", "#c9b22e", "#3fb5a8"];
const alsoColor = (i) => ALSO_COLORS[i % ALSO_COLORS.length];

/** The names on a burst's "Also" line, in order: its label's, or the scan's. */
function alsoNames(index) {
  const photos = burstPhotos(index);
  const labelled = burstLabel(index);
  const main = labelled.kind === "one" ? labelled.text : acceptable(index);
  return labelled.kind === "one" ? [...new Set(photos.flatMap((p) => p.label?.also ?? []))] : suggestedAlso(index).filter((n) => n !== main);
}

function suggestedAlso(index) {
  const names = new Set();
  for (const p of burstPhotos(index)) for (const g of p.suggestion?.also ?? []) names.add(g.name);
  return [...names];
}

/**
 * "Also: Bald Eagle": the other species in a burst. Click one to make it the
 * main subject (what the folder is named after); the old main moves to the
 * others. × drops one from a labelled burst. All of them get WHAT keywords.
 */
function alsoLine(index, after = renderBoard) {
  const photos = burstPhotos(index);
  const labelled = burstLabel(index);
  const main = labelled.kind === "one" ? labelled.text : acceptable(index);
  const names = alsoNames(index);
  if (!names.length) return null;
  const others = (pick) => [main, ...names].filter((n) => n && n !== pick && n !== NO_ANIMAL);
  const act = async (e, species, also) => {
    e.stopPropagation();
    try {
      await label(photos, species, also);
    } catch (err) {
      $("selection").textContent = err.message;
      return;
    }
    after();
  };
  return h(
    "div",
    { class: "burst-also" },
    "Also: ",
    ...names.map((n, i) =>
      h(
        "span",
        { class: "also-item" },
        h("button", { type: "button", class: "also-name", style: `color: ${alsoColor(i)}`, dataset: { search: n }, title: `Make ${n} the main subject (the folder follows it); ${main ?? "the current one"} stays as another species. Ctrl-click to look it up in Google Images.`, onclick: (e) => act(e, n, others(n)) }, n),
        labelled.kind === "one"
          ? h("button", { type: "button", class: "also-drop", title: `${n} isn't in this burst`, "aria-label": `Remove ${n}`, onclick: (e) => act(e, main, names.filter((x) => x !== n)) }, "×")
          : null,
      ),
    ),
  );
}

/** Where the name you already gave it came from, in words: "your iNaturalist", "your keyword", "its folder". */
const KNOWN_FROM = { inat: "your iNaturalist", keyword: "your keyword", folder: "its folder" };

/**
 * The scan against what you already said the burst is. Only shown to check the
 * scan: what you said is what the burst gets labelled.
 */
function checkLine(c) {
  const from = `${KNOWN_FROM[c.evidence.source]} says ${c.evidence.name}`;
  const title = `Checking the scan against what you already said: ${from}. Your name is the one that counts.`;
  if (!c.scanned) return h("div", { class: "burst-check", title: "Not scanned yet" }, `Not scanned · ${from}`);
  if (c.verdict === "agrees" && c.also)
    return h("div", { class: "burst-check is-ok", title: `The scan named ${c.model ?? "nothing"} first, and found ${c.also} too` }, `✓ Scan found ${c.also} too, as ${from}`);
  if (c.verdict === "agrees") return h("div", { class: "burst-check is-ok", title }, `✓ Scan agrees: ${from}`);
  if (c.verdict === "disagrees") return h("div", { class: "burst-check is-off", title }, `Scan guessed ${c.model}; ${from}`);
  if (c.verdict === "missed") return h("div", { class: "burst-check is-off", title: `${title} The scan didn't spot it: often a small or hidden subject (try Identify area in the viewer).` }, `Scan missed it; ${from}`);
  return h("div", { class: "burst-check" }, `${from}${c.model ? ` · scan says ${c.model}` : ""}`);
}

function renderSummary() {
  const labelled = new Map();
  const own = ownOnly();
  for (const p of state.photos) {
    if (!p.label || (own && !state.folder.paths.includes(p.folder))) continue;
    // Other animals in the frame count too, so a species seen only beside another can be found.
    for (const n of new Set([p.label.species, ...(p.label.also ?? [])])) labelled.set(n, (labelled.get(n) ?? 0) + 1);
  }
  // Suggestions not yet accepted, counted in bursts: what's left to review.
  const suggested = new Map();
  state.bursts.forEach((_, i) => {
    if (burstLabel(i).kind !== "none" || (hideTame && isTame(i)) || (hideScanned && isScanned(i))) return;
    if (ownOnly() && !state.folder.paths.includes(state.photos[state.bursts[i].cover].folder)) return;
    const name = acceptable(i);
    if (name) suggested.set(name, (suggested.get(name) ?? 0) + 1);
  });
  const chip = (name, n, isSuggested, unit) =>
    h(
      "button",
      {
        type: "button",
        class: `chip${isSuggested ? " is-suggested" : ""}${isPicked(name, isSuggested) ? " is-on" : ""}`,
        dataset: { species: name, ...(lookable(name) ? { search: name } : {}) },
        title: `${isSuggested ? `Show the ${n} ${unit} suggested as ${shownName(name)}, to check and accept them` : `Show the bursts labelled ${shownName(name)}`}. Shift-click to show more than one species${lookable(name) ? "; Ctrl-click to look it up in Google Images" : ""}.`,
        onclick: (e) => {
          // With bursts selected, a chip labels them instead of filtering.
          if (state.selected.size) return labelSelected(name);
          const pick = { name, suggested: isSuggested };
          const on = isPicked(name, isSuggested);
          const picks = state.speciesFilter?.picks ?? [];
          let next;
          // Shift adds the chip to the ones picked, or takes it out (Ctrl looks it up instead).
          if (e.shiftKey) next = on ? picks.filter((p) => !(p.name === name && p.suggested === isSuggested)) : [...picks, pick];
          else next = on && picks.length === 1 ? [] : [pick];
          state.speciesFilter = next.length ? { picks: next } : null;
          state.selected.clear();
          renderBoard();
        },
      },
      shownName(name),
      " ",
      h("b", {}, n.toLocaleString()),
    );
  const groups = [];
  if (suggested.size) {
    groups.push(
      h(
        "div",
        { class: "summary-row", dataset: { row: "suggested" } },
        h("span", { class: "summary-label" }, "Suggested"),
        h("div", { class: "summary-chips" }, ...[...suggested.entries()].sort((x, y) => y[1] - x[1]).map(([n, c]) => chip(n, c, true, c === 1 ? "burst" : "bursts"))),
        h("button", { type: "button", class: "link-btn summary-more", hidden: true }),
      ),
    );
  }
  if (labelled.size) {
    groups.push(
      h(
        "div",
        { class: "summary-row", dataset: { row: "labelled" } },
        h("span", { class: "summary-label" }, "Labelled"),
        h("div", { class: "summary-chips" }, ...[...labelled.entries()].sort((x, y) => y[1] - x[1]).map(([n, c]) => chip(n, c, false, "photos"))),
        h("button", { type: "button", class: "link-btn summary-more", hidden: true }),
      ),
    );
  }
  // Reviewing one suggested species: accept everything still showing in one go.
  const f = state.speciesFilter;
  if (f?.names) {
    const shown = visibleBursts().length;
    groups.push(
      h(
        "div",
        { class: "review-bar" },
        h("span", {}, `Only ${shownName(f.name)}: ${shown} ${shown === 1 ? "burst" : "bursts"}, labelled or suggested${f.names.length > 1 ? ` (also as ${f.names.filter((n) => n !== f.name).join(", ")})` : ""}.`),
        h("button", { type: "button", class: "btn", onclick: () => ((state.speciesFilter = null), renderBoard()) }, "Show every burst"),
      ),
    );
  }
  if (f?.picks?.length > 1) {
    const shown = visibleBursts().length;
    groups.push(
      h(
        "div",
        { class: "review-bar" },
        h("span", {}, `${f.picks.map((p) => shownName(p.name) + (p.suggested ? " (suggested)" : "")).join(" and ")}: ${shown} ${shown === 1 ? "burst" : "bursts"}.`),
        h("button", { type: "button", class: "btn", onclick: () => ((state.speciesFilter = null), renderBoard()) }, "Show every burst"),
      ),
    );
  }
  const one = onePick();
  if (one?.suggested) {
    // Rejected bursts with a suggestion are accepted too.
    const left = visibleBursts().filter((i) => acceptable(i) === one.name);
    groups.push(
      h(
        "div",
        { class: "review-bar" },
        h(
          "span",
          {},
          left.length
            ? `Check these ${left.length} ${left.length === 1 ? "burst" : "bursts"}. Label any that aren't ${shownName(one.name)} (select, then type a species or press N), then accept the rest.`
            : `All ${shownName(one.name)} suggestions are done.`,
        ),
        renameButton(one.name),
        left.length
          ? h("button", { type: "button", class: "btn btn-primary", onclick: () => acceptBursts(left) }, `Accept ${left.length} as ${shownName(one.name)}`)
          : null,
      ),
    );
  }
  $("species-summary").replaceChildren(...groups);
  fitSummaryRows();
}

/**
 * How many placeholder tiles fill what's visible of a grid: columns of at
 * least `min` px with `gap` between, each a 3:2 picture over `below` px of text.
 */
function tilesThatFit(grid, min, gap, below) {
  const width = grid.clientWidth || window.innerWidth;
  const height = Math.max(grid.clientHeight, window.innerHeight - grid.getBoundingClientRect().top);
  const cols = Math.max(1, Math.floor((width + gap) / (min + gap)));
  const tile = (width - gap * (cols - 1)) / cols / 1.5 + below + gap;
  return cols * Math.max(1, Math.ceil(height / tile));
}

/** Rows of chips opened past their first line ("suggested", "labelled"). */
const openRows = new Set();

/**
 * Each row of chips shows one line; when there are more, a button at its end
 * says how many and opens the rest (and closes them again).
 */
function fitSummaryRows() {
  for (const row of $("species-summary").querySelectorAll(".summary-row[data-row]")) {
    const chips = row.querySelector(".summary-chips");
    const more = row.querySelector(".summary-more");
    const open = openRows.has(row.dataset.row);
    chips.classList.remove("is-shut");
    const all = [...chips.children];
    const firstTop = all[0]?.offsetTop ?? 0;
    const hidden = all.filter((c) => c.offsetTop > firstTop + 4).length;
    more.hidden = hidden === 0;
    if (!hidden) continue;
    chips.classList.toggle("is-shut", !open);
    more.textContent = open ? "Show less" : `+${hidden.toLocaleString()} more`;
    more.onclick = () => {
      if (open) openRows.delete(row.dataset.row);
      else openRows.add(row.dataset.row);
      fitSummaryRows();
    };
  }
}
new ResizeObserver(() => fitSummaryRows()).observe($("species-summary"));

/** The scientific name behind a suggested name, from any burst's guesses. */
function scientificName(name) {
  for (const p of state.photos ?? []) for (const g of p.suggestion?.top ?? []) if (g.name === name && g.species) return g.species;
  return null;
}

/** "Call it…": your own name for a species ("Grizzly Bear" for Ursus arctos), used everywhere from then on. */
function renameButton(name) {
  const species = scientificName(name);
  if (!species) return null;
  return h("button", {
    type: "button",
    class: "btn",
    title: `${species}: choose your own name for it, used for every folder from now on`,
    onclick: (e) => {
      const bar = e.currentTarget.parentElement;
      const input = h("input", { type: "text", value: name, class: "rename-input", "aria-label": `Your name for ${species}` });
      const save = async () => {
        try {
          await api("/api/species/name", { species, name: input.value, old: name });
          if (state.speciesFilter?.picks?.some((p) => p.name === name)) state.speciesFilter = null;
          await openFolder(state.folder);
        } catch (err) {
          alert(err.message);
        }
      };
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") save();
        if (ev.key === "Escape") renderBoard();
        ev.stopPropagation();
      });
      bar.replaceChildren(
        h("span", {}, `Your name for ${species} (leave empty for iNaturalist's):`),
        input,
        h("button", { type: "button", class: "btn btn-primary", onclick: save }, "Save"),
        h("button", { type: "button", class: "btn", onclick: () => renderBoard() }, "Cancel"),
      );
      input.focus();
      input.select();
    },
  }, "Call it…");
}

function renderSelection() {
  const n = state.selected.size;
  const frames = [...state.selected].reduce((sum, i) => sum + state.bursts[i].count, 0);
  $("selection").textContent = n ? `${n} ${n === 1 ? "burst" : "bursts"} · ${frames.toLocaleString()} ${frames === 1 ? "photo" : "photos"} selected` : "Select bursts to label them";
  $("deselect").hidden = n === 0;
  // The species chips label the selection while there is one.
  for (const el of $("species-summary").querySelectorAll(".chip[data-species]")) {
    el.classList.toggle("labels-selection", n > 0);
    el.dataset.filterTitle ??= el.title;
    el.title = n > 0 ? `Label the ${n} selected ${n === 1 ? "burst" : "bursts"} ${el.dataset.species}` : el.dataset.filterTitle;
  }
  for (const el of $("bursts").querySelectorAll(".burst")) {
    el.classList.toggle("is-selected", state.selected.has(Number(el.dataset.index)));
  }
  // Accept needs a selected burst with something to accept (a scan suggestion or known evidence).
  const canAccept = [...state.selected].filter((i) => acceptable(i)).length;
  $("accept").disabled = canAccept === 0;
  $("accept").title = canAccept === 0 ? (n ? "Nothing suggested for the selection yet: scan it, or type a species" : "Select bursts with a suggestion to accept it") : `Accept the suggestion for ${canAccept} ${canAccept === 1 ? "burst" : "bursts"} (shortcut: A)`;
  // Combine needs two bursts; Split, a combined one.
  const picked = [...state.selected].sort((a, b) => a - b);
  const between = picked.length >= 2 ? picked[picked.length - 1] - picked[0] + 1 : 0;
  $("combine").hidden = picked.length < 2;
  $("combine").title =
    between > picked.length
      ? `Make one burst of these ${picked.length} and the ${between - picked.length} between them: one sighting the clock split up`
      : `Make one burst of these ${picked.length}: one sighting the clock split up`;
  $("split").hidden = !picked.some((i) => burstPhotos(i).some((p, k) => k > 0 && p.joined));
}

function select(index, event) {
  const visible = visibleBursts();
  if (event?.shiftKey && state.anchor != null) {
    const a = visible.indexOf(state.anchor);
    const b = visible.indexOf(index);
    if (!(event.ctrlKey || event.metaKey)) state.selected.clear();
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (i >= 0) state.selected.add(visible[i]);
  } else if (event?.ctrlKey || event?.metaKey) {
    if (state.selected.has(index)) state.selected.delete(index);
    else state.selected.add(index);
    state.anchor = index;
  } else {
    state.selected.clear();
    state.selected.add(index);
    state.anchor = index;
  }
  renderSelection();
}

/** Nothing selected: the chips filter again, and the label bar waits. */
function deselectAll() {
  if (!state.selected.size) return;
  state.selected.clear();
  renderSelection();
}
$("deselect").addEventListener("click", deselectAll);
// A click on the grid's empty space, between or after the tiles, deselects.
$("bursts").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) deselectAll();
});

/** Not a species: nothing to look up. */
const lookable = (name) => name !== NO_ANIMAL && !NOT_ANIMALS.has(name);

/** Google Images for a species, in a new tab. */
function lookUp(name) {
  window.open(`https://www.google.com/search?tbm=isch&q=${encodeURIComponent(name)}`, "_blank", "noopener");
}
// Ctrl-click (Cmd on a Mac) on any species pill looks it up rather than doing what a click does.
document.addEventListener(
  "click",
  (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const pill = e.target.closest?.("[data-search]");
    if (!pill) return;
    e.preventDefault();
    e.stopPropagation();
    lookUp(pill.dataset.search);
  },
  true,
);

function focusBurst(index) {
  const el = $("bursts").querySelector(`.burst[data-index="${index}"]`);
  el?.focus({ preventScroll: true });
  el?.scrollIntoView({ block: "nearest" });
}

/** Moves selection by `step` tiles (a row is however many fit across). */
function move(step, extend) {
  const visible = visibleBursts();
  if (visible.length === 0) return;
  const current = state.anchor != null ? visible.indexOf(state.anchor) : -1;
  const next = visible[Math.max(0, Math.min(visible.length - 1, current < 0 ? 0 : current + step))];
  if (extend) state.selected.add(next);
  else state.selected = new Set([next]);
  state.anchor = next;
  renderSelection();
  focusBurst(next);
}

function columns() {
  const grid = $("bursts");
  return getComputedStyle(grid).gridTemplateColumns.split(" ").length || 1;
}

// ---------- labelling ----------

/** Labels photos with a main species and, optionally, the other species in them (left out: each keeps its own). */
async function label(photos, species, also) {
  if (photos.length === 0) return;
  await api("/api/labels", { photos: photos.map((p) => p.global), species, ...(also ? { also } : {}) });
  const at = new Date().toISOString();
  for (const p of photos) {
    const others = (also ?? p.label?.also ?? []).filter((n) => n !== species);
    p.label = species ? { species, also: species === NO_ANIMAL ? [] : [...new Set(others)], source: "you", confidence: null, updatedAt: at } : null;
  }
  if (species && species !== NO_ANIMAL) rememberSpecies(species);
  refreshMarks();
}

async function labelSelected(species) {
  if (state.selected.size === 0) return;
  const done = [...state.selected].sort((a, b) => a - b);
  try {
    await label(done.flatMap(burstPhotos), species);
  } catch (err) {
    $("selection").textContent = err.message;
    return;
  }
  // Move on to the next burst that still needs a label.
  const visible = visibleBursts();
  const last = done[done.length - 1];
  const next = visible.find((i) => i > last && burstLabel(i).kind === "none") ?? visible.find((i) => i > last);
  state.selected = new Set(next != null ? [next] : []);
  state.anchor = next ?? null;
  renderBoard();
  if (next != null) focusBurst(next);
}

/**
 * One burst from the selected ones and any between them: one sighting the
 * clock split in two. Kept whatever the burst gap, and scanned as one next time.
 */
async function combineSelected() {
  const picked = [...state.selected].sort((a, b) => a - b);
  if (picked.length < 2) return;
  const first = state.bursts[picked[0]];
  const last = state.bursts[picked[picked.length - 1]];
  const photos = state.photos.slice(first.first, last.first + last.count).map((p) => p.global);
  try {
    await api("/api/bursts", { photos, join: true });
  } catch (err) {
    $("selection").textContent = err.message;
    return;
  }
  // The combined burst takes the first one's place.
  state.selected = new Set([picked[0]]);
  state.anchor = picked[0];
  await reloadFolder();
  focusBurst(picked[0]);
}

/** Splits combined bursts back into the bursts their times make. */
async function splitSelected() {
  const picked = [...state.selected].sort((a, b) => a - b);
  const photos = picked.flatMap(burstPhotos).map((p) => p.global);
  if (!photos.length) return;
  try {
    await api("/api/bursts", { photos, join: false });
  } catch (err) {
    $("selection").textContent = err.message;
    return;
  }
  state.selected = new Set([picked[0]]);
  state.anchor = picked[0];
  await reloadFolder();
}

/** Labels each selected burst with its own top suggestion. */
/** Bursts you picked yourself: accepted even if rejected, since you chose them. */
function acceptSelected() {
  return acceptBursts([...state.selected]);
}

/** Labels bursts as suggested. Rejected ones are skipped unless `rejected` (the review bar's Accept all leaves them out). */
async function acceptBursts(list) {
  const chosen = list.filter((i) => acceptable(i));
  if (chosen.length === 0) return;
  // Grouped by main species and the other species found with it.
  const byName = new Map();
  for (const i of chosen) {
    // Exactly what the tile shows: known evidence, a non-bird animal, no animal, or the top species.
    const name = acceptable(i);
    const also = suggestedAlso(i).filter((n) => n !== name);
    const key = JSON.stringify([name, also]);
    if (!byName.has(key)) byName.set(key, { name, also, photos: [] });
    byName.get(key).photos.push(...burstPhotos(i));
  }
  try {
    for (const { name, also, photos } of byName.values()) await label(photos, name, also);
  } catch (err) {
    $("selection").textContent = err.message;
    return;
  }
  const last = Math.max(...chosen);
  const visible = visibleBursts();
  const next = visible.find((i) => i > last && burstLabel(i).kind === "none") ?? visible.find((i) => i > last);
  state.selected = new Set(next != null ? [next] : []);
  state.anchor = next ?? null;
  renderBoard();
  if (next != null) focusBurst(next);
}

const known = new Set();
function rememberSpecies(name) {
  if (known.has(name)) return;
  known.add(name);
  $("species-list").append(h("option", { value: name }));
}

async function loadSpecies() {
  try {
    const { species } = await api("/api/species");
    for (const s of species) rememberSpecies(s);
  } catch {
    // Suggestions are optional.
  }
}

function copyLabels() {
  const groups = new Map();
  for (const p of state.photos) {
    if (!p.label) continue;
    if (!groups.has(p.label.species)) groups.set(p.label.species, []);
    groups.get(p.label.species).push(p.name);
  }
  const text = [`# ${state.folder.path}`, ...[...groups.entries()].map(([s, names]) => `${shownName(s)} (${names.length}): ${names.join(", ")}`)].join("\n");
  navigator.clipboard.writeText(text).then(
    () => flash($("copy-labels"), "Copied"),
    () => flash($("copy-labels"), "Couldn't copy"),
  );
}

function flash(button, text) {
  const old = button.textContent;
  button.textContent = text;
  setTimeout(() => (button.textContent = old), 1500);
}

// ---------- keywords ----------

const kw = { paths: [], choices: { parents: {}, places: {} }, plan: null, keywords: null, timer: null };

/** "Birds › Ardeidae › Great Blue Heron" with the last name stressed. */
function keywordPath(names) {
  return h("span", { class: "kw-path" }, ...names.slice(0, -1).map((n) => `${n} › `), h("b", {}, names.at(-1) ?? ""));
}

/** Keyword names below the animals keyword ("Birds › Hawks"), or its own name for itself. */
const animalsDepth = () => kw.keywords?.roots.animals.length ?? 0;
const wildlifeName = (k) => (k.path.length > animalsDepth() ? k.path.slice(animalsDepth()).join(" › ") : (k.path.at(-1) ?? ""));
const whereName = (k) => k.path.slice(kw.keywords?.roots.places.length ?? 0).join(" › ");

function keywordSelect(list, name, selected, extra, onchange) {
  return h(
    "select",
    { onchange: (e) => onchange(Number(e.target.value)) },
    ...extra.map(([value, text]) => h("option", { value, selected: value === selected }, text)),
    ...list.map((k) => h("option", { value: k.id, selected: k.id === selected }, name(k))),
  );
}

async function openKeywords() {
  if (!state.folder) return;
  kw.paths = state.folder.paths;
  kw.choices = { parents: {}, places: {} };
  kw.plan = null;
  $("kw-plan").replaceChildren(h("p", { class: "dim", style: "padding: 12px" }, "Working out the plan…"));
  $("kw-summary").textContent = "";
  $("kw-summary").classList.remove("is-error");
  $("kw-progress").hidden = true;
  $("kw-write").disabled = true;
  $("kw-batch-wrap").hidden = $("kw-folders").hidden = true;
  $("kw-folder-summary").textContent = "";
  $("kw-dialog").showModal();
  loadWrites();
  await loadKeywordPlan();
}

async function loadKeywordPlan() {
  try {
    const data = await api("/api/keywords/plan", { paths: kw.paths, choices: kw.choices });
    kw.plan = data.plan;
    kw.folders = data.folders;
    kw.keywords = data.keywords;
    renderKeywordPlan();
    if (data.job.running) watchKeywordJob();
    if (data.folderJob?.running) watchFolderJob();
  } catch (err) {
    $("kw-plan").replaceChildren(h("p", { class: "error-text", style: "padding: 12px" }, err.message));
  }
}

/** The folder half of the preview: renames, folders moved into species folders, new folders and photo moves. Not applied yet. */
function folderChanges(plan) {
  if (!plan) return null;
  const n = plan.renames.length + plan.nests.length + plan.creates.length + plan.moves.length;
  const name = (f) => f.replace(/\/$/, "").split("/").slice(-2).join(" / ");
  const leaf = (f) => f.replace(/\/$/, "").split("/").pop();
  const plural = (k, one, many) => `${k.toLocaleString()} ${k === 1 ? one : many}`;
  const rows = [
    ...plan.renames.map((r) => h("tr", {}, h("td", { class: "name" }, name(r.from)), h("td", { class: "n" }, String(r.photos)), h("td", {}, h("div", { class: "kw-new" }, h("span", { class: "kw-tag" }, "Rename to"), leaf(r.to))))),
    ...plan.nests.map((r) => h("tr", {}, h("td", { class: "name" }, name(r.folder)), h("td", { class: "n" }, String(r.photos)), h("td", {}, h("div", { class: "kw-new" }, h("span", { class: "kw-tag" }, "Move into"), `${leaf(r.into)} / ${leaf(r.folder)}`)))),
    ...plan.creates.map((c) => h("tr", {}, h("td", { class: "name" }, name(c.folder)), h("td", { class: "n" }, ""), h("td", {}, h("div", { class: "kw-new" }, h("span", { class: "kw-tag" }, "New folder"), c.species)))),
    ...plan.moves.map((m) => h("tr", {}, h("td", { class: "name" }, name(m.from)), h("td", { class: "n" }, String(m.photos)), h("td", {}, h("div", { class: "kw-new" }, h("span", { class: "kw-tag" }, `Move ${m.species} to`), name(m.to))))),
  ];
  const moved = plan.moves.reduce((t, m) => t + m.photos, 0);
  return h(
    "div",
    {},
    h(
      "table",
      { class: "kw-table" },
      h("caption", {}, n ? `FOLDERS · ${[plan.renames.length && plural(plan.renames.length, "rename", "renames"), plan.nests.length && plural(plan.nests.length, "folder moved", "folders moved"), plan.creates.length && plural(plan.creates.length, "new folder", "new folders"), moved && plural(moved, "photo moved", "photos moved")].filter(Boolean).join(", ")}` : plan.waiting.length ? "FOLDERS · nothing to change yet" : "FOLDERS · every species is already in its own folder"),
      ...rows,
    ),
    plan.emptied.length ? h("p", { class: "kw-note", style: "padding: 4px 12px" }, `Left with no photos of their own (kept): ${plan.emptied.map(name).join(", ")}.`) : null,
    plan.waiting?.length
      ? h("p", { class: "kw-note", style: "padding: 4px 12px" }, `Left as they are until their photos are all labelled: ${plan.waiting.map((w) => `${name(w.folder)} (${w.unlabelled.toLocaleString()} unlabelled)`).join(", ")}.`)
      : null,
    plan.unsorted ? h("p", { class: "kw-note", style: "padding: 4px 12px" }, `${plural(plan.unsorted, "labelled photo isn't", "labelled photos aren't")} in a day folder inside a year, so ${plan.unsorted === 1 ? "it stays" : "they stay"} where ${plan.unsorted === 1 ? "it is" : "they are"}.`) : null,
    plan.stuckStacks?.length
      ? h(
          "details",
          { class: "kw-note", style: "padding: 4px 12px" },
          h("summary", {}, `${plural(plan.stuckStacks.length, "Lightroom stack can't", "Lightroom stacks can't")} move: ${plan.stuckStacks.length === 1 ? "its photos aren't" : "their photos aren't"} all one species, or some aren't labelled. Label them all the same, or unstack them in Lightroom.`),
          h("ul", { class: "kw-stuck" }, ...plan.stuckStacks.map((s) => h("li", {}, h("span", { class: "dim" }, name(s.folder)), " ", s.photos.join(", ")))),
        )
      : null,
  );
}

/** Photos the folder plan moves (a renamed or moved folder counts all of its photos). */
const folderPhotos = (plan) => plan.renames.reduce((t, r) => t + r.photos, 0) + plan.nests.reduce((t, r) => t + r.photos, 0) + plan.moves.reduce((t, m) => t + m.photos, 0);

/** The footer's folder half: batch size and Apply folder changes, shown when there's something to move. */
$("kw-cache").addEventListener("click", async () => {
  const button = $("kw-cache");
  if (button.dataset.armed !== "1") {
    button.dataset.armed = "1";
    button.textContent = "Delete Lightroom's folder cache?";
    return;
  }
  delete button.dataset.armed;
  button.disabled = true;
  try {
    const r = await api("/api/lightroom/clear-cache", {});
    $("kw-summary").classList.remove("is-error");
    $("kw-summary").textContent = r.cleared
      ? "Lightroom's folder cache is cleared. Open Lightroom: it builds a fresh one, with the folders as they are now."
      : "There's no folder cache to clear; Lightroom builds one when it opens.";
  } catch (err) {
    showKeywordError(err.message);
  } finally {
    button.textContent = "Clear Lightroom's folder cache";
    renderFolderActions();
  }
});

function renderFolderActions() {
  const plan = kw.folders;
  const n = plan ? plan.renames.length + plan.nests.length + plan.creates.length + plan.moves.length : 0;
  const button = $("kw-folders");
  const open = kw.plan?.lightroomOpen;
  $("kw-batch-wrap").hidden = button.hidden = !n;
  $("kw-batch").value = localStorage.getItem("folderBatch") ?? "200";
  delete button.dataset.armed;
  button.textContent = "Apply folder changes";
  button.disabled = !n || open || kw.busy;
  // Lightroom's cache can only go while Lightroom is closed and nothing is being written.
  $("kw-cache").disabled = !!open || kw.busy;
  $("kw-folder-summary").textContent = n
    ? open
      ? "Quit Lightroom to apply the folder changes."
      : `Folder changes move ${folderPhotos(plan).toLocaleString()} photos, a batch at a time: files and folders are renamed on disk and in the catalog together, and each batch is checked before the next. The catalog is backed up first; each batch can be undone under Past writes.`
    : "";
}

$("kw-batch").addEventListener("change", () => {
  localStorage.setItem("folderBatch", $("kw-batch").value);
  delete $("kw-folders").dataset.armed;
  $("kw-folders").textContent = "Apply folder changes";
});
$("kw-folders").addEventListener("click", async () => {
  const button = $("kw-folders");
  const n = Math.max(1, Math.floor(Number($("kw-batch").value) || 200));
  // Two clicks: this moves files on disk.
  if (button.dataset.armed !== "1") {
    button.dataset.armed = "1";
    button.textContent = `Move ${folderPhotos(kw.folders).toLocaleString()} photos, ${n} at a time?`;
    return;
  }
  button.disabled = true;
  try {
    await api("/api/folders/apply", { paths: kw.paths, size: n });
    watchFolderJob();
  } catch (err) {
    showKeywordError(err.message);
    renderFolderActions();
  }
});

/** Follows the folder batches: backup, each batch, its check. */
function watchFolderJob() {
  clearTimeout(kw.timer);
  $("kw-progress").hidden = false;
  // A fresh start: never the last run's "Done." and full bar.
  $("kw-fill").style.width = "0%";
  $("kw-fill").classList.add("is-busy");
  $("kw-progress-text").textContent = "Reading the catalog for what to move…";
  $("kw-summary").textContent = "";
  $("kw-summary").classList.remove("is-error");
  $("kw-write").disabled = true;
  $("kw-folders").disabled = true;
  $("kw-cache").disabled = true;
  kw.busy = true;
  const tick = async () => {
    let job;
    try {
      job = await api("/api/folders/job");
    } catch {
      kw.timer = setTimeout(tick, 1000);
      return;
    }
    const p = job.progress;
    const fill = $("kw-fill");
    if (job.running) {
      const backupPct = p?.backup?.total > 1 ? Math.round((p.backup.done / p.backup.total) * 100) : 0;
      const total = p ? Math.max(p.total, p.done) : 0;
      const pct = p?.step === "backup" ? backupPct : total ? Math.round((p.done / total) * 100) : 0;
      fill.classList.toggle("is-busy", !p || (p.step === "backup" && !(p.backup?.total > 1)));
      fill.style.width = `${pct}%`;
      $("kw-progress-text").textContent = !p
        ? "Reading the catalog for what to move…"
        : p.step === "backup"
          ? `Backing up the catalog… ${backupPct}%`
          : p.step === "check"
            ? `Checking batch ${p.batch}… ${p.done.toLocaleString()} of ${total.toLocaleString()} photos moved`
            : `Batch ${p.batch}: ${p.done.toLocaleString()} of ${total.toLocaleString()} photos moved`;
      kw.timer = setTimeout(tick, 500);
      return;
    }
    fill.classList.remove("is-busy");
    kw.busy = false;
    loadWrites();
    if (job.error) {
      refreshFolders();
      await loadKeywordPlan();
      {
        // Stopped after a batch was checked (planning the next one): that batch went through too.
        const through = p ? (p.step === "check" ? p.batch : p.batch - 1) : 0;
        return showKeywordError(`${job.error}${through > 0 ? ` ${through === 1 ? "Batch 1 went through" : `Batches 1 to ${through} went through`}; ${through === 1 ? "it's" : "they're"} under Past writes.` : ""}`);
      }
    }
    fill.style.width = "100%";
    $("kw-progress-text").textContent = "Folder changes done.";
    if (job.done) {
      await loadKeywordPlan();
      $("kw-summary").classList.remove("is-error");
      $("kw-summary").textContent = `Moved ${job.done.photos.toLocaleString()} photos (${job.done.files.toLocaleString()} files) in ${job.done.batches} ${job.done.batches === 1 ? "batch" : "batches"}, each checked.${job.done.renamed ? ` ${job.done.renamed} ${job.done.renamed === 1 ? "was" : "were"} renamed with -1, -2… because the folder already had the name.` : ""} Open Lightroom to see them. The catalog from before is at ${job.done.backup}.`;
      refreshFolders();
    }
  };
  tick();
}

function renderKeywordPlan() {
  const { plan, keywords } = kw;
  $("kw-open").hidden = !plan.lightroomOpen;
  if (!plan.species.length) {
    $("kw-plan").replaceChildren(folderChanges(kw.folders) ?? "", h("p", { class: "dim", style: "padding: 12px" }, "Nothing here is labelled as wildlife yet."));
    $("kw-summary").textContent = "";
    $("kw-write").disabled = true;
    renderFolderActions();
    return;
  }
  const species = h(
    "table",
    { class: "kw-table" },
    h("caption", {}, `${keywords.roots.animals.at(-1)} · ${plan.species.length} ${plan.species.length === 1 ? "species" : "species"}`),
    ...plan.species.map((s) =>
      h(
        "tr",
        {},
        h("td", { class: "name" }, s.label),
        h("td", { class: "n" }, String(s.photos)),
        h(
          "td",
          {},
          s.keyword
            ? h("div", { class: "kw-new" }, keywordPath(s.keyword.path.slice(animalsDepth())), s.already ? h("span", { class: "kw-tag" }, s.already === s.photos ? "already on all" : `already on ${s.already}`) : null)
            : h(
                "div",
                { class: "kw-new" },
                h("span", { class: "kw-tag" }, "New, in"),
                // A group not in the catalog yet ("Birds") is made too.
                keywordSelect(keywords.wildlife, wildlifeName, s.create?.length ? -1 : (s.parent?.id ?? null), s.create?.length ? [[-1, `${[...s.parent.path, ...s.create].slice(animalsDepth()).join(" › ") || s.create.at(-1)} (new)`]] : [], (id) => {
                  kw.choices.parents[s.label] = id;
                  loadKeywordPlan();
                }),
              ),
        ),
      ),
    ),
  );
  const sourceText = { folder: "used by other photos in this folder", region: "from the folder's region", chosen: "chosen", none: "" };
  const places = h(
    "table",
    { class: "kw-table" },
    h("caption", {}, `${keywords.roots.places.at(-1) ?? "Places"} · ${plan.places.length} day ${plan.places.length === 1 ? "folder" : "folders"}`),
    ...plan.places.map((p) =>
      h(
        "tr",
        {},
        h("td", { class: "name" }, p.folder.replace(/\/$/, "").split("/").pop()),
        h("td", { class: "n" }, String(p.photos)),
        h(
          "td",
          {},
          h(
            "div",
            { class: "kw-new" },
            keywordSelect(keywords.where, whereName, p.keyword?.id ?? 0, [[0, "No place keyword"]], (id) => {
              kw.choices.places[p.folder] = id;
              loadKeywordPlan();
            }),
            p.keyword ? (p.source !== "chosen" ? h("span", { class: "kw-note" }, sourceText[p.source]) : null) : h("span", { class: "kw-tag is-warn" }, "choose one"),
          ),
        ),
      ),
    ),
  );
  const skipped = plan.skipped.length
    ? h("p", { class: "kw-note", style: "padding: 8px 12px" }, `Left alone: ${plan.skipped.map((s) => `${s.label} (${s.photos})`).join(", ")}.`)
    : null;
  // Old species keywords coming off: photos relabelled since (a correction accepted from iNaturalist).
  const removes = plan.removes?.length
    ? h(
        "table",
        { class: "kw-table" },
        h("caption", {}, `Taken off · ${plan.removes.length} old ${plan.removes.length === 1 ? "species" : "species"}`),
        ...plan.removes.map((r) =>
          h(
            "tr",
            {},
            h("td", { class: "name" }, r.label),
            h("td", { class: "n" }, String(r.photos)),
            h("td", {}, h("div", { class: "kw-new" }, h("span", { class: "kw-tag is-warn" }, "Removed"), keywordPath(r.keyword.path.slice(animalsDepth())), h("span", { class: "kw-note" }, "relabelled since"))),
          ),
        ),
      )
    : null;
  $("kw-plan").replaceChildren(folderChanges(kw.folders) ?? "", species, removes ?? "", places, skipped ?? "");

  const { picks, rejects, clears } = plan.flags;
  const flagCount = picks + rejects + clears;
  const removeCount = (plan.removes ?? []).reduce((t, r) => t + r.photos, 0);
  const nothing = plan.adds === 0 && plan.creates === 0 && flagCount === 0 && removeCount === 0;
  const flagText = [picks && `picks ${picks}`, rejects && `rejects ${rejects}`, clears && `clears the flag on ${clears}`].filter(Boolean).join(", ");
  $("kw-summary").classList.remove("is-error");
  $("kw-summary").textContent = nothing
    ? "Every labelled photo here already has these keywords, and Lightroom has every flag."
    : [
        plan.adds || plan.creates ? `Adds ${plan.adds} keywords across ${plan.photos} photos${plan.creates ? ` and creates ${plan.creates} new ${plan.creates === 1 ? "keyword" : "keywords"}` : ""}.` : "",
        removeCount ? `Takes ${removeCount} old species ${removeCount === 1 ? "keyword" : "keywords"} off relabelled photos.` : "",
        flagCount ? `Flags: ${flagText} ${flagCount === 1 ? "photo" : "photos"}.` : "",
        "The catalog is backed up first, which takes a few minutes for a large one. Undo is under Past writes.",
      ].filter(Boolean).join(" ");
  $("kw-write").disabled = nothing || plan.lightroomOpen || kw.busy;
  renderFolderActions();
}

async function writeKeywordsNow() {
  $("kw-write").disabled = true;
  try {
    await api("/api/keywords/write", { paths: kw.paths, choices: kw.choices });
  } catch (err) {
    showKeywordError(err.message);
    return;
  }
  watchKeywordJob();
}

function showKeywordError(message) {
  $("kw-progress").hidden = true;
  $("kw-summary").textContent = message;
  $("kw-summary").classList.add("is-error");
}

function watchKeywordJob() {
  clearTimeout(kw.timer);
  $("kw-progress").hidden = false;
  // A fresh start: never the last run's "Done." and full bar.
  $("kw-fill").style.width = "0%";
  $("kw-fill").classList.add("is-busy");
  $("kw-progress-text").textContent = "Reading the catalog for what to write…";
  $("kw-summary").textContent = "";
  $("kw-summary").classList.remove("is-error");
  $("kw-write").disabled = true;
  $("kw-folders").disabled = true;
  $("kw-cache").disabled = true;
  kw.busy = true;
  const tick = async () => {
    let job;
    try {
      job = await api("/api/keywords/job");
    } catch {
      kw.timer = setTimeout(tick, 1000);
      return;
    }
    const p = job.progress;
    const fill = $("kw-fill");
    if (job.running) {
      const pct = p && p.total ? Math.round((p.done / p.total) * 100) : 0;
      fill.classList.toggle("is-busy", !p || p.step === "plan" || (p.step === "backup" && p.total <= 1));
      fill.style.width = `${pct}%`;
      $("kw-progress-text").textContent =
        !p ? "Starting…" : p.step === "plan" ? "Reading the catalog for what to write…" : p.step === "backup" ? `Backing up the catalog… ${pct}%` : `Writing keywords and flags… ${p.done.toLocaleString()} of ${p.total.toLocaleString()}`;
      kw.timer = setTimeout(tick, 500);
      return;
    }
    fill.classList.remove("is-busy");
    kw.busy = false;
    if (job.error) return showKeywordError(job.error);
    fill.style.width = "100%";
    $("kw-progress-text").textContent = "Keywords and flags written.";
    if (job.done) {
      await loadKeywordPlan();
      $("kw-summary").textContent = `Added ${job.done.adds} keywords${job.done.creates ? ` and created ${job.done.creates} new ones` : ""}${job.done.flags ? ` and set ${job.done.flags} flags` : ""}. Open Lightroom to see them. The catalog from before is at ${job.done.backup}.`;
      if (job.done.flags && state.folder) openFolder(state.folder);
      loadWrites();
    }
  };
  tick();
}

async function loadWrites() {
  try {
    const [{ writes }, folders] = await Promise.all([api("/api/keywords/writes"), api("/api/folders/writes").catch(() => ({ writes: [] }))]);
    $("kw-history").hidden = !writes.length && !folders.writes.length;
    const batchItems = folders.writes.map((w) => {
      const when = new Date(w.at).toLocaleString();
      const s = w.summary;
      const parts = [s.photos && `${s.photos} photos`, s.renamedFiles && `${s.renamedFiles} given a free name`, s.renames && `${s.renames} renamed`, s.nests && `${s.nests} folders moved`, s.creates && `${s.creates} new folders`].filter(Boolean).join(", ");
      const text = `${when}: folders, batch ${w.batch}: ${parts}`;
      if (w.failed) return h("li", {}, h("span", {}, text), h("span", { class: "kw-note" }, "didn't go through"));
      if (w.undoneAt) return h("li", {}, h("span", {}, text), h("span", { class: "kw-note" }, "undone"));
      const button = h("button", { type: "button", class: "btn" }, "Undo");
      button.addEventListener("click", async () => {
        if (button.dataset.armed !== "1") {
          button.dataset.armed = "1";
          button.textContent = "Move them back?";
          return;
        }
        button.disabled = true;
        try {
          const r = await api("/api/folders/undo", { file: w.file });
          $("kw-summary").classList.remove("is-error");
          $("kw-summary").textContent = `Put back ${r.files} files and ${r.folders} folders from batch ${w.batch}.`;
          loadWrites();
          loadKeywordPlan();
          refreshFolders();
        } catch (err) {
          showKeywordError(err.message);
          button.disabled = false;
        }
      });
      return h("li", {}, h("span", {}, text), button);
    });
    $("kw-writes").replaceChildren(
      ...batchItems,
      ...writes.map((w) => {
        const when = new Date(w.at).toLocaleString();
        const text = `${when}: ${w.adds} keywords${w.creates.length ? `, new ${w.creates.join(", ")}` : ""}`;
        if (w.undoneAt) return h("li", {}, h("span", {}, text), h("span", { class: "kw-note" }, "undone"));
        const button = h("button", { type: "button", class: "btn" }, "Undo");
        button.addEventListener("click", async () => {
          // Two clicks, so a stray one can't take keywords out.
          if (button.dataset.armed !== "1") {
            button.dataset.armed = "1";
            button.textContent = "Take them out?";
            return;
          }
          button.disabled = true;
          try {
            const r = await api("/api/keywords/undo", { file: w.file });
            $("kw-summary").classList.remove("is-error");
            $("kw-summary").textContent = `Took out ${r.removed} keywords${r.keywords ? ` and ${r.keywords} keywords it had created` : ""}.`;
            loadWrites();
            loadKeywordPlan();
          } catch (err) {
            showKeywordError(err.message);
            button.disabled = false;
          }
        });
        return h("li", {}, h("span", {}, text), button);
      }),
    );
  } catch {
    $("kw-history").hidden = true;
  }
}

// ---------- regions ----------

let pendingSuggest = false;

function regionLabel(current) {
  if (!current) return "Choose region";
  const name = current.any ? "Anywhere" : current.region?.name ?? "?";
  return `Region: ${name}${current.inherited ? " ↑" : ""}`;
}

/** Regions folders inside this one use instead of its own. */
function otherRegions(data) {
  const own = data?.current ? (data.current.any ? "anywhere" : data.current.region?.name) : null;
  return (data?.below ?? [])
    .map((b) => ({ name: b.region ? b.region.name : "anywhere", folders: b.folders }))
    .filter((b) => b.name !== own);
}

async function loadRegion() {
  const folder = state.folder;
  if (!folder) return;
  try {
    const data = await api(`/api/region?path=${encodeURIComponent(folder.path)}`);
    if (state.folder !== folder) return;
    state.region = data;
    const btn = $("region-btn");
    btn.classList.remove("sk-pending");
    // Folders inside with a region of their own use it: say so, or a year
    // reads as all Toronto when its trips are elsewhere.
    const others = otherRegions(data);
    btn.textContent = regionLabel(data.current) + (others.length ? ` + ${others.length} more` : "");
    btn.classList.toggle("is-unset", !data.current && !others.length);
    btn.title = others.length
      ? `Folders inside have their own: ${others.map((o) => `${o.name} (${o.folders} ${o.folders === 1 ? "folder" : "folders"})`).join(", ")}`
      : data.current?.inherited
        ? "Set on a folder above this one"
        : "Only animals recorded in this region are suggested";
  } catch {
    $("region-btn").classList.remove("sk-pending");
    // Shown again when the dialog opens.
  }
}

function openRegionDialog() {
  if (!state.folder) return;
  const data = state.region;
  $("region-search").value = "";
  $("region-results").replaceChildren();
  $("region-known").replaceChildren(
    ...(data?.known ?? []).map((r) =>
      h("button", { type: "button", onclick: () => chooseRegion({ id: r.id, name: r.name }) }, r.name, r.count ? h("span", { class: "type" }, `${r.count.toLocaleString()} species`) : null),
    ),
  );
  // This folder, or any folder above it: a trip's folder, or the whole drive as home.
  const parts = state.folder.path.replace(/\/$/, "").split("/");
  const options = [];
  for (let n = parts.length; n >= 2; n--) {
    const path = parts.slice(0, n).join("/") + "/";
    const label = n === parts.length ? `This folder (${parts[n - 1]})` : `Everything in ${parts.slice(1, n).join(" / ")}`;
    options.push(h("option", { value: path }, label));
  }
  $("region-at").replaceChildren(...options);
  const cur = data?.current;
  const others = otherRegions(data);
  $("region-current").textContent =
    (cur ? `Now: ${cur.any ? "anywhere" : cur.region?.name}${cur.inherited ? ", from a folder above" : ""}.` : "") +
    (others.length
      ? ` Folders inside with their own region keep it: ${others.map((o) => `${o.name} (${o.folders} ${o.folders === 1 ? "folder" : "folders"})`).join(", ")}.`
      : "");
  $("region-dialog").showModal();
  $("region-search").focus();
}

let searchTimer = null;
function searchRegions() {
  clearTimeout(searchTimer);
  const q = $("region-search").value.trim();
  if (q.length < 2) return $("region-results").replaceChildren();
  searchTimer = setTimeout(async () => {
    try {
      const { places } = await api(`/api/places?q=${encodeURIComponent(q)}`);
      if ($("region-search").value.trim() !== q) return;
      $("region-results").replaceChildren(
        ...(places.length
          ? places.map((p) => h("li", {}, h("button", { type: "button", onclick: () => chooseRegion({ id: p.id, name: p.name }) }, p.name, h("span", { class: "type" }, p.type))))
          : [h("li", { class: "dim" }, "No places found.")]),
      );
    } catch (err) {
      $("region-results").replaceChildren(h("li", { class: "error-text" }, err.message));
    }
  }, 300);
}

async function chooseRegion(region) {
  try {
    const data = await api("/api/region", { path: state.folder.path, region, at: $("region-at").value });
    state.region = data;
  } catch (err) {
    $("region-current").textContent = err.message;
    return;
  }
  $("region-dialog").close();
  await loadRegion();
  if (pendingSuggest) {
    pendingSuggest = false;
    startSuggest();
  }
}

// ---------- suggestions job ----------

let polling = null;

async function startSuggest() {
  if (!state.folder) return;
  if (state.folder.paths.length === 1 && !state.region?.current) {
    pendingSuggest = true;
    openRegionDialog();
    return;
  }
  try {
    doneFolders = new Set();
    // A folder with folders inside: each is scanned, skipping ones scanned before.
    // With Not in a subfolder ticked, only the photos directly in it.
    const ids = ownOnly() ? state.folder.paths.map((p) => findNode(p)?.folder?.id).filter((id) => id != null) : state.folder.ids;
    renderJob(await api("/api/suggest", { ids, gap: state.gap, skipScanned: ids.length > 1 && $("scan-skip").checked, skipRejected: $("scan-rejected").checked }));
    poll();
  } catch (err) {
    renderJob({ running: false, error: err.message, folderId: state.folder.ids[0] ?? null, folders: [], log: [] });
  }
}

function poll() {
  if (polling) return;
  polling = setInterval(async () => {
    try {
      const job = await api("/api/job");
      renderJob(job);
      if (!job.running) {
        clearInterval(polling);
        polling = null;
        if (state.folder && (state.folder.ids.includes(job.folderId) || (job.folders ?? []).some((f) => state.folder.ids.includes(f.id)))) reloadFolder();
      }
    } catch {
      // The server restarted; try again next tick.
    }
  }, 500);
}

function duration(seconds) {
  if (!isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${Math.ceil(seconds)} s`;
  if (seconds >= 3600) {
    const h = Math.floor(seconds / 3600);
    return `${h} h ${Math.round((seconds - h * 3600) / 60)} min`;
  }
  const m = Math.floor(seconds / 60);
  return `${m} min ${Math.round(seconds - m * 60)} s`;
}

let doneFolders = new Set();

function renderJob(job) {
  const panel = $("job");
  const folders = job.folders ?? [];
  const inRun = (id) => job.folderId === id || folders.some((f) => f.id === id);
  const mine = state.folder && state.folder.ids.some(inRun);
  // The open folder's results land as soon as its part of the run is done.
  for (const f of folders) {
    if (f.status === "done" && !doneFolders.has(f.id)) {
      doneFolders.add(f.id);
      if (state.folder?.ids.includes(f.id) && job.running) reloadFolder();
      refreshScanned();
    }
  }
  const shown = job.running || ((job.error || job.finishedAt) && (mine || folders.length > 1));
  panel.hidden = !shown;
  $("suggest").disabled = !!job.running;
  // A scan seen running (started before this page loaded, or from another
  // folder) is followed from here on, not only one started from this page.
  if (job.running) poll();
  if (!shown) return;
  panel.classList.toggle("is-error", !!job.error);
  const current = folders.find((f) => f.id === job.folderId);
  const at = current ? folders.indexOf(current) + 1 : 0;
  const elsewhere = job.running && folders.length <= 1 && !mine ? " (another folder)" : "";
  const finished = folders.filter((f) => f.status === "done").length;
  const trouble = folders.filter((f) => f.status === "failed" || f.status === "skipped");
  const short = (f) => f.path.replace(/\/$/, "").split("/").pop();

  // Thick bar: the whole scan, every folder and stage, with the time left for all of it.
  const overall = job.overall ?? { done: 0, total: 0 };
  const share = overall.total > 0 ? Math.min(1, overall.done / overall.total) : 0;
  const elapsed = job.startedAt ? ((job.finishedAt ? Date.parse(job.finishedAt) : Date.now()) - Date.parse(job.startedAt)) / 1000 : 0;
  // Too early to say until a little of the scan is done (the models load first).
  const left = job.running && share >= 0.01 && elapsed >= 20 ? duration((elapsed / share) * (1 - share)) : "";
  const overallFill = $("job-overall-fill");
  let title;
  let overallNumbers = "";
  if (job.running) {
    title = folders.length > 1 ? `Folder ${at} of ${folders.length}: ${current ? short(current) : ""} · ${finished} done` : `Scanning ${current ? short(current) : "photos"}${elsewhere}`;
    overallNumbers = `${Math.floor(share * 100)}%${left ? ` · about ${left} left` : ""}`;
    overallFill.style.width = `${share * 100}%`;
  } else {
    title = job.error
      ? job.error
      : folders.length > 1
        ? `${finished} of ${folders.length} folders done`
        : "Suggestions ready";
    if (trouble.length) title += ` · ${trouble.map((f) => `${short(f)}: ${f.note ?? f.status}`).join("; ")}`;
    if (job.startedAt && job.finishedAt) overallNumbers = `took ${duration(elapsed)}`;
    overallFill.style.width = job.error && !finished ? "0" : `${job.error ? share * 100 : 100}%`;
  }
  $("job-overall").textContent = title;
  $("job-overall-numbers").textContent = overallNumbers;

  // Thin bar: what it's doing right now, which resets at each stage.
  $("job-step").hidden = $("job-step-bar").hidden = !job.running;
  $("job-message").textContent = job.message || "Working";
  let numbers = "";
  const fill = $("job-fill");
  if (job.running && job.total > 0) {
    const unit = job.unit ? ` ${job.unit}` : "";
    const stepLeft = job.rate > 0 ? duration((job.total - job.done) / job.rate) : "";
    numbers = `${job.done.toLocaleString()} / ${job.total.toLocaleString()}${unit} · ${job.rate}${unit || " photos"}/s${stepLeft ? ` · ${stepLeft} for this step` : ""}`;
    fill.classList.remove("is-busy");
    fill.style.width = `${(100 * job.done) / job.total}%`;
  } else if (job.running) {
    fill.classList.add("is-busy");
  }
  $("job-numbers").textContent = numbers;
  $("job-stop").hidden = !job.running;
  $("job-log").hidden = !job.error || !job.log?.length;
  $("job-log").textContent = (job.log ?? []).join("\n");
}

async function reloadFolder() {
  if (!state.folder) return;
  const keep = new Set(state.selected);
  const anchor = state.anchor;
  const data = await api(`/api/folder?${folderQuery(state.folder)}&gap=${state.gap}`);
  state.photos = data.photos;
  state.bursts = data.bursts;
  state.selected = new Set([...keep].filter((i) => i < state.bursts.length));
  state.anchor = anchor != null && anchor < state.bursts.length ? anchor : null;
  renderBoard();
}

// ---------- viewer ----------

function openViewer(index, frame) {
  const photos = burstPhotos(index);
  state.viewer = { burst: index, frame: frame ?? photos.indexOf(state.photos[state.bursts[index].cover]), zoomed: false };
  if (!$("viewer").open) {
    $("viewer").showModal();
    // The dialog would focus the species box first, which swallows the arrow keys.
    $("viewer-stage").focus({ preventScroll: true });
  }
  renderViewer(true);
}

/** The shown frame's LWM ID, to copy into an observation uploaded without one. */
const viewerLwm = lwmChip();
$("viewer-label").after(viewerLwm.el);

function renderViewer(rebuildStrip) {
  const v = state.viewer;
  renderBurstNav();
  const photos = burstPhotos(v.burst);
  const photo = photos[v.frame];
  // Typed text belongs to the frame it was typed on: a new frame starts empty.
  if (v.shown !== photo.id) $("frame-species").value = "";
  if (area.photo !== null && area.photo !== photo.id) clearArea();
  v.shown = photo.id;
  $("viewer-title").textContent = `Burst ${v.burst + 1} of ${state.bursts.length} · frame ${v.frame + 1} of ${photos.length} · ${photo.name} · ${time(photo)}`;
  const f = flagOf(photo);
  const flagText = f === 1 ? "Picked" : f === -1 ? "Rejected" : "";
  const waiting = photo.flag != null && photo.flag !== (Number(photo.pick ?? 0) || 0) ? " (not in Lightroom yet)" : "";
  $("viewer-label").textContent = [photo.label ? shownName(photo.label.species) : "", flagText && flagText + waiting].filter(Boolean).join(" · ");
  viewerLwm.show(photo.global);
  const stage = $("viewer-stage");
  stage.classList.toggle("is-zoomed", v.zoomed);
  sizeZoomed();
  // Zoomed out, the whole picture shows: not wherever the zoomed view had scrolled to.
  if (!v.zoomed) stage.scrollTo(0, 0);
  // Upright: turned on a canvas when Lightroom says it was shot on its side.
  const url = img(photo.id, v.zoomed ? "full" : "preview");
  const shown = $("viewer-img");
  const want = `${url}#${photo.rotate}`;
  shown.dataset.want = want;
  if (!photo.rotate) shown.src = url;
  else uprightUrl(url, photo.rotate).then((u) => shown.dataset.want === want && (shown.src = u)).catch(() => {});

  renderGuesses();
  placeBox();

  const strip = $("filmstrip");
  if (rebuildStrip) {
    strip.replaceChildren(
      ...photos.map((p, i) =>
        h(
          "button",
          { type: "button", class: "frame", dataset: { i }, onclick: () => ((v.frame = i), (v.zoomed = false), renderViewer(false)) },
          photoImg(p, "thumb", { loading: "lazy", alt: "" }),
          p.label ? h("span", { class: "frame-label" }, shownName(p.label.species)) : null,
        ),
      ),
    );
  }
  for (const el of strip.children) el.classList.toggle("is-current", Number(el.dataset.i) === v.frame);
  strip.children[v.frame]?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function renderGuesses() {
  const v = state.viewer;
  // The same notes as under the tile: the scan against what you already said, and other species in it.
  const known = burstCheck(v.burst);
  const notes = [known ? checkLine(known) : null, alsoLine(v.burst, () => (renderViewer(true), renderBoard()))].filter(Boolean);
  $("viewer-notes").replaceChildren(...notes);
  $("viewer-notes").hidden = !notes.length;
  const forArea = area.photo === burstPhotos(v.burst)[v.frame]?.id ? areaGuesses() : null;
  if (forArea) {
    $("viewer-guesses").replaceChildren(...forArea);
    return;
  }
  const guess = burstSuggestion(v.burst);
  const items = (guess?.top ?? []).slice(0, 5).map((t) =>
    h(
      "button",
      {
        type: "button",
        title: `${t.species} · ${t.family}. Click to label the whole burst; Ctrl-click to look it up in Google Images.`,
        dataset: { search: t.name },
        onclick: async () => {
          await label(burstPhotos(v.burst), t.name);
          renderViewer(true);
          renderBoard();
        },
      },
      t.name,
      h("span", { class: "p" }, `${Math.round(t.p * 100)}%`),
    ),
  );
  const note = guess?.animal
    ? [h("span", {}, `Looks like ${notBirdLabel(guess.animal)} (${Math.round(guess.animal.p * 100)}%), not a bird. Bird guesses anyway:`)]
    : guess?.notAnimal
      ? [h("span", {}, `${notBirdText(guess.notAnimal)} (${Math.round(guess.notAnimal.p * 100)}%). Bird guesses anyway:`)]
      : guess?.weak
        ? [h("span", {}, "Probably no animal. Weak guesses:")]
        : [];
  $("viewer-guesses").replaceChildren(...(guess?.noAnimal && !guess.weak ? [h("span", {}, "No animal found in this burst")] : [...note, ...items]));
}

let showBox = true;

/** Draws the detected animal's box over the picture, unless zoomed or turned off. */
function placeBox() {
  const box = $("bird-box");
  const v = state.viewer;
  const photo = burstPhotos(v.burst)[v.frame];
  const bird = photo?.suggestion?.bird;
  const image = $("viewer-img");
  if (!bird || v.zoomed || !showBox) {
    box.hidden = true;
    for (const old of $("viewer-stage").querySelectorAll(".also-box")) old.remove();
    return;
  }
  const place = () => {
    const stage = $("viewer-stage").getBoundingClientRect();
    const nw = image.naturalWidth;
    const nh = image.naturalHeight;
    if (!nw || !nh) return;
    const scale = Math.min(stage.width / nw, stage.height / nh);
    const left = (stage.width - nw * scale) / 2;
    const top = (stage.height - nh * scale) / 2;
    const [x0, y0, x1, y1] = uprightBox(bird.box, photo.rotate);
    Object.assign(box.style, {
      left: `${left + x0 * nw * scale}px`,
      top: `${top + y0 * nh * scale}px`,
      width: `${(x1 - x0) * nw * scale}px`,
      height: `${(y1 - y0) * nh * scale}px`,
    });
    box.hidden = false;
    placeAlsoBoxes(left, top, nw * scale, nh * scale);
  };
  box.hidden = true;
  if (image.complete && image.naturalWidth) place();
  image.addEventListener("load", place, { once: true });
}

/**
 * The other animals the scan named in this frame, each boxed in its name's
 * colour. Only the frames the scan named species on have them (the best few
 * of the burst), and only scans since boxes were kept.
 */
function placeAlsoBoxes(left, top, width, height) {
  const stage = $("viewer-stage");
  for (const old of stage.querySelectorAll(".also-box")) old.remove();
  const v = state.viewer;
  const photo = burstPhotos(v.burst)[v.frame];
  const names = alsoNames(v.burst);
  const seen = new Map();
  for (const p of burstPhotos(v.burst)) for (const g of p.suggestion?.also ?? []) if (!seen.has(g.name)) seen.set(g.name, g);
  names.forEach((name, i) => {
    for (const w of seen.get(name)?.where ?? []) {
      if (w.frame !== photo.global) continue;
      const [x0, y0, x1, y1] = uprightBox(w.box, photo.rotate);
      stage.append(
        h(
          "div",
          {
            class: "also-box",
            style: `left: ${left + x0 * width}px; top: ${top + y0 * height}px; width: ${(x1 - x0) * width}px; height: ${(y1 - y0) * height}px; border-color: ${alsoColor(i)}`,
          },
          h("span", { class: "also-tag", style: `background: ${alsoColor(i)}` }, name),
        ),
      );
    }
  });
}

/** Zoomed, how much bigger than fitting the stage the picture is drawn: at least this, more if it has the pixels. */
const MIN_ZOOM = 3;

/**
 * Zoomed, the picture is drawn at full size, or at MIN_ZOOM times its fitted
 * size if that's bigger: a file with only a small preview inside (older raws,
 * a TIFF until a scan decodes it) still zooms in, a little soft, rather than
 * shrinking below the fitted view.
 */
function sizeZoomed() {
  const image = $("viewer-img");
  if (!state.viewer?.zoomed || !image.naturalWidth) return void (image.style.width = image.style.height = "");
  const stage = $("viewer-stage");
  const fit = Math.min(stage.clientWidth / image.naturalWidth, stage.clientHeight / image.naturalHeight);
  const scale = Math.max(1, fit * MIN_ZOOM);
  image.style.width = `${Math.round(image.naturalWidth * scale)}px`;
  image.style.height = `${Math.round(image.naturalHeight * scale)}px`;
}
$("viewer-img").addEventListener("load", sizeZoomed);

function zoomAt(event) {
  const v = state.viewer;
  if (area.on || area.justDrew) {
    area.justDrew = false;
    return;
  }
  const stage = $("viewer-stage");
  const image = $("viewer-img");
  if (v.zoomed) {
    v.zoomed = false;
    renderViewer(false);
    return;
  }
  // Where in the picture was clicked, as a fraction, so the zoomed view starts there.
  const rect = stage.getBoundingClientRect();
  const nw = image.naturalWidth || 1;
  const nh = image.naturalHeight || 1;
  const scale = Math.min(rect.width / nw, rect.height / nh);
  const left = (rect.width - nw * scale) / 2;
  const top = (rect.height - nh * scale) / 2;
  const fx = Math.min(1, Math.max(0, (event.clientX - rect.left - left) / (nw * scale)));
  const fy = Math.min(1, Math.max(0, (event.clientY - rect.top - top) / (nh * scale)));
  v.zoomed = true;
  renderViewer(false);
  image.addEventListener(
    "load",
    () => {
      stage.scrollLeft = fx * image.offsetWidth - rect.width / 2;
      stage.scrollTop = fy * image.offsetHeight - rect.height / 2;
    },
    { once: true },
  );
}

/** The next or previous burst on the board, as it's filtered. */
function stepBurst(by) {
  const v = state.viewer;
  if (!v) return;
  const visible = visibleBursts();
  const next = visible[visible.indexOf(v.burst) + by];
  if (next == null) return;
  state.selected = new Set([next]);
  state.anchor = next;
  openViewer(next);
}

/** The side buttons, greyed at the first and last burst. */
function renderBurstNav() {
  const v = state.viewer;
  const visible = visibleBursts();
  const at = v ? visible.indexOf(v.burst) : -1;
  // Each side shows the burst it goes to: its cover and what it is.
  const side = (id, to) => {
    const button = $(id);
    const index = at < 0 ? null : visible[at + to];
    button.disabled = index == null;
    if (index == null) return button.replaceChildren(h("span", { class: "nav-arrow" }, to < 0 ? "‹" : "›"));
    const cover = state.photos[state.bursts[index].cover];
    const labelled = burstLabel(index);
    const named = labelled.kind !== "none" ? labelled.text : acceptable(index);
    const name = named === NO_ANIMAL ? "Not wildlife" : named;
    button.title = `${to < 0 ? "Previous" : "Next"} burst (${to < 0 ? "←" : "→"})${name ? `: ${name}` : ""}`;
    button.replaceChildren(
      h("span", { class: "nav-pic" }, photoImg(cover, "thumb", { alt: "" })),
      h("span", { class: "nav-text" }, `${to < 0 ? "‹ " : ""}${name ?? "Not named"}${to > 0 ? " ›" : ""}`),
      h("span", { class: "nav-count" }, `${state.bursts[index].count} ${state.bursts[index].count === 1 ? "frame" : "frames"} · ${time(cover)}`),
    );
  };
  side("viewer-prev", -1);
  side("viewer-next", 1);
}

function viewerKey(e) {
  const v = state.viewer;
  if (!v || e.target.tagName === "INPUT") return;
  const photos = burstPhotos(v.burst);
  // Shift+← → steps through the burst's frames; ← → (and ↑ ↓) go to the next burst.
  if (e.shiftKey && e.key === "ArrowRight" && v.frame < photos.length - 1) (v.frame++, (v.zoomed = false), renderViewer(false));
  else if (e.shiftKey && e.key === "ArrowLeft" && v.frame > 0) (v.frame--, (v.zoomed = false), renderViewer(false));
  else if (e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return;
  else if (e.key === "ArrowRight" || e.key === "ArrowDown") stepBurst(1);
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") stepBurst(-1);
  else if (e.key === "z" || e.key === "Z") {
    const stage = $("viewer-stage").getBoundingClientRect();
    zoomAt({ clientX: stage.left + stage.width / 2, clientY: stage.top + stage.height / 2 });
  } else if (e.key === "l" || e.key === "L") $("frame-species").focus();
  else if ((e.key === "s" || e.key === "S") && !e.ctrlKey && !e.metaKey) setAreaMode(!area.on);
  else if (["p", "P", "x", "X", "u", "U"].includes(e.key) && !e.ctrlKey && !e.metaKey) {
    const flag = { p: 1, x: -1, u: 0 }[e.key.toLowerCase()];
    flagPhotos([photos[v.frame]], flag)
      .then(() => {
        renderViewer(true);
        renderBoard();
      })
      .catch((err) => ($("viewer-label").textContent = err.message));
  } else if ((e.key === "n" || e.key === "N") && !e.ctrlKey && !e.metaKey) {
    // Not wildlife, for the whole burst, as N does on the grid.
    label(photos, NO_ANIMAL)
      .then(() => {
        renderViewer(true);
        renderBoard();
      })
      .catch((err) => ($("viewer-label").textContent = err.message));
  } else if (e.key === "b" || e.key === "B") {
    showBox = !showBox;
    placeBox();
  } else return;
  e.preventDefault();
}

// ---------- identify an area ----------

/** Drawing a box on the shown frame, and what the app said about it. */
const area = { on: false, start: null, rect: null, photo: null, result: null, error: "", busy: false };

function setAreaMode(on) {
  const v = state.viewer;
  if (on && v?.zoomed) {
    v.zoomed = false;
    renderViewer(false);
  }
  area.on = on;
  $("viewer-stage").classList.toggle("is-selecting", on);
  $("area-btn").classList.toggle("is-on", on);
  $("area-btn").textContent = on ? "Drawing: drag a box" : "Identify area";
}

function clearArea() {
  Object.assign(area, { start: null, rect: null, photo: null, result: null, error: "", busy: false });
  $("area-box").hidden = true;
}

function drawArea() {
  const r = area.rect;
  const box = $("area-box");
  if (!r) {
    box.hidden = true;
    return;
  }
  Object.assign(box.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
  box.hidden = false;
}

/**
 * The drawn rectangle (stage pixels) as [x0, y0, x1, y1] fractions of the photo
 * as stored: the picture shown is already upright, fitted into the stage.
 */
function areaToPhoto(rect, photo) {
  const stage = $("viewer-stage").getBoundingClientRect();
  const image = $("viewer-img");
  const nw = image.naturalWidth;
  const nh = image.naturalHeight;
  if (!nw || !nh) return null;
  const scale = Math.min(stage.width / nw, stage.height / nh);
  const dw = nw * scale;
  const dh = nh * scale;
  const left = (stage.width - dw) / 2;
  const top = (stage.height - dh) / 2;
  const clamp = (n) => Math.min(1, Math.max(0, n));
  const u0 = clamp((rect.x - left) / dw);
  const u1 = clamp((rect.x + rect.w - left) / dw);
  const v0 = clamp((rect.y - top) / dh);
  const v1 = clamp((rect.y + rect.h - top) / dh);
  if (u1 - u0 < 0.002 || v1 - v0 < 0.002) return null;
  // Upright (u, v) back to the stored photo's (x, y).
  const back = (u, v) =>
    photo.rotate === 90 ? [v, 1 - u] : photo.rotate === 180 ? [1 - u, 1 - v] : photo.rotate === 270 ? [1 - v, u] : [u, v];
  const [ax, ay] = back(u0, v0);
  const [bx, by] = back(u1, v1);
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}

async function identifyDrawn() {
  const v = state.viewer;
  const photo = burstPhotos(v.burst)[v.frame];
  const box = areaToPhoto(area.rect, photo);
  if (!box) {
    clearArea();
    return;
  }
  Object.assign(area, { photo: photo.id, result: null, error: "", busy: true });
  setAreaMode(false);
  renderGuesses();
  // The first area loads the models: show what the worker is doing meanwhile.
  const watch = setInterval(async () => {
    if (!area.busy) return;
    try {
      const s = await api("/api/identify");
      if (area.busy && s.message) $("viewer-guesses").replaceChildren(h("span", {}, `Identifying the area · ${s.message}…`));
    } catch {
      // the answer will say what went wrong
    }
  }, 1000);
  try {
    area.result = await api("/api/identify", { photo: photo.id, box });
  } catch (err) {
    area.error = err.message;
  } finally {
    clearInterval(watch);
    area.busy = false;
  }
  if (state.viewer && burstPhotos(state.viewer.burst)[state.viewer.frame]?.id === area.photo) renderGuesses();
}

/** The guesses for a drawn area: click one to label the burst; + adds it as another species. */
function areaGuesses() {
  const v = state.viewer;
  if (area.busy) return [h("span", {}, "Identifying the area…")];
  if (area.error) return [h("span", { class: "error-text" }, area.error)];
  const r = area.result;
  if (!r) return null;
  const photos = burstPhotos(v.burst);
  const labelled = burstLabel(v.burst);
  const main = labelled.kind === "one" ? labelled.text : null;
  const pct = (p) => `${Math.round(p * 100)}%`;
  const intro = h("span", {}, `In the area (${r.pixels[0]}×${r.pixels[1]} px)${r.notBird && r.notBird.p >= NOT_BIRD ? `, maybe ${notBirdText(r.notBird)} (${pct(r.notBird.p)})` : ""}:`);
  const after = async () => {
    renderViewer(true);
    renderBoard();
  };
  // Not a bird or a listed animal (a spider): the best of every animal species comes first.
  const guesses = r.notBird && r.notBird.p >= NOT_BIRD && isAnimal(r.notBird) && r.anyAnimal?.length ? [...r.anyAnimal, ...r.top] : r.top;
  const items = guesses.map((t) =>
    h(
      "span",
      { class: "area-guess" },
      h("button", { type: "button", dataset: { search: t.name }, title: `${t.species} · ${t.family}. Click to label the whole burst ${t.name}; Ctrl-click to look it up in Google Images.`, onclick: async () => (await label(photos, t.name), after()) }, t.name, h("span", { class: "p" }, pct(t.p))),
      main && main !== t.name
        ? h("button", { type: "button", class: "area-also", title: `Keep ${main} as the main subject and add ${t.name} as another species in this burst`, onclick: async () => (await label(photos, main, [...new Set([...(photos[0].label?.also ?? []), t.name])]), after()) }, "+ also")
        : null,
    ),
  );
  const back = h("button", { type: "button", class: "area-back", onclick: () => (clearArea(), renderGuesses()) }, "Back to the burst's suggestions");
  return [intro, ...(items.length ? items : [h("span", {}, "No species named with any confidence.")]), back];
}

function closeViewer() {
  $("viewer").close();
}

// ---------- wiring ----------

$("catalog-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    applyState(await api("/api/catalog", { path: $("catalog-path").value }));
  } catch (err) {
    $("folder-list").replaceChildren(h("p", { class: "empty error-text" }, err.message));
  }
});
// Every folder with folders inside it opens, or every one closes.
$("folders-expand").addEventListener("click", () => {
  for (const f of state.folders) {
    const parts = f.path.replace(/\/$/, "").split("/");
    for (let i = 2; i < parts.length; i++) expanded.add(parts.slice(0, i).join("/") + "/");
  }
  saveExpanded();
  renderFolders();
});
$("folders-collapse").addEventListener("click", () => {
  expanded.clear();
  saveExpanded();
  renderFolders();
});

$("change-catalog").addEventListener("click", () => {
  $("catalog-form").hidden = false;
  $("catalog-path").focus();
});
$("folder-search").addEventListener("input", renderFolders);
// ---------- sidebar width ----------

const SIDEBAR = { min: 160, max: 900, normal: 320 };
function setSidebar(width, save = true) {
  const w = Math.round(Math.min(SIDEBAR.max, Math.max(SIDEBAR.min, width)));
  document.documentElement.style.setProperty("--sidebar-w", `${w}px`);
  $("resizer").setAttribute("aria-valuenow", String(w));
  if (save) localStorage.setItem("sidebar", String(w));
}
setSidebar(Number(localStorage.getItem("sidebar")) || SIDEBAR.normal, false);
$("resizer").addEventListener("pointerdown", (e) => {
  const handle = $("resizer");
  handle.setPointerCapture(e.pointerId);
  const startX = e.clientX;
  const startW = $("sidebar").getBoundingClientRect().width;
  document.body.classList.add("is-resizing");
  const move = (ev) => setSidebar(startW + ev.clientX - startX, false);
  const up = (ev) => {
    setSidebar(startW + ev.clientX - startX);
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", up);
    document.body.classList.remove("is-resizing");
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", up);
});
$("resizer").addEventListener("dblclick", () => setSidebar(SIDEBAR.normal));
$("resizer").addEventListener("keydown", (e) => {
  const w = $("sidebar").getBoundingClientRect().width;
  if (e.key === "ArrowLeft") setSidebar(w - 24);
  else if (e.key === "ArrowRight") setSidebar(w + 24);
  else return;
  e.preventDefault();
});

$("gap").addEventListener("change", async () => {
  const gap = Number($("gap").value);
  if (!(gap > 0)) return;
  state.gap = gap;
  await api("/api/settings", { gap }).catch(() => {});
  if (state.folder) openFolder(state.folder);
});
$("own-only").addEventListener("change", () => {
  renderWildlifeButton();
  renderBoard();
});
$("hide-scanned").checked = hideScanned;
$("hide-scanned").addEventListener("change", () => {
  hideScanned = $("hide-scanned").checked;
  localStorage.setItem("hideScanned", hideScanned ? "1" : "0");
  renderBoard();
});
$("hide-tame").checked = hideTame;
$("hide-tame").addEventListener("change", () => {
  hideTame = $("hide-tame").checked;
  localStorage.setItem("hideTame", hideTame ? "1" : "0");
  renderBoard();
});
for (const box of document.querySelectorAll('input[name="flag"]')) {
  box.checked = flagFilter.has(Number(box.value));
  box.addEventListener("change", () => {
    if (box.checked) flagFilter.add(Number(box.value));
    else flagFilter.delete(Number(box.value));
    localStorage.setItem("flagFilter", JSON.stringify([...flagFilter]));
    renderBoard();
  });
}
$("scan-rejected").checked = localStorage.getItem("scanRejected") !== "0";
$("scan-rejected").addEventListener("change", () => localStorage.setItem("scanRejected", $("scan-rejected").checked ? "1" : "0"));

for (const radio of document.querySelectorAll('input[name="filter"]'))
  radio.addEventListener("change", () => {
    state.filter = radio.value;
    renderBoard();
  });

// ---------- menus ----------
// Filters and Scan settings drop down from the bar; one open at a time, closed
// by a click elsewhere or Esc.
const menus = [...document.querySelectorAll(".menu")];
for (const m of menus)
  m.addEventListener("toggle", () => {
    if (m.open) for (const other of menus) if (other !== m) other.open = false;
  });
document.addEventListener("click", (e) => {
  for (const m of menus) if (m.open && !m.contains(e.target)) m.open = false;
});
document.addEventListener("keydown", (e) => {
  const open = menus.find((m) => m.open);
  if (e.key === "Escape" && open) {
    e.preventDefault(); // so the same Esc doesn't also deselect
    open.open = false;
    open.querySelector("summary").focus();
  }
});

/** How many filters narrow what's shown, on the Filters button. */
function renderFiltersBadge() {
  const n = (state.filter !== "all") + (flagFilter.size > 0) + hideTame + hideScanned + ownOnly();
  $("filters-badge").textContent = n ? String(n) : "";
  $("filters-menu").classList.toggle("is-active", state.filter !== "all" || flagFilter.size > 0 || hideScanned || ownOnly());
}

$("label-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const species = typedName($("species").value);
  if (!species) return;
  $("species").value = "";
  labelSelected(species);
});
$("no-bird").addEventListener("click", () => labelSelected(NO_ANIMAL));
$("accept").addEventListener("click", acceptSelected);
$("suggest").addEventListener("click", startSuggest);
$("region-btn").addEventListener("click", openRegionDialog);
$("nowild-btn").addEventListener("click", toggleNoWildlife);
$("region-search").addEventListener("input", searchRegions);
$("region-any").addEventListener("click", () => chooseRegion(0));
$("region-cancel").addEventListener("click", () => {
  pendingSuggest = false;
  $("region-dialog").close();
});
$("region-form").addEventListener("submit", (e) => e.preventDefault());
$("job-stop").addEventListener("click", () => api("/api/suggest/stop", {}).then(renderJob).catch(() => {}));
window.addEventListener("resize", () => state.viewer && placeBox());
$("clear-label").addEventListener("click", () => labelSelected(""));
$("combine").addEventListener("click", combineSelected);
$("split").addEventListener("click", splitSelected);
$("copy-labels").addEventListener("click", copyLabels);
$("keywords-btn").addEventListener("click", openKeywords);
$("kw-write").addEventListener("click", writeKeywordsNow);
$("kw-cancel").addEventListener("click", () => $("kw-dialog").close());
$("kw-form").addEventListener("submit", (e) => e.preventDefault());
$("kw-dialog").addEventListener("close", () => clearTimeout(kw.timer));

$("frame-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const species = typedName($("frame-species").value);
  const v = state.viewer;
  if (!species || !v) return;
  const photos = burstPhotos(v.burst);
  const scope = e.submitter?.value === "burst" ? photos : [photos[v.frame]];
  try {
    await label(scope, species);
  } catch (err) {
    $("viewer-label").textContent = err.message;
    return;
  }
  $("frame-species").value = "";
  $("frame-species").blur();
  renderViewer(true);
  renderBoard();
});

$("viewer-stage").addEventListener("click", zoomAt);
$("area-btn").addEventListener("click", () => setAreaMode(!area.on));
$("viewer-prev").addEventListener("click", () => stepBurst(-1));
$("viewer-next").addEventListener("click", () => stepBurst(1));
$("viewer-stage").addEventListener("mousedown", (e) => {
  if (!area.on || e.button !== 0) return;
  e.preventDefault();
  const r = $("viewer-stage").getBoundingClientRect();
  area.start = [e.clientX - r.left, e.clientY - r.top];
  area.rect = { x: area.start[0], y: area.start[1], w: 0, h: 0 };
  drawArea();
});
window.addEventListener("mousemove", (e) => {
  if (!area.start) return;
  const r = $("viewer-stage").getBoundingClientRect();
  const x = Math.min(Math.max(e.clientX - r.left, 0), r.width);
  const y = Math.min(Math.max(e.clientY - r.top, 0), r.height);
  const [sx, sy] = area.start;
  area.rect = { x: Math.min(sx, x), y: Math.min(sy, y), w: Math.abs(x - sx), h: Math.abs(y - sy) };
  drawArea();
});
window.addEventListener("mouseup", () => {
  if (!area.start) return;
  area.start = null;
  area.justDrew = true;
  if (!area.rect || area.rect.w < 8 || area.rect.h < 8) {
    clearArea();
    return;
  }
  identifyDrawn();
});
$("viewer-close").addEventListener("click", closeViewer);
$("viewer").addEventListener("keydown", viewerKey);
$("viewer").addEventListener("close", () => {
  setAreaMode(false);
  clearArea();
  state.viewer = null;
  if (state.anchor != null) focusBurst(state.anchor);
});

document.addEventListener("keydown", (e) => {
  if ($("viewer").open || !state.folder) return;
  const typing = e.target.tagName === "INPUT" || e.target.tagName === "SELECT";
  if (typing) {
    if (e.key === "Escape") e.target.blur();
    return;
  }
  const extend = e.shiftKey;
  if (e.key === "ArrowRight") move(1, extend);
  else if (e.key === "ArrowLeft") move(-1, extend);
  else if (e.key === "ArrowDown") move(columns(), extend);
  else if (e.key === "ArrowUp") move(-columns(), extend);
  else if ((e.key === "Enter" || e.key === " ") && state.anchor != null) openViewer(state.anchor);
  else if (e.key === "n" || e.key === "N") labelSelected(NO_ANIMAL);
  else if ((e.key === "p" || e.key === "P") && !e.ctrlKey && !e.metaKey) flagSelected(1);
  else if ((e.key === "x" || e.key === "X") && !e.ctrlKey && !e.metaKey) flagSelected(-1);
  else if ((e.key === "u" || e.key === "U") && !e.ctrlKey && !e.metaKey) flagSelected(0);
  else if ((e.key === "a" || e.key === "A") && !e.ctrlKey && !e.metaKey) acceptSelected();
  else if (e.key === "l" || e.key === "L" || e.key === "/") $("species").focus();
  // Esc closes an open menu first (its own handler); otherwise it deselects.
  else if (e.key === "Escape" && !e.defaultPrevented && state.selected.size) deselectAll();
  else if ((e.ctrlKey || e.metaKey) && e.key === "a") {
    state.selected = new Set(visibleBursts());
    renderSelection();
  } else return;
  e.preventDefault();
});

loadState()
  .then(async () => {
    // "/?folder=A:/DSLR Photos/2025/…/": opened from the Not on iNaturalist page.
    const params = new URLSearchParams(location.search);
    const wanted = params.getAll("folder");
    if (!wanted.length) return;
    history.replaceState(null, "", "/");
    const nodes = wanted.map(findNode).filter(Boolean);
    if (!nodes.length) return;
    await openFolder(viewOf(nodes));
    // "&species=…": only that species' bursts, by every name it goes by.
    const names = params.getAll("species");
    if (names.length) {
      state.speciesFilter = { name: params.get("title") || names[0], names };
      renderBoard();
    }
    // "&photo=123": open that photo in the viewer, from the Not on iNaturalist page.
    const photo = Number(params.get("photo"));
    const at = state.photos.findIndex((p) => p.id === photo);
    if (at < 0) return;
    const burst = state.bursts.findIndex((_, i) => burstPhotos(i).some((p) => p.id === photo));
    if (burst >= 0) openViewer(burst, burstPhotos(burst).findIndex((p) => p.id === photo));
  })
  .catch((err) => $("folder-list").replaceChildren(h("p", { class: "empty error-text" }, err.message)));
loadSpecies();
api("/api/job")
  .then((job) => {
    renderJob(job);
    if (job.running) poll();
  })
  .catch(() => {});
