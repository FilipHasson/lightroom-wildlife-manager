// The "Not on iNaturalist" page: species in your photos that your iNaturalist
// doesn't have yet, to suggest what to upload next.

import { openCropWindow } from "./crop-window.js";
import { uprightUrl } from "./upright.js";
import { toast } from "./toast.js";
import { copyText } from "./lwm.js";

const $ = (id) => document.getElementById(id);

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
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
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c);
  return el;
}

const n = (x) => x.toLocaleString();
const trip = (path) => path.replace(/\/$/, "").split("/").slice(3).join(" / ") || path;
const year = (d) => d?.slice(0, 4);

let data = null;
/** "species": one card per species. "sightings": one per species per day. */
let mode = ["sightings", "corrections"].includes(localStorage.getItem("inatMode")) ? localStorage.getItem("inatMode") : "species";
/** The Corrections tab's list, fetched when it's first shown and after each change. */
let corrections = null;
/** Days of sightings shown; more come with Show more. */
let dayLimit = 60;

/** Sort choices for each mode; each mode keeps its own. */
const SORTS = {
  species: [
    ["photos", "Most photos"],
    ["recent", "Most recently seen"],
    ["oldest", "First seen longest ago"],
    ["az", "A–Z"],
  ],
  sightings: [
    ["recent", "Newest days first"],
    ["oldest", "Oldest days first"],
    ["az", "A–Z within each day"],
  ],
};
/** Search, kind of animal, the two boxes and each mode's sort, kept between visits. */
const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem("inatFilters") ?? "{}");
  } catch {
    return {};
  }
})();
const sortOf = (m) => (!SORTS[m] ? "" : SORTS[m].some(([v]) => v === saved.sort?.[m]) ? saved.sort[m] : SORTS[m][0][0]);
function saveFilters() {
  saved.search = $("gaps-search").value;
  saved.group = $("gaps-group").value;
  saved.scan = $("gaps-scan").checked;
  saved.done = $("gaps-done").checked;
  saved.exported = $("gaps-exported").checked;
  saved.sort = { ...saved.sort, [mode]: $("gaps-sort").value };
  localStorage.setItem("inatFilters", JSON.stringify(saved));
}
function renderSort() {
  if (!SORTS[mode]) return;
  $("gaps-sort").replaceChildren(...SORTS[mode].map(([v, t]) => h("option", { value: v }, t)));
  $("gaps-sort").value = sortOf(mode);
}

function setMode(m) {
  mode = m;
  localStorage.setItem("inatMode", m);
  dayLimit = 60;
  renderSort();
  render();
}

