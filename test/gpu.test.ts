import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSettings } from "../src/core/config.ts";
import { gpuSetting, pickGpu, saveGpuSetting, supportedAmd, windows11 } from "../src/core/gpu.ts";
import { workerCommand } from "../src/core/suggest.ts";

const WIN11 = "10.0.26100";
const WIN10 = "10.0.19045";

test("pickGpu: NVIDIA's build for an NVIDIA card, on any system", () => {
  assert.equal(pickGpu(["NVIDIA GeForce RTX 3080"], "win32", WIN11), "nvidia");
  assert.equal(pickGpu(["NVIDIA GeForce RTX 3080"], "win32", WIN10), "nvidia");
  assert.equal(pickGpu(["NVIDIA GeForce RTX 4090"], "linux", "6.8.0"), "nvidia");
});

test("pickGpu: AMD's build only for a supported Radeon on Windows 11", () => {
  assert.equal(pickGpu(["AMD Radeon RX 7900 XTX"], "win32", WIN11), "amd");
  assert.equal(pickGpu(["AMD Radeon RX 9070 XT"], "win32", WIN11), "amd");
  assert.equal(pickGpu(["AMD Radeon RX 7900 XTX"], "win32", WIN10), "cpu");
  assert.equal(pickGpu(["AMD Radeon RX 6800 XT"], "win32", WIN11), "cpu");
  assert.equal(pickGpu(["AMD Radeon RX 7900 XTX"], "linux", "6.8.0"), "cpu");
});

test("pickGpu: NVIDIA wins when there are both, as on a laptop with AMD graphics built in", () => {
  assert.equal(pickGpu(["AMD Radeon(TM) Graphics", "NVIDIA GeForce RTX 4060 Laptop GPU"], "win32", WIN11), "nvidia");
});

test("pickGpu: the CPU build with no card it can use", () => {
  assert.equal(pickGpu([], "win32", WIN11), "cpu");
  assert.equal(pickGpu(["Intel(R) UHD Graphics 770"], "win32", WIN11), "cpu");
  assert.equal(pickGpu(["AMD Radeon(TM) Graphics"], "win32", WIN11), "cpu");
  assert.equal(pickGpu([], "darwin", "24.0.0"), "cpu");
});

test("supportedAmd: the cards in AMD's list for PyTorch on Windows", () => {
  for (const name of ["AMD Radeon RX 7700", "AMD Radeon RX 7800 XT", "AMD Radeon RX 7900 XTX", "AMD Radeon RX 9060 XT", "AMD Radeon RX 9070", "AMD Radeon PRO W7900", "AMD Radeon AI PRO R9700"]) {
    assert.ok(supportedAmd(name), name);
  }
  for (const name of ["AMD Radeon RX 7600", "AMD Radeon RX 6900 XT", "AMD Radeon RX 580", "AMD Radeon(TM) 780M Graphics"]) {
    assert.ok(!supportedAmd(name), name);
  }
});

test("windows11: build 22000 and up", () => {
  assert.ok(windows11(WIN11));
  assert.ok(windows11("10.0.22000"));
  assert.ok(!windows11(WIN10));
});

test("the setting is saved, refused when it's not a choice, and Automatic leaves nothing behind", () => {
  assert.equal(gpuSetting(), "auto");
  assert.equal(saveGpuSetting("cpu"), "cpu");
  assert.equal(loadSettings().gpu, "cpu");
  assert.throws(() => saveGpuSetting("intel"), /Choose/);
  assert.equal(gpuSetting(), "cpu");
  saveGpuSetting("auto");
  assert.equal(gpuSetting(), "auto");
  assert.equal("gpu" in loadSettings(), false);
});

test("every worker start passes the chosen build, so uv never swaps it out", () => {
  saveGpuSetting("amd");
  try {
    for (const script of ["bird-worker", "bird-render", "bird-bench"] as const) {
      const [, args] = workerCommand(script);
      assert.deepEqual(args.slice(-3), ["--extra", "amd", script]);
    }
    saveGpuSetting("cpu");
    assert.ok(workerCommand("bird-worker")[1].includes("cpu"));
  } finally {
    saveGpuSetting("auto");
  }
});
