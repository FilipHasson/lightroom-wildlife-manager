// The crop window: Export on an iNaturalist card opens it on that species' photos. Crop and
// straighten (after LightCraft's and Lightroom's crop tools) are the only adjustments; what's
// cropped is the finished JPEG the camera stored in its raw. Photo files are only read; crops are
// saved in the app (POST /api/export/crops), and exports are new JPEGs.

import * as C from "./crop.js";
import { toast, toastHome } from "./toast.js";
import { lwmChip } from "./lwm.js";

const $ = (id) => document.getElementById(id);

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) k === "class" ? (el.className = v) : el.setAttribute(k, v);
  el.append(...children);
  return el;
}

const win = $("crop-window");
const state = {
  species: "",
  photos: [],
  current: -1,
  /** Export several: picking on, the photos picked (ids), and the last one clicked, for Shift. */
  picking: false,
  picked: new Set(),
  lastPicked: -1,
  settings: null,
  /** The current photo upright, small enough to redraw as you drag, and its full size. */
  src: null,
  full: null,
};
let loadToken = 0;
let exporting = false;

const current = () => state.photos[state.current];
const cropOf = (p) => p?.crop ?? {};
const isCropped = (c) => !!c.crop || !!c.angle;
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Opens on a species' photos: `names` are the names it goes by, `day` just that day's. */
export async function openCropWindow({ title, names, folders, day }) {
  const token = ++loadToken;
  Object.assign(state, { species: title, photos: [], current: -1, picking: false, picked: new Set(), lastPicked: -1, src: null });
  for (const el of cells.values()) el.remove();
  cells.clear();
  $("cw-title").textContent = title;
  $("cw-sub").textContent = "";
  $("cw-pos").textContent = "";
  $("cw-status").textContent = "Finding the photos…";
  $("cw-canvas").hidden = true;
  renderPanel();
  renderExport();
  win.showModal();
  $("cw-film").focus(); // the arrow keys work at once
  const q = new URLSearchParams();
  for (const n of names) q.append("species", n);
  for (const f of folders) q.append("folder", f);
  if (day) q.set("day", day);
  let data;
  try {
    data = await api(`/api/export/photos?${q}`);
  } catch (err) {
    if (token === loadToken) $("cw-status").textContent = err.message;
    return;
  }
  if (token !== loadToken) return;
  state.photos = data.photos;
  state.settings = data.settings;
  const when = day ? `, ${new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })}` : "";
  $("cw-sub").textContent = `${plural(state.photos.length, "photo")}${when}. Rejected ones are left out.`;
  $("cw-film-track").style.width = `${state.photos.length * CELL}px`;
  $("cw-film").scrollLeft = 0;
  renderFilm();
  renderExportNote();
  if (state.photos.length) select(0);
  else $("cw-status").textContent = "No photos of this species here that are labelled and not rejected.";
}
$("cw-close").addEventListener("click", () => win.close());
win.addEventListener("close", () => {
  loadToken++;
  endDrag();
  flush();
  toastHome();
});

// ---- Saving crops: a moment after the last change ----

const unsaved = new Map();
let saveTimer = null;
function markChanged(p) {
  // The crop is the app's own from here on, no longer Lightroom's. Saved even when there's
  // none: "nothing saved" would bring Lightroom's back.
  p.shape = null;
  unsaved.set(p.global, cropOf(p));
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 400);
  renderCell(state.photos.indexOf(p));
}
async function flush() {
  clearTimeout(saveTimer);
  if (!unsaved.size) return;
  const crops = Object.fromEntries(unsaved);
  unsaved.clear();
  try {
    await api("/api/export/crops", { crops });
  } catch (err) {
    toast(`Couldn't save the crop: ${err.message}`, { error: true });
  }
}
window.addEventListener("beforeunload", () => {
  if (unsaved.size) navigator.sendBeacon?.("/api/export/crops", new Blob([JSON.stringify({ crops: Object.fromEntries(unsaved) })], { type: "application/json" }));
});

// ---- The filmstrip, along the bottom. Only the cells in view exist, so thousands stay light. ----

