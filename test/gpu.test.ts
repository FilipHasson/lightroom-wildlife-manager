import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSettings } from "../src/core/config.ts";
import { gpuSetting, pickGpu, saveGpuSetting } from "../src/core/gpu.ts";
import { workerCommand } from "../src/core/suggest.ts";

test("pickGpu: NVIDIA's build for an NVIDIA card, AMD's for a Radeon on Windows", () => {
  assert.equal(pickGpu(["NVIDIA GeForce RTX 3080"], "win32"), "nvidia");
  assert.equal(pickGpu(["AMD Radeon RX 7900 XTX"], "win32"), "amd");
  assert.equal(pickGpu(["Radeon RX 9070 XT"], "win32"), "amd");
});

test("pickGpu: NVIDIA wins when there are both, as on a laptop with AMD graphics built in", () => {
  assert.equal(pickGpu(["AMD Radeon(TM) Graphics", "NVIDIA GeForce RTX 4060 Laptop GPU"], "win32"), "nvidia");
});

test("pickGpu: NVIDIA's build when there's no card it knows, or AMD off Windows", () => {
  assert.equal(pickGpu([], "win32"), "nvidia");
  assert.equal(pickGpu(["Intel(R) UHD Graphics 770"], "win32"), "nvidia");
  assert.equal(pickGpu(["AMD Radeon RX 7900 XTX"], "linux"), "nvidia");
});

test("the setting is saved, refused when it's not a choice, and Automatic leaves nothing behind", () => {
  assert.equal(gpuSetting(), "auto");
  assert.equal(saveGpuSetting("amd"), "amd");
  assert.equal(loadSettings().gpu, "amd");
  assert.throws(() => saveGpuSetting("intel"), /Choose/);
  assert.equal(gpuSetting(), "amd");
  saveGpuSetting("auto");
  assert.equal(gpuSetting(), "auto");
  assert.equal("gpu" in loadSettings(), false);
});

test("every worker start passes the chosen build, so uv never swaps it out", () => {
  saveGpuSetting("amd");
  try {
    for (const script of ["bird-worker", "bird-render"] as const) {
      const [, args] = workerCommand(script);
      assert.deepEqual(args.slice(-3), ["--extra", "amd", script]);
    }
    saveGpuSetting("nvidia");
    assert.ok(workerCommand("bird-worker")[1].includes("nvidia"));
  } finally {
    saveGpuSetting("auto");
  }
});
