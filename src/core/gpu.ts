import { execFileSync } from "node:child_process";
import { loadSettings, saveSettings } from "./config.ts";

/**
 * Which PyTorch build the worker installs and runs: NVIDIA's (CUDA) or AMD's
 * (ROCm). Each is an extra in worker/pyproject.toml, and every `uv run` passes
 * the same one: run without it, uv would swap in PyPI's CPU build.
 */
export type GpuKind = "nvidia" | "amd";
export type GpuSetting = "auto" | GpuKind;

export const GPU_KINDS: readonly GpuKind[] = ["nvidia", "amd"];

let cards: string[] | null = null;

/** The graphics cards Windows knows about, by name. Empty elsewhere, or if it can't tell. Asked once. */
export function graphicsCards(): string[] {
  if (cards) return cards;
  cards = [];
  if (process.platform === "win32") {
    try {
      const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name }"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      });
      cards = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      // Unknown: the NVIDIA build, as before AMD was supported.
    }
  }
  return cards;
}

/**
 * The build for these cards. NVIDIA wins when there are both, as on a laptop
 * with AMD graphics in the processor and an NVIDIA card. AMD's build is only
 * published for Windows. With neither, NVIDIA's: the worker then says no GPU
 * was found.
 */
export function pickGpu(names: string[], platform: NodeJS.Platform = process.platform): GpuKind {
  if (names.some((n) => /nvidia/i.test(n))) return "nvidia";
  if (platform === "win32" && names.some((n) => /\b(amd|radeon)\b/i.test(n))) return "amd";
  return "nvidia";
}

/** The setting: "auto" unless someone chose a build. */
export function gpuSetting(): GpuSetting {
  const g = loadSettings().gpu;
  return g === "nvidia" || g === "amd" ? g : "auto";
}

export function saveGpuSetting(value: string): GpuSetting {
  if (value !== "auto" && !GPU_KINDS.includes(value as GpuKind)) throw new Error("Choose Automatic, NVIDIA or AMD.");
  const { gpu: _old, ...rest } = loadSettings();
  saveSettings(value === "auto" ? rest : { ...rest, gpu: value as GpuKind });
  return value as GpuSetting;
}

/** The build the worker uses now. */
export function workerGpu(): GpuKind {
  const set = gpuSetting();
  return set === "auto" ? pickGpu(graphicsCards()) : set;
}