const CELL = 104;
const cells = new Map();
function cellFor(i) {
  const p = state.photos[i];
  const img = h("img", { loading: "lazy", decoding: "async", alt: "", draggable: "false", src: `/api/photo/${p.id}/thumb`, class: p.rotate ? `rot-${p.rotate}` : null });
  // The raw's small thumbnail; the preview when there's none.
  img.addEventListener("error", () => img.src.endsWith("/thumb") && (img.src = `/api/photo/${p.id}/preview`), { once: true });
  const el = h("div", { class: "cw-cell", style: `left:${i * CELL}px`, title: `${p.name} · ${p.captureTime?.replace("T", " ").slice(0, 16) ?? ""}` }, img, h("span", { class: "cw-tick" }), h("span", { class: "cw-cropped", title: "Cropped" }));
  el.addEventListener("click", (e) => (state.picking ? pick(i, e.shiftKey) : select(i)));
  return el;
}
function renderCell(i) {
  const el = cells.get(i);
  const p = state.photos[i];
  if (!el || !p) return;
  el.classList.toggle("is-current", i === state.current);
  el.classList.toggle("is-picked", state.picked.has(p.id));
  el.classList.toggle("is-cropped", isCropped(cropOf(p)));
}
let filmQueued = false;
function renderFilm() {
  if (filmQueued || !win.open) return;
  filmQueued = true;
  requestAnimationFrame(() => {
    filmQueued = false;
    const film = $("cw-film");
    const first = Math.max(0, Math.floor(film.scrollLeft / CELL) - 8);
    const last = Math.min(state.photos.length - 1, Math.ceil((film.scrollLeft + film.clientWidth) / CELL) + 8);
    for (const [i, el] of cells) {
      if (i < first || i > last) {
        el.remove();
        cells.delete(i);
      }
    }
    for (let i = first; i <= last; i++) {
      if (cells.has(i)) continue;
      const el = cellFor(i);
      cells.set(i, el);
      $("cw-film-track").append(el);
      renderCell(i);
    }
  });
}
$("cw-film").addEventListener("scroll", renderFilm);
// A mouse wheel scrolls the strip sideways.
$("cw-film").addEventListener(
  "wheel",
  (e) => {
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    e.preventDefault();
    $("cw-film").scrollLeft += e.deltaY;
  },
  { passive: false },
);

/** Export: this photo, or while picking, the photos picked. */
function renderExport() {
  for (const i of cells.keys()) renderCell(i);
  $("cw-film").classList.toggle("is-picking", state.picking);
  $("cw-pick-bar").hidden = !state.picking;
  const n = state.picked.size;
  $("cw-picked").textContent = `${plural(n, "photo")} picked`;
  $("cw-several").textContent = state.picking ? "Cancel" : "Export several…";
  $("cw-several").title = state.picking ? "Stop picking; export one photo at a time" : "Pick photos in the strip to export together";
  $("cw-export").textContent = state.picking ? `Export ${plural(n, "photo")}` : "Export this photo";
  $("cw-export").disabled = exporting || (state.picking ? !n : !state.src);
}
function pick(i, run) {
  const p = state.photos[i];
  if (run && state.lastPicked >= 0) {
    // Shift: everything from the last one clicked to this one, picked.
    const [a, b] = state.lastPicked < i ? [state.lastPicked, i] : [i, state.lastPicked];
    for (let k = a; k <= b; k++) state.picked.add(state.photos[k].id);
  } else if (state.picked.has(p.id)) state.picked.delete(p.id);
  else state.picked.add(p.id);
  state.lastPicked = i;
  renderExport();
}
$("cw-several").addEventListener("click", () => {
  state.picking = !state.picking;
  // Starts with the photo you're on.
  state.picked = new Set(state.picking && current() ? [current().id] : []);
  state.lastPicked = state.picking ? state.current : -1;
  renderExport();
});
$("cw-pick-picks").addEventListener("click", () => {
  for (const p of state.photos) if (p.pick === 1) state.picked.add(p.id);
  renderExport();
});
$("cw-pick-all").addEventListener("click", () => {
  for (const p of state.photos) state.picked.add(p.id);
  renderExport();
});
$("cw-pick-none").addEventListener("click", () => {
  state.picked.clear();
  renderExport();
});

// ---- The photo ----

/** The most pixels across that are kept for drawing; the export is cut from the full-size JPEG. */
const DRAW_SIDE = 2400;
/** The photo's LWM ID, to copy into an observation uploaded without one. */
const cwLwm = lwmChip();
$("cw-pos").after(cwLwm.el);

