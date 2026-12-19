// Settings: where and how photos are saved for iNaturalist, where keywords go in Lightroom, and which graphics card suggestions use.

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
// Graphics card for suggestions.
const GPU_NAMES = { nvidia: "NVIDIA", amd: "AMD", apple: "Apple\u2019s GPU", cpu: "the CPU" };
let gpuCards = [];
let gpuDetected = "nvidia";
const fillGpu = (setting, using) => {
  $("gpu-choice").value = setting;
  const found = gpuCards.length ? `This computer has ${gpuCards.join(", ")}.` : "Couldn't tell which graphics card this computer has.";
  $("gpu-found").textContent = `${found} Automatic picks ${GPU_NAMES[gpuDetected]}; suggestions use ${GPU_NAMES[using]}.`;
};
$("gpu-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await fetch("/api/gpu", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ gpu: $("gpu-choice").value }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return void toast(data.error ?? "Couldn't save the graphics card.", { error: true });
  fillGpu(data.setting, data.using);
  toast("Graphics card saved. It's used from the next scan.");
});
fetch("/api/gpu")
  .then((r) => r.json())
  .then((d) => {
    gpuCards = d.cards;
    gpuDetected = d.detected;
    fillGpu(d.setting, d.using);
  });
fetch("/api/export/settings")
  .then((r) => r.json())
  .then((d) => {
    defaults = d.defaults;
    fill(d.settings);
  });
