// Settings: where and how photos are saved for iNaturalist, and where keywords go in Lightroom.

import { toast } from "./toast.js";
const $ = (id) => document.getElementById(id);
const FIELDS = ["dir", "longEdge", "quality", "pattern", "keepDate", "keepGps", "photoId", "closeAfter"];
let defaults = null;

function fill(s) {
  for (const k of FIELDS) {
    if (typeof s[k] === "boolean") $(k).checked = s[k];
    else $(k).value = s[k];
  }
  example();
}
function read() {
  return Object.fromEntries(FIELDS.map((k) => [k, $(k).type === "checkbox" ? $(k).checked : $(k).type === "number" ? Number($(k).value) : $(k).value]));
}
function example() {
  $("example").textContent = `${$("pattern").value.replaceAll("{species}", "Atlantic Puffin").replaceAll("{date}", "2025-08-24").replaceAll("{time}", "18-09-30").replaceAll("{original}", "DSC09021").trim() || "…"}.jpg`;
}
$("pattern").addEventListener("input", example);
$("defaults").addEventListener("click", () => defaults && fill(defaults));
$("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await fetch("/api/export/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings: read() }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return void toast(data.error ?? "Couldn't save the settings.", { error: true });
  fill(data.settings);
  toast("Export settings saved.");
});
// Keywords in Lightroom.
let kwDefaults = null;
const fillKw = (k) => {
  $("kw-animals").value = k.animals;
  $("kw-places").value = k.places;
};
$("kw-defaults").addEventListener("click", () => kwDefaults && fillKw(kwDefaults));
$("kw-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await fetch("/api/keyword-roots", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ animals: $("kw-animals").value, places: $("kw-places").value }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return void toast(data.error ?? "Couldn't save the keyword settings.", { error: true });
  fillKw(data);
  toast("Keyword settings saved.");
});
fetch("/api/keyword-roots")
  .then((r) => r.json())
  .then((d) => {
    kwDefaults = d.defaults;
    fillKw(d);
  });
fetch("/api/export/settings")
  .then((r) => r.json())
  .then((d) => {
    defaults = d.defaults;
    fill(d.settings);
  });