async function select(i) {
  if (i < 0 || i >= state.photos.length || i === state.current) return;
  const before = state.current;
  state.current = i;
  renderCell(before);
  renderCell(i);
  const p = current();
  endDrag();
  state.angleFrom = null;
  // Keep the current photo in view in the strip.
  const film = $("cw-film");
  if (i * CELL < film.scrollLeft || (i + 1) * CELL > film.scrollLeft + film.clientWidth) film.scrollLeft = i * CELL - film.clientWidth / 2 + CELL / 2;
  $("cw-pos").textContent = `${(i + 1).toLocaleString()} of ${state.photos.length.toLocaleString()} · ${p.name}`;
  cwLwm.show(p.global);
  const token = ++loadToken;
  state.src = null;
  $("cw-status").textContent = "Opening the photo…";
  $("cw-canvas").hidden = true;
  renderPanel();
  renderExport();
  try {
    const res = await fetch(`/api/photo/${p.id}/full`);
    // No picture in the file: what comes back is nothing, or Lightroom's preview (which says its own turn), already cropped.
    if (!res.ok || res.headers.has("x-turn")) throw new Error("This file has no picture inside it to crop. Scan its folder on the Catalog page first, which makes one.");
    const bitmap = await createImageBitmap(await res.blob(), { imageOrientation: "none" });
    if (token !== loadToken) return bitmap.close();
    const turned = p.rotate === 90 || p.rotate === 270;
    state.full = turned ? [bitmap.height, bitmap.width] : [bitmap.width, bitmap.height];
    const f = Math.min(1, DRAW_SIDE / Math.max(...state.full));
    const src = document.createElement("canvas");
    src.width = Math.round(state.full[0] * f);
    src.height = Math.round(state.full[1] * f);
    const ctx = src.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.translate(src.width / 2, src.height / 2);
    ctx.rotate((p.rotate * Math.PI) / 180);
    const [w, hh] = turned ? [src.height, src.width] : [src.width, src.height];
    ctx.drawImage(bitmap, -w / 2, -hh / 2, w, hh);
    bitmap.close();
    state.src = src;
  } catch (err) {
    if (token === loadToken) $("cw-status").textContent = err.message;
    return;
  }
  // Lightroom's crop is measured on the raw: no use on a JPEG of another shape (render.py does the same).
  if (p.shape && Math.abs(state.full[0] / state.full[1] / (p.shape[0] / p.shape[1]) - 1) > 0.01) {
    p.crop = {};
    renderCell(i);
  }
  $("cw-status").textContent = "";
  renderPanel();
  renderExport();
  draw();
  // The next one, fetched meanwhile.
  const next = state.photos[i + 1];
  if (next)
    fetch(`/api/photo/${next.id}/full`)
      .then((r) => r.blob())
      .catch(() => {});
}

/** Where the photo is drawn: `f` screen px per drawn px, and the canvas' place in the stage. */
const view = { f: 1, left: 0, top: 0 };
let drawQueued = false;
function draw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    if (!state.src || !win.open) return;
    const [W, H] = dims();
    const stage = $("cw-stage");
    const pad = 28;
    const f = Math.max(0.01, Math.min((stage.clientWidth - 2 * pad) / W, (stage.clientHeight - 2 * pad) / H));
    const canvas = $("cw-canvas");
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.max(1, Math.round(W * f));
    const ch = Math.max(1, Math.round(H * f));
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
    canvas.style.width = `${cw}px`;
    canvas.style.height = `${ch}px`;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    // The whole straightened photo: turned about its centre, on a canvas its own size.
    ctx.setTransform(f * dpr, 0, 0, f * dpr, 0, 0);
    ctx.translate(W / 2, H / 2);
    ctx.rotate((angleOf() * Math.PI) / 180);
    ctx.drawImage(state.src, -W / 2, -H / 2);
    canvas.hidden = false;
    view.f = f;
    view.left = canvas.offsetLeft;
    view.top = canvas.offsetTop;
    renderCropBox();
  });
}
new ResizeObserver(() => {
  draw();
  renderFilm();
}).observe($("cw-stage"));

// ---- Crop and straighten ----

const dims = () => [state.src.width, state.src.height];
const angleOf = () => cropOf(current()).angle ?? 0;
function setCrop(changes) {
  const p = current();
  if (!p) return;
  p.crop = { ...cropOf(p), ...changes };
  for (const k of Object.keys(changes)) if (changes[k] === undefined) delete p.crop[k];
  markChanged(p);
  draw();
}

/**
 * The aspect lock: the one chosen, else Original. A crop already another shape (one from
 * Lightroom, say) starts Free, so the first drag doesn't snap it to the photo's shape.
 */