function render() {
  if (!data) return;
  $("mode-species").setAttribute("aria-selected", String(mode === "species"));
  $("mode-sightings").setAttribute("aria-selected", String(mode === "sightings"));
  $("mode-corrections").setAttribute("aria-selected", String(mode === "corrections"));
  $("gaps-heading").textContent = mode === "corrections" ? "Corrections from iNaturalist" : "Not on your iNaturalist yet";
  $("gaps-controls").hidden = mode === "corrections";
  if (mode === "corrections") return renderCorrections();
  $("gaps-done-text").textContent = mode === "sightings" ? "Show sightings already on iNaturalist" : "Show species already on iNaturalist";
  $("gaps-exported-text").textContent = mode === "sightings" ? "Show sightings already exported" : "Show species already exported";
  // Sightings come in day sections, each with its own grid.
  $("grid").classList.toggle("gaps-grid", mode === "species" || mode === "corrections");
  $("grid").removeAttribute("aria-busy");
  $("gaps-panel").classList.remove("is-loading");
  $("summary").removeAttribute("aria-busy");
  if (mode === "sightings") return renderSightings();
  const q = $("gaps-search").value.trim().toLowerCase();
  const group = $("gaps-group").value;
  const scan = $("gaps-scan").checked;
  const done = $("gaps-done").checked;
  const exported = $("gaps-exported").checked;
  const have = data.observations > 0;
  const list = data.species.filter(
    (s) =>
      (scan || !s.scanOnly) &&
      (done || !s.observed) &&
      (exported || !s.exported) &&
      (!group || s.group === group) &&
      (!q || s.name.toLowerCase().includes(q) || (s.scientific ?? "").toLowerCase().includes(q) || s.folders.some((f) => f.path.toLowerCase().includes(q))),
  );
  // Most photos is the server's order; species with no date go last.
  const sort = sortOf("species");
  if (sort === "recent") list.sort((a, b) => (b.last ?? "").localeCompare(a.last ?? ""));
  if (sort === "oldest") list.sort((a, b) => (a.first ?? "9999").localeCompare(b.first ?? "9999"));
  if (sort === "az") list.sort((a, b) => a.name.localeCompare(b.name));
  const confirmed = data.species.filter((s) => !s.scanOnly);
  const missing = confirmed.filter((s) => !s.observed).length;
  $("summary").textContent = have
    ? `${n(confirmed.length)} species in your photos; ${n(missing)} aren't on your iNaturalist yet.${data.species.length > confirmed.length ? ` A scan names ${n(data.species.length - confirmed.length)} more.` : ""}`
    : `${n(confirmed.length)} species in your photos. Sync your observations to see which aren't on iNaturalist yet.`;
  $("grid").replaceChildren(
    ...(list.length ? list.map(card) : [h("p", { class: "empty" }, have ? "Every species shown here is on your iNaturalist." : "No species match.")]),
  );
}

/** The Catalog page showing only this species: its names, in these folders, optionally opening one photo. */
function catalogLink(s, folders, photo) {
  const q = new URLSearchParams();
  for (const f of folders) q.append("folder", f);
  for (const n of s.names) q.append("species", n);
  q.set("title", s.name);
  if (photo) q.set("photo", photo);
  return `/?${q}`;
}

/** Opens the crop window on this species' photos (one day's, for a sighting), to export for iNaturalist. */
/** An arrow out of a tray: export. */
const EXPORT_ICON =
  '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5"/></svg>';

const exportButton = (s, folders, day) => {
  const label = `Crop and export ${day ? "this day's" : "its"} photos of ${s.name} for iNaturalist`;
  const b = h("button", { type: "button", class: "gap-export", title: label, "aria-label": label, onclick: () => openCropWindow({ title: s.name, names: s.names, folders, day }) });
  b.innerHTML = EXPORT_ICON;
  return b;
};

/**
 * The first of the photos that has a readable preview. One folder: opens that
 * photo in the viewer. Several: every photo of the species, across its folders.
 */
function cover(s) {
  const covers = s.covers;
  const several = s.allFolders.length > 1;
  const href = (c) => (several ? catalogLink(s, s.allFolders) : catalogLink(s, [c.folder], c.id));
  let i = 0;
  const img = h("img", { loading: "lazy", decoding: "async", alt: "" });
  // Upright, as Lightroom shows it: a portrait shot's preview is stored on its side.
  const show = (c) => {
    const url = `/api/photo/${c.id}/preview`;
    if (!c.rotate) img.src = url;
    else uprightUrl(url, c.rotate).then((u) => (img.src = u)).catch(() => img.dispatchEvent(new Event("error")));
  };
  show(covers[0]);
  const title = several
    ? `Show all ${s.photos} photos of ${s.name}, from its ${s.allFolders.length} folders`
    : "Open this photo: see the suggestions and change the name";
  const link = h("a", { class: "gap-img", href: href(covers[0]), title }, img);
  img.addEventListener("error", () => {
    i += 1;
    if (i < covers.length) {
      show(covers[i]);
      link.href = href(covers[i]);
    } else img.hidden = true;
  });
  return link;
}

/**
 * Never more than two lines, so every card is the same height: one folder, or
 * two; with more, the one with the most photos, then how many others there are
 * and the photos in them.
 */
