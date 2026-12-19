import assert from "node:assert/strict";
import { test } from "node:test";
import { report, shareLink } from "../src/benchmark.ts";
import type { Result } from "../src/benchmark.ts";

const result: Result = {
  info: { photos: 50, bursts: 10, torch: "2.11.0+cu128", build: "CUDA 12.8", threads: 16 },
  runs: [
    { device: "gpu", name: "NVIDIA GeForce RTX 3080", load: 13, photos: 50, detect: 3.3, frames: 30, species: 1, scan: 4.2 },
    { device: "cpu", name: "CPU", load: 9.4, photos: 50, detect: 40.1, frames: 30, species: 14, scan: 54.1 },
  ],
};

test("the report has a row per device, with a 1,000-photo estimate", () => {
  const text = report(result, "nvidia", ["NVIDIA GeForce RTX 3080"]);
  assert.match(text, /\| GPU \(NVIDIA GeForce RTX 3080\) \| 13\.0 s \| 3\.3 s \(15\.2 photos\/s\) \| 1\.0 s \(30 frames\) \| 4\.2 s \| about 1\.4 min \|/);
  assert.match(text, /\| CPU \| 9\.4 s \| 40\.1 s \(1\.2 photos\/s\) \| 14\.0 s \(30 frames\) \| 54\.1 s \| about 18 min \|/);
  assert.match(text, /\| PyTorch \| 2\.11\.0\+cu128 \(CUDA 12\.8\), 16 CPU threads \|/);
});

test("the share link opens the benchmark form with the title and results filled in", () => {
  const text = report(result, "nvidia", ["NVIDIA GeForce RTX 3080"]);
  const url = new URL(shareLink(result, text));
  assert.equal(url.origin + url.pathname, "https://github.com/FilipHasson/lightroom-wildlife-manager/issues/new");
  assert.equal(url.searchParams.get("template"), "benchmark.yml");
  assert.equal(url.searchParams.get("title"), "Benchmark: NVIDIA GeForce RTX 3080");
  assert.equal(url.searchParams.get("results"), text);
  // GitHub refuses very long links; this one is far under.
  assert.ok(url.href.length < 6000, `${url.href.length} characters`);
});