function aspectOf(c) {
  if (c.aspect) return c.aspect;
  if (!c.crop || !state.src) return "original";
  const [W, H] = dims();
  const r = (c.crop.w * W) / (c.crop.h * H);
  const o = W / H;
  return Math.abs(r / o - 1) < 0.01 || Math.abs(r * o - 1) < 0.01 ? "original" : "free";
}
/** The locked shape (w/h) of the current photo's crop, or null for Free. */
function lockedRatio() {
  const c = cropOf(current());
  const aspect = aspectOf(c);
  if (aspect === "free" || !state.src) return null;
  const [W, H] = dims();
  const r = aspect === "original" ? W / H : Number(aspect);
  // Tall or wide, as the box is now.
  const box = c.crop ? C.toPx(c.crop, W, H) : null;
  const tall = box ? box.y1 - box.y0 > box.x1 - box.x0 : H > W;
  return tall === r >= 1 && r !== 1 ? 1 / r : r;
}
/** The crop box in drawn pixels: the stored one, or the whole (straightened) photo. */
function boxPx() {
  const [W, H] = dims();
  const c = cropOf(current());
  return c.crop ? C.toPx(c.crop, W, H) : C.largest(null, angleOf(), W, H);
}
function setBox(r, more = {}) {
  const [W, H] = dims();
  const crop = C.toNorm(r, W, H);
  const angle = "angle" in more ? more.angle : angleOf();
  const full = crop.w > 0.9999 && crop.h > 0.9999 && !angle;
  setCrop({ crop: full ? undefined : crop, ...more });
}

const overlay = () => localStorage.getItem("editOverlay") || "thirds";
$("cw-overlay").value = overlay();
$("cw-overlay").addEventListener("change", () => {
  localStorage.setItem("editOverlay", $("cw-overlay").value);
  renderCropBox();
});

const degrees = (a) => `${a > 0 ? "+" : ""}${a.toFixed(1)}°`;
function renderPanel() {
  const c = cropOf(current());
  $("cw-panel").disabled = !state.src;
  $("cw-aspect").value = aspectOf(c);
  $("cw-angle").value = String(c.angle ?? 0);
  $("cw-angle-v").textContent = degrees(c.angle ?? 0);
  $("cw-reset").disabled = !isCropped(c);
  renderCropBox();
}

/** The size a box exports at: cut from the full-size JPEG, then no longer than the long edge set. */
function sizeText(r) {
  const [W, H] = dims();
  const w = ((r.x1 - r.x0) / W) * state.full[0];
  const hh = ((r.y1 - r.y0) / H) * state.full[1];
  const f = Math.min(1, (state.settings?.longEdge ?? Infinity) / Math.max(w, hh));
  return `${Math.round(w * f).toLocaleString()} × ${Math.round(hh * f).toLocaleString()} px`;
}

function renderCropBox() {
  const box = $("cw-crop");
  $("cw-size").textContent = state.src ? `Exports at ${sizeText(boxPx())}` : "";
  if (!state.src || $("cw-canvas").hidden) {
    box.hidden = true;
    return;
  }
  const r = boxPx();
  box.hidden = false;
  box.style.left = `${view.left + r.x0 * view.f}px`;
  box.style.top = `${view.top + r.y0 * view.f}px`;
  box.style.width = `${(r.x1 - r.x0) * view.f}px`;
  box.style.height = `${(r.y1 - r.y0) * view.f}px`;
  $("cw-grid").className = `cw-grid is-${overlay()}`;
}

/** The pointer, in drawn pixels of the straightened frame. */
function at(e) {
  const r = $("cw-canvas").getBoundingClientRect();
  return [(e.clientX - r.left) / view.f, (e.clientY - r.top) / view.f];
}
/** How far (screen px) the pointer is outside the box; 0 inside. */
function outsideBy(x, y, r) {
  return Math.hypot(Math.max(r.x0 - x, 0, x - r.x1), Math.max(r.y0 - y, 0, y - r.y1)) * view.f;
}
const ROTATE_BAND = 32;
const angleAt = (x, y) => Math.atan2(y - state.src.height / 2, x - state.src.width / 2);
function zone(e) {
  const handle = e.target.dataset?.h;
  if (handle) return handle;
  const [x, y] = at(e);
  const r = boxPx();
  // With no crop yet the box is the whole photo, which can't move: a drag makes a box.
  if (x > r.x0 && x < r.x1 && y > r.y0 && y < r.y1) return isCropped(cropOf(current())) ? "move" : "new";
  const [W, H] = dims();
  if (outsideBy(x, y, r) < ROTATE_BAND || !C.onPhoto(x, y, angleOf(), W, H)) return "rotate";
  return "new";
}
const CURSORS = {
  move: "move",
  new: "crosshair",
  rotate: `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="M5 15a8 8 0 0 1 14 0" fill="none" stroke="#000" stroke-width="4"/><path d="M5 15a8 8 0 0 1 14 0" fill="none" stroke="#fff" stroke-width="2"/><path d="M2 12l3 4 4-3M22 12l-3 4-4-3" fill="none" stroke="#fff" stroke-width="2"/></svg>')}") 12 12, alias`,
};