function folderLines(s, top, all, photos) {
  const line = (href, title, text, count) => h("li", {}, h("a", { href, title }, text), h("span", {}, n(count)));
  const one = (f) => line(catalogLink(s, [f.path]), `${s.name} in ${f.path}`, trip(f.path), f.photos);
  if (all.length <= 2) return h("ul", { class: "gap-folders" }, top.map(one));
  const rest = all.filter((f) => f !== top[0].path);
  return h("ul", { class: "gap-folders" }, one(top[0]), line(catalogLink(s, rest), rest.map(trip).join("\n"), `${n(rest.length)} more folders`, photos - top[0].photos));
}

/** The scientific name, or Unknown, so the lines below it match from card to card. */
const sciLine = (s) => h("div", { class: "gap-sci" }, s.scientific || "Unknown");

const longDay = (d) => new Date(d + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", year: "numeric", month: "long", day: "numeric" });

/**
 * Sightings: each species on each day you photographed it, grouped by day,
 * newest first. One is on iNaturalist when you have an observation of that
 * species dated that day.
 */
function renderSightings() {
  const q = $("gaps-search").value.trim().toLowerCase();
  const group = $("gaps-group").value;
  const scan = $("gaps-scan").checked;
  const done = $("gaps-done").checked;
  const exported = $("gaps-exported").checked;
  const have = data.observations > 0;
  const all = [];
  for (const s of data.species) for (const d of s.days) all.push({ s, d });
  const confirmed = all.filter((x) => !x.d.scanOnly && !x.s.scanOnly);
  const missing = confirmed.filter((x) => !x.d.observed).length;
  $("summary").textContent = have
    ? `${n(confirmed.length)} sightings (a species on a day) in your photos; ${n(missing)} aren't on your iNaturalist yet.`
    : `${n(confirmed.length)} sightings (a species on a day) in your photos. Sync your observations to see which aren't on iNaturalist yet.`;
  const list = all.filter(
    ({ s, d }) =>
      (scan || (!s.scanOnly && !d.scanOnly)) &&
      (done || !d.observed) &&
      (exported || !d.exported) &&
      (!group || s.group === group) &&
      (!q || s.name.toLowerCase().includes(q) || (s.scientific ?? "").toLowerCase().includes(q) || d.day.includes(q) || d.folders.some((f) => f.toLowerCase().includes(q))),
  );
  const byDay = new Map();
  for (const x of list) {
    if (!byDay.has(x.d.day)) byDay.set(x.d.day, []);
    byDay.get(x.d.day).push(x);
  }
  const sort = sortOf("sightings");
  const days = [...byDay].sort((a, b) => (sort === "oldest" ? a[0].localeCompare(b[0]) : b[0].localeCompare(a[0])));
  if (!days.length) return $("grid").replaceChildren(h("p", { class: "empty" }, have ? "Every sighting shown here is on your iNaturalist." : "No sightings match."));
  const sections = days.slice(0, dayLimit).map(([day, xs]) => {
    const folders = [...new Set(xs.flatMap((x) => x.d.folders.map(trip)))];
    const trips = [...new Set(folders.map((f) => f.split(" / ")[0]))];
    xs.sort(sort === "az" ? (a, b) => a.s.name.localeCompare(b.s.name) : (a, b) => b.d.photos - a.d.photos);
    return h(
      "section",
      { class: "sight-day" },
      h("h2", { class: "sight-head" }, longDay(day), h("span", { class: "dim" }, ` · ${trips.join(", ")} · ${xs.length} ${xs.length === 1 ? "species" : "species"}`)),
      h("div", { class: "gaps-grid" }, xs.map(sightingCard)),
    );
  });
  const more =
    days.length > dayLimit
      ? h("button", { type: "button", class: "btn sight-more", onclick: () => ((dayLimit += 60), render()) }, `Show more days (${n(days.length - dayLimit)} left)`)
      : null;
  $("grid").replaceChildren(...sections, more);
}

/** A sighting's card: the species that day, with links to just that day's photos. */
function sightingCard({ s, d }) {
  const view = { ...s, covers: d.covers, allFolders: d.folders };
  return h(
    "article",
    { class: `gap-card${d.scanOnly ? " is-scan" : ""}${d.observed ? " is-observed" : ""}` },
    cover(view),
    exportButton(s, d.folders, d.day),
    h(
      "div",
      { class: "gap-tags" },
      // Never on your iNaturalist: a lifer, if you upload it.
      d.observed
        ? h("span", { class: "gap-tag" }, `On iNaturalist that day${d.observed > 1 ? ` ×${d.observed}` : ""}`)
        : !s.observed
          ? h("span", { class: "gap-tag done", title: "Not on your iNaturalist on any day yet" }, "Lifer")
          : null,
      d.exported ? exportedTag(d.exported, "that day") : null,
      d.scanOnly ? h("span", { class: "gap-tag scan", title: "Only a scan has named this, in folders that say nothing about it: check the photos before uploading" }, "Scan only") : null,
    ),
    h(
      "div",
      { class: "gap-body" },
      h("a", { class: "gap-title", href: catalogLink(s, d.folders), title: `${s.name}: show the ${d.photos} photos that day` }, s.name),
      sciLine(s),
      h("div", { class: "gap-meta" }, `${n(d.photos)} photo${d.photos === 1 ? "" : "s"} · ${s.group}`),
      folderLines(s, d.topFolders, d.folders, d.photos),
    ),
  );
}

/** In the export folder already: n files made from these photos. */
const exportedTag = (count, when) =>
  h("span", { class: "gap-tag", title: `${count} photo${count === 1 ? "" : "s"} ${when ? `from ${when} ` : ""}in your export folder` }, `Exported${count > 1 ? ` ×${count}` : ""}`);

function card(s) {
  const years = s.first ? (year(s.first) === year(s.last) ? year(s.first) : `${year(s.first)}–${year(s.last)}`) : "";
  return h(
    "article",
    { class: `gap-card${s.scanOnly ? " is-scan" : ""}${s.observed ? " is-observed" : ""}` },
    cover(s),
    exportButton(s, s.allFolders),
    h(
      "div",
      { class: "gap-tags" },
      s.observed ? h("span", { class: "gap-tag done" }, `On iNaturalist ×${s.observed}`) : null,
      s.exported ? exportedTag(s.exported, "") : null,
      s.scanOnly
        ? h("span", { class: "gap-tag scan", title: "Only a scan has named this, in folders that say nothing about it: check the photos before uploading" }, "Scan only")
        : !s.sources.label && !s.sources.keyword && !s.sources.folder
          ? h("span", { class: "gap-tag scan", title: "Your folders or keywords say there's an animal and the scan named it, but you haven't labelled it yet: accept or correct it on the Catalog page" }, "Not labelled yet")
          : null,
    ),
    h(
      "div",
      { class: "gap-body" },
      h("a", { class: "gap-title", href: catalogLink(s, s.allFolders), title: `${s.name}: show all ${s.photos} photos` }, s.name),
      sciLine(s),
      h("div", { class: "gap-meta" }, `${n(s.photos)} photo${s.photos === 1 ? "" : "s"}${years ? ` · ${years}` : ""} · ${s.group}`),
      folderLines(s, s.folders, s.allFolders, s.photos),
    ),
  );
}

function renderAccount(inat) {
  const job = inat.job;
  const user = inat.users[0];
  if (!$("inat-user").value) $("inat-user").value = inat.saved || user?.user || "";
  $("inat-fetch").disabled = job.running;
  $("inat-fetch").textContent = user ? "Sync" : "Sync my observations";
  $("inat-status").classList.toggle("error-text", !!job.error);
  $("inat-status").textContent = job.running
    ? `Syncing ${n(job.done)}${job.total ? ` of ${n(job.total)}` : ""} observations…`
    : job.error
      ? job.error
      : user
        ? `${n(user.count)} observations of @${user.user}, synced ${new Date(user.fetchedAt).toLocaleDateString()}.`
        : "Only your username is sent to iNaturalist.";
}

// ---------- Corrections ----------

/** Two sheets: copy. */
const COPY_ICON =
  '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';
/** A tick: copied. */
const DONE_ICON =
  '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>';
/** A box with an arrow out of it: opens elsewhere. */
const EXTERNAL_ICON =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M20 4 10 14"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>';

const QUALITY = { research: "Research grade", needs_id: "Needs ID", casual: "Casual" };

async function loadCorrections() {
  try {
    corrections = await api("/api/inat/corrections");
  } catch (err) {
    corrections = { error: err.message };
  }
  if (mode === "corrections") render();
}

function renderCorrections() {
  $("grid").removeAttribute("aria-busy");
  $("gaps-panel").classList.remove("is-loading");
  $("summary").removeAttribute("aria-busy");
  if (!corrections) {
    $("summary").textContent = "Matching your observations to your photos…";
    $("grid").replaceChildren();
    loadCorrections();
    return;
  }
  if (corrections.error) {
    $("summary").textContent = corrections.error;
    return $("grid").replaceChildren();
  }
  const list = corrections.corrections;
  const kept = corrections.kept ? ` You kept your own name on ${n(corrections.kept)}.` : "";
  const unchecked = corrections.withoutId
    ? ` ${n(corrections.withoutId)} ${corrections.withoutId === 1 ? "observation has" : "observations have"} no LWM ID, so ${corrections.withoutId === 1 ? "it isn't" : "they aren't"} checked: paste a photo's LWM ID into one's notes and Sync to add it.`
    : "";
  $("summary").textContent = !data.observations
    ? "Sync your observations first: then any whose identification differs from your label shows here."
    : list.length
      ? `${n(list.length)} of your observations now say something other than your label.${kept} Accept iNaturalist's name to relabel the photos; then Preview catalog changes on the Catalog page updates their keywords and folders.${unchecked}`
      : `Every observation with an LWM ID agrees with your label.${kept}${unchecked}`;
  $("grid").replaceChildren(...(list.length ? list.map(correctionCard) : [h("p", { class: "empty" }, data.observations ? "Nothing to correct." : "")]));
}

function correctionCard(c) {
  const o = c.observation;
  const url = `https://www.inaturalist.org/observations/${o.id}`;
  const img = h("img", { loading: "lazy", decoding: "async", alt: "" });
  const src = `/api/photo/${c.photo.id}/preview`;
  if (!c.photo.rotate) img.src = src;
  else uprightUrl(src, c.photo.rotate).then((u) => (img.src = u)).catch(() => (img.hidden = true));
  const q = new URLSearchParams({ folder: c.photo.folder, photo: String(c.photo.id), title: c.label.species });
  const kindText = { species: "Another species", broader: `Only to ${o.rank}`, within: `Agrees to ${o.rank}` }[c.kind];
  const kindTitle = {
    species: "iNaturalist now says another species than your label",
    broader: `iNaturalist only agrees as far as the ${o.rank} ${o.taxon}, which doesn't include your ${c.label.species}`,
    within: `iNaturalist only agrees as far as the ${o.rank} ${o.taxon}. Your ${c.label.species} is in it, so yours may still be right`,
  }[c.kind];
  const busy = (card, on) => card.querySelectorAll(".corr-actions button").forEach((b) => (b.disabled = on));
  const copyLabel = `Copy this photo's LWM ID (${c.photo.lwm.replace(/^LWM ID /, "")}) to paste into the observation's notes`;
  const copy = h("button", {
    type: "button",
    class: "gap-export",
    title: copyLabel,
    "aria-label": copyLabel,
    onclick: async () => {
      const ok = await copyText(c.photo.lwm, copy);
      if (!ok) return toast("Couldn't copy the LWM ID.", { error: true });
      copy.innerHTML = DONE_ICON;
      setTimeout(() => (copy.innerHTML = COPY_ICON), 1500);
    },
  });
  copy.innerHTML = COPY_ICON;
  const open = h("a", { class: "btn corr-open", href: url, target: "_blank", rel: "noopener", title: "Open the observation on iNaturalist", "aria-label": "Open the observation on iNaturalist" });
  open.innerHTML = EXTERNAL_ICON;
  const card = h(
    "article",
    { class: "gap-card corr-card" },
    h("a", { class: "gap-img", href: `/?${q}`, title: "Open this photo on the Catalog page" }, img),
    copy,
    h(
      "div",
      { class: "gap-tags" },
      h("span", { class: `gap-tag${c.kind === "within" ? "" : " scan"}`, title: kindTitle }, kindText),
      h("span", { class: "gap-tag" }, QUALITY[o.quality] ?? o.quality),
    ),
    h(
      "div",
      { class: "gap-body" },
      h("a", { class: "gap-title", href: url, target: "_blank", rel: "noopener", title: "Open the observation on iNaturalist" }, o.common || o.taxon),
      h("div", { class: "gap-sci" }, o.taxon),
      h("div", { class: "corr-yours" }, "You: ", h("b", {}, c.label.species), c.label.also.length ? h("span", { class: "dim" }, ` (also ${c.label.also.join(", ")})`) : null),
      h("div", { class: "gap-meta" }, `${c.photo.name}${c.photo.captureTime ? ` · ${c.photo.captureTime.slice(0, 10)}` : ""} · ${c.burst.length} ${c.burst.length === 1 ? "photo" : "photos"} in its burst`),
      h(
        "div",
        { class: "corr-actions" },
        c.kind === "species"
          ? h(
              "button",
              {
                type: "button",
                class: "btn btn-primary",
                title: `Relabel the ${c.burst.length} ${c.burst.length === 1 ? "photo" : "photos"} of this burst labelled ${c.label.species} as ${c.name}`,
                onclick: async () => {
                  busy(card, true);
                  try {
                    const r = await api("/api/inat/corrections/accept", { photos: c.burst, name: c.name });
                    toast(`Relabelled ${n(r.updated)} ${r.updated === 1 ? "photo" : "photos"} as ${c.name}. Preview catalog changes on the Catalog page to update keywords and folders.`, { ms: 8000 });
                    data = null;
                    await Promise.all([load(), loadCorrections()]);
                  } catch (err) {
                    toast(err.message, { error: true });
                    busy(card, false);
                  }
                },
              },
              `Use ${c.name}`,
            )
          : null,
        h(
          "button",
          {
            type: "button",
            class: "btn",
            title: "Keep your label and hide this, until iNaturalist's identification changes again",
            onclick: async () => {
              busy(card, true);
              try {
                await api("/api/inat/corrections/keep", { observation: o.id, taxon: o.taxon });
                await loadCorrections();
              } catch (err) {
                toast(err.message, { error: true });
                busy(card, false);
              }
            },
          },
          "Keep mine",
        ),
        open,
      ),
    ),
  );
  return card;
}

async function load() {
  try {
    data = await api("/api/gaps");
  } catch (err) {
    $("summary").textContent = err.message;
    $("summary").classList.add("error-text");
    $("gaps-panel").classList.remove("is-loading");
    return;
  }
  const groups = [...new Set(data.species.map((s) => s.group))].sort();
  const chosen = $("gaps-group").value;
  $("gaps-group").replaceChildren(h("option", { value: "" }, "All animals"), ...groups.map((g) => h("option", { value: g }, g)));
  $("gaps-group").value = chosen || saved.group || "";
  renderAccount(data.inat);
  if (mode === "corrections") corrections = null;
  render();
  if (data.inat.job.running) poll();
}

async function poll() {
  const inat = await api("/api/inat");
  renderAccount(inat);
  if (inat.job.running) setTimeout(poll, 1000);
  else load();
}

// Labels changed on the folders page show here when you come back to this one.
let loading = false;
async function refresh() {
  if (loading || document.visibilityState !== "visible") return;
  loading = true;
  const y = window.scrollY;
  await load();
  window.scrollTo(0, y);
  loading = false;
}
// Coming back to the tab, not every click into the window (the server keeps the report until something changes).
document.addEventListener("visibilitychange", refresh);
window.addEventListener("pageshow", (e) => e.persisted && refresh());
// Just exported from the crop window: those photos leave the list.
window.addEventListener("exported", refresh);

$("account").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    renderAccount(await api("/api/inat/fetch", { user: $("inat-user").value }));
    poll();
  } catch (err) {
    $("inat-status").textContent = err.message;
    $("inat-status").classList.add("error-text");
  }
});
// What was set last time.
$("gaps-search").value = saved.search ?? "";
$("gaps-scan").checked = !!saved.scan;
$("gaps-done").checked = !!saved.done;
$("gaps-exported").checked = !!saved.exported;
renderSort();
for (const id of ["gaps-search", "gaps-group", "gaps-scan", "gaps-done", "gaps-exported", "gaps-sort"])
  $(id).addEventListener("input", () => {
    dayLimit = 60;
    saveFilters();
    render();
  });
