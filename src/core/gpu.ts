import { execFileSync } from "node:child_process";
import os from "node:os";
import { loadSettings, saveSettings } from "./config.ts";

/**
 * Which PyTorch build the worker installs and runs: NVIDIA's (CUDA), AMD's
 * (ROCm) or the CPU one. Each is an extra in worker/pyproject.toml, and every
 * `uv run` passes the same one: uv installs exactly what a command asks for,
 * so a run without it would reinstall PyTorch. "apple" is Apple's GPU (Metal)
 * on an Apple Silicon Mac: the same build as "cpu" (PyPI's PyTorch for Macs
 * has both), so switching between them downloads nothing.
 */
export type GpuKind = "nvidia" | "amd" | "apple" | "cpu";
export type GpuSetting = "auto" | GpuKind;

export const GPU_KINDS: readonly GpuKind[] = ["nvidia", "amd", "apple", "cpu"];

/** The extra in worker/pyproject.toml that installs this build. */
export function workerExtra(kind: GpuKind): "nvidia" | "amd" | "cpu" {
  return kind === "apple" ? "cpu" : kind;
}

/**
 * The worker's environment: LWM_DEVICE=cpu when the CPU is chosen, since on a
 * Mac the CPU build would otherwise use Apple's GPU.
 */
export function workerEnv(kind: GpuKind = workerGpu()): NodeJS.ProcessEnv {
  const { LWM_DEVICE: _old, ...env } = process.env;
  return kind === "cpu" ? { ...env, LWM_DEVICE: "cpu" } : env;
}

/**
 * The processor's architecture. Node run through Rosetta on an Apple silicon
 * Mac says "x64", but the Mac (and the worker uv installs) is arm64.
 */
let arch: string | null = null;
export function hostArch(): string {
  if (arch) return arch;
  arch = process.arch;
  if (process.platform === "darwin" && process.arch !== "arm64") {
    try {
      if (execFileSync("sysctl", ["-in", "sysctl.proc_translated"], { encoding: "utf8", timeout: 5_000 }).trim() === "1") arch = "arm64";
    } catch {
      // An Intel Mac's sysctl may not know the key: it isn't translated.
    }
  }
  return arch;
}

/**
 * Why the Python worker (suggestions and exporting) can't run here, or null.
 * PyTorch stopped publishing builds for Intel Macs after 2.2, so uv can't
 * install the worker there: say so plainly instead of showing uv's error.
 */
export function workerUnsupported(platform: NodeJS.Platform = process.platform, arch: string = hostArch()): string | null {
  if (platform === "darwin" && arch !== "arm64") {
    return "Suggestions and exporting need a Mac with Apple silicon (M1 or later): PyTorch isn't made for Intel Macs any more. Labelling, writing to Lightroom and iNaturalist all work.";
  }
  return null;
}

let cards: string[] | null = null;

/** The graphics cards' names: from Windows, the chip on an Apple Silicon Mac, or from nvidia-smi elsewhere. Empty if it can't tell. Asked once. */
export function graphicsCards(): string[] {
  if (cards) return cards;
  cards = [];
  if (process.platform === "darwin") {
    // "Apple M4": the GPU is part of the chip. An Intel Mac has none PyTorch can use.
    const chip = os.cpus()[0]?.model.trim() ?? "";
    if (hostArch() === "arm64" && chip) cards = [`${chip} GPU`];
    return cards;
  }
  try {
    const out =
      process.platform === "win32"
        ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name }"], { encoding: "utf8", windowsHide: true, timeout: 15_000 })
        : // "GPU 0: NVIDIA GeForce RTX 3080 (UUID: …)"
          execFileSync("nvidia-smi", ["-L"], { encoding: "utf8", timeout: 15_000 }).replace(/^GPU \d+: | \(UUID.*$/gm, "");
    cards = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    // No nvidia-smi, or Windows couldn't say: the CPU build.
  }
  return cards;
}

/**
 * The AMD cards AMD's PyTorch for Windows supports (ROCm 7.2.1: gfx1100,
 * gfx1101, gfx1200, gfx1201): Radeon RX 7700 and up, the RX 9000 series,
 * PRO W7800/W7900 and AI PRO R9700. Older ones would download 3 GB and then
 * fall back to the CPU anyway.
 */
export function supportedAmd(name: string): boolean {
  return /\bRX\s*(7[7-9]\d\d|9\d\d\d)\b|\bW7[89]00\b|\bR9700\b/i.test(name);
}

/** Windows 11 is build 22000 and up; AMD's PyTorch is for Windows 11 only. */
export function windows11(release: string = os.release()): boolean {
  return Number(release.split(".")[2] ?? 0) >= 22000;
}

/**
 * The build for these cards. NVIDIA wins when there are both, as on a laptop
 * with AMD graphics in the processor and an NVIDIA card. AMD's build only for
 * a supported card on Windows 11. Apple's GPU on an Apple Silicon Mac.
 * Anything else gets the CPU build.
 */
export function pickGpu(names: string[], platform: NodeJS.Platform = process.platform, release: string = os.release(), arch: string = hostArch()): GpuKind {
  if (names.some((n) => /nvidia/i.test(n))) return "nvidia";
  if (platform === "win32" && windows11(release) && names.some(supportedAmd)) return "amd";
  if (platform === "darwin" && arch === "arm64") return "apple";
  return "cpu";
}

/** The setting: "auto" unless someone chose a build. */
export function gpuSetting(): GpuSetting {
  const g = loadSettings().gpu;
  return g && GPU_KINDS.includes(g) ? g : "auto";
}

export function saveGpuSetting(value: string): GpuSetting {
  if (value !== "auto" && !GPU_KINDS.includes(value as GpuKind)) throw new Error("Choose Automatic, NVIDIA, AMD, Apple or CPU.");
  const { gpu: _old, ...rest } = loadSettings();
  saveSettings(value === "auto" ? rest : { ...rest, gpu: value as GpuKind });
  return value as GpuSetting;
}

/** The build the worker uses now. */
export function workerGpu(): GpuKind {
  const set = gpuSetting();
  return set === "auto" ? pickGpu(graphicsCards()) : set;
}