let drag = null;
function readout(e, text) {
  const ro = $("cw-readout");
  const s = $("cw-stage").getBoundingClientRect();
  ro.hidden = false;
  ro.textContent = text;
  ro.style.left = `${Math.min(e.clientX - s.left + 16, s.width - ro.offsetWidth - 6)}px`;
  ro.style.top = `${Math.min(e.clientY - s.top + 18, s.height - ro.offsetHeight - 6)}px`;
}
$("cw-stage").addEventListener("pointerdown", (e) => {
  if (!state.src || e.button !== 0) return;
  const kind = zone(e);
  const [x, y] = at(e);
  drag = { kind, x, y, start: boxPx(), angle: angleOf(), a0: angleAt(x, y), ratio: lockedRatio(), cx: e.clientX, cy: e.clientY };
  if (e.shiftKey && !drag.ratio && kind !== "move") drag.ratio = (drag.start.x1 - drag.start.x0) / (drag.start.y1 - drag.start.y0);
  $("cw-crop").classList.add("is-dragging");
  $("cw-stage").setPointerCapture(e.pointerId);
  e.preventDefault();
});
$("cw-stage").addEventListener("pointermove", (e) => {
  if (!state.src) return;
  if (!drag) {
    $("cw-stage").style.cursor = CURSORS[zone(e)] ?? "";
    return;
  }
  const [x, y] = at(e);
  const [W, H] = dims();
  if (drag.kind === "rotate") {
    // Turned by how far the pointer went round the photo's centre; the box keeps its shape and shrinks to fit.
    let turn = ((angleAt(x, y) - drag.a0) * 180) / Math.PI;
    turn = ((turn + 540) % 360) - 180;
    const angle = Math.round(Math.max(-C.MAX_ANGLE, Math.min(C.MAX_ANGLE, drag.angle + turn)) * 10) / 10;
    setBox(C.fit(drag.start, angle, W, H), { angle: angle || undefined });
    renderPanel();
    readout(e, degrees(angle));
    return;
  }
  // A click on the photo isn't a new box: wait for a real drag.
  if (drag.kind === "new" && Math.hypot(e.clientX - drag.cx, e.clientY - drag.cy) < 4) return;
  const r = drag.kind === "new" ? C.draw(drag.x, drag.y, x, y, drag.ratio, drag.angle, W, H) : C.drag(drag.start, drag.kind, x - drag.x, y - drag.y, drag.ratio, drag.angle, W, H);
  if (r.x1 - r.x0 < 1 || r.y1 - r.y0 < 1) return;
  setBox(r);
  renderPanel();
  readout(e, sizeText(r));
});
function endDrag() {
  if (!drag) return;
  drag = null;
  $("cw-crop").classList.remove("is-dragging");
  $("cw-readout").hidden = true;
}
$("cw-stage").addEventListener("pointerup", endDrag);
$("cw-stage").addEventListener("pointercancel", endDrag);