$("mode-species").setAttribute("aria-selected", String(mode === "species"));
$("mode-sightings").setAttribute("aria-selected", String(mode === "sightings"));
$("mode-species").addEventListener("click", () => setMode("species"));
$("mode-sightings").addEventListener("click", () => setMode("sightings"));
$("mode-corrections").addEventListener("click", () => setMode("corrections"));

// Placeholder cards filling the window until the library has been read, and
// the summary's words with only its numbers still to come.
{
  const num = () => h("span", { class: "sk-num" });
  $("summary").replaceChildren(
    num(),
    mode === "sightings" ? " sightings (a species on a day) in your photos; " : " species in your photos; ",
    num(),
    " aren't on your iNaturalist yet.",
  );
  const grid = $("grid");
  const sightings = mode === "sightings";
  const width = grid.clientWidth || window.innerWidth;
  const cols = Math.max(1, Math.floor((width + 12) / (260 + 12)));
  // A loaded card's own lines with a grey bar for the words, so it's the same height. The
  // species with the most photos have two folder lines; a sighting nearly always one.
  const folderRows = sightings ? 1 : 2;
  const bar = (w) => ["\u00a0", h("span", { class: "sk-bar", style: `width: ${w}%` })];
  const placeholder = () =>
    h(
      "div",
      { class: "gap-card skeleton", "aria-hidden": "true" },
      h("div", { class: "gap-img sk-img" }),
      h(
        "div",
        { class: "gap-body" },
        h("div", { class: "gap-title" }, bar(65)),
        h("div", { class: "gap-sci" }, bar(50)),
        h("div", { class: "gap-meta" }, bar(58)),
        h("ul", { class: "gap-folders" }, Array.from({ length: folderRows }, () => h("li", {}, h("div", { class: "sk-folder" }, bar(80))))),
      ),
    );
  const card = (width - 12 * (cols - 1)) / cols / 1.5 + 100 + 18 * folderRows + 12;
  const rows = Math.max(1, Math.ceil((window.innerHeight - grid.getBoundingClientRect().top) / card));
  const cards = Array.from({ length: cols * rows }, placeholder);
  // Sightings start with a day's heading.
  grid.classList.toggle("gaps-grid", !sightings);
  grid.replaceChildren(...(sightings ? [h("section", { class: "sight-day" }, h("h2", { class: "sight-head" }, bar(25)), h("div", { class: "gaps-grid" }, cards))] : cards));
}
// Your account is a quick read of its own: shown at once, not after the library.
api("/api/inat").then((inat) => { if (!data) renderAccount(inat); }).catch(() => {});
load();