$("cw-aspect").addEventListener("change", () => {
  if (!state.src) return;
  // Kept as chosen, Free included (no choice means Original).
  setCrop({ aspect: $("cw-aspect").value });
  const ratio = lockedRatio();
  const [W, H] = dims();
  if (ratio) setBox(C.reshape(boxPx(), ratio, angleOf(), W, H));
  renderPanel();
});
function swapAspect() {
  if (!state.src) return;
  const r = boxPx();
  const [W, H] = dims();
  // Same area, the other way round, then fitted in.
  const cx = (r.x0 + r.x1) / 2;
  const cy = (r.y0 + r.y1) / 2;
  const w = r.y1 - r.y0;
  const hh = r.x1 - r.x0;
  setBox(C.fit(C.rect(cx - w / 2, cy - hh / 2, cx + w / 2, cy + hh / 2), angleOf(), W, H));
  renderPanel();
}
$("cw-swap").addEventListener("click", swapAspect);
$("cw-angle").addEventListener("input", () => {
  if (!state.src) return;
  const angle = Number($("cw-angle").value);
  const [W, H] = dims();
  const c = cropOf(current());
  // Measured from the box the photo had before it was turned, so it doesn't keep shrinking.
  const from = state.angleFrom ?? (state.angleFrom = c.crop ? C.toPx(c.crop, W, H) : C.largest(lockedRatio(), 0, W, H));
  setBox(C.fit(from, angle, W, H), { angle: angle || undefined });
  renderPanel();
});
$("cw-angle").addEventListener("change", () => (state.angleFrom = null));
$("cw-angle").addEventListener("dblclick", () => {
  $("cw-angle").value = "0";
  $("cw-angle").dispatchEvent(new Event("input"));
  state.angleFrom = null;
});
$("cw-reset").addEventListener("click", () => {
  setCrop({ crop: undefined, angle: undefined, aspect: undefined });
  renderPanel();
});

// ---- Keys (Esc closes the window by itself) ----

win.addEventListener("keydown", (e) => {
  if (e.target.closest?.("input, select") || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
    e.preventDefault();
    select(state.current + (e.key === "ArrowRight" ? 1 : -1));
  } else if (e.key === " " && current() && state.picking && !e.target.closest?.("button")) {
    e.preventDefault();
    pick(state.current, false);
  } else if (e.key === "x" || e.key === "X") swapAspect();
});

// ---- Export ----

function renderExportNote() {
  const s = state.settings;
  const p = state.photos[0];
  const example = s.pattern
    .replaceAll("{species}", state.species)
    .replaceAll("{date}", p?.captureTime?.slice(0, 10) ?? "2025-08-24")
    .replaceAll("{time}", p?.captureTime?.slice(11, 19).replaceAll(":", "-") ?? "")
    .replaceAll("{original}", p?.name.replace(/\.[^.]+$/, "") ?? "DSC09021");
  // On hover, not taking room: what Export will write.
  $("cw-export").title = `JPEGs up to ${s.longEdge.toLocaleString()} px at quality ${s.quality}, named like "${example}.jpg", into ${s.dir}`;
}
// Settings open in a tab of their own: back here, what was changed there counts at once.
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || !win.open) return;
  const fresh = await api("/api/export/settings").catch(() => null);
  if (!fresh || !win.open) return;
  state.settings = fresh.settings;
  renderExportNote();
  renderCropBox();
});
const openFolder = { label: "Open folder", run: () => api("/api/export/open", {}).catch(() => {}) };
$("cw-export").addEventListener("click", async () => {
  const photos = state.picking ? state.photos.filter((p) => state.picked.has(p.id)).map((p) => p.id) : [current()?.id].filter(Boolean);
  if (!photos.length || exporting) return;
  exporting = true;
  renderExport();
  // One toast for the whole export: its progress, then what was saved.
  const note = toast(`Exporting ${plural(photos.length, "photo")}…`, { sticky: true });
  const species = state.species;
  const saved = flush();
  // The export carries on, with its toast on the page.
  if (state.settings?.closeAfter) win.close();
  try {
    await saved;
    await api("/api/export", { species, photos });
  } catch (err) {
    exporting = false;
    renderExport();
    note.update(err.message, { error: true });
    return;
  }
  const tick = async () => {
    let job;
    try {
      job = await api("/api/export/job");
    } catch {
      return void setTimeout(tick, 1000);
    }
    const pr = job.progress;
    if (job.running) {
      note.update(`Exporting ${Math.min(pr.done + 1, pr.total)} of ${pr.total}${pr.current ? `: ${pr.current}` : ""}…`, { sticky: true });
      return void setTimeout(tick, 500);
    }
    exporting = false;
    renderExport();
    // The page behind takes the exported photos out of its list.
    if (job.files.length) window.dispatchEvent(new Event("exported"));
    const folder = job.dir.split(/[\\/]/).filter(Boolean).pop();
    if (job.error) note.update(`${job.files.length ? `Saved ${plural(job.files.length, "photo")}. ` : ""}${job.error}`, { error: true, action: job.files.length ? openFolder : null });
    else note.update(job.files.length === 1 ? `Saved ${job.files[0]} to ${folder}` : `Saved ${plural(job.files.length, "photo")} to ${folder}`, { action: openFolder, ms: 8000 });
  };
  tick();
});
