import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Where settings, labels and the species list live. Never next to the catalog. */
export function configDir(): string {
  const override = process.env.LBM_HOME;
  if (override) return path.resolve(override);

  // A test that forgot the override would read and write the real labels, so
  // it is refused. `test/setup.ts` sets LBM_HOME.
  if (process.env.NODE_TEST_CONTEXT) {
    throw new Error("Refusing to use the real settings from a test. Run `npm test`, which loads test/setup.ts.");
  }

  const home = os.homedir();
  const base =
    process.platform === "win32"
      ? process.env.APPDATA || path.join(home, "AppData", "Roaming")
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support")
        : process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  const dir = path.join(base, "lightroom-wildlife-manager");
  // Moved over from the tool's first name, once. ("lightroom-file-manager" is
  // the folder-renaming tool's, not an old name of this one.)
  for (const name of ["lightroom-bird-manager"]) {
    const old = path.join(base, name);
    if (fs.existsSync(dir) || !fs.existsSync(old)) continue;
    try {
      fs.renameSync(old, dir);
    } catch {
      return old; // in use; moved next time
    }
  }
  return dir;
}

export interface Settings {
  catalog?: string;
  /** Seconds between two photos that start a new burst. */
  burstGap?: number;
  /** Your iNaturalist username, to read your observations. */
  inatUser?: string;
  /** How exports are saved (see src/core/export.ts). */
  export?: Partial<import("./export.ts").ExportSettings>;
  /** Where keywords go in Lightroom (see keywordRoots in src/core/keywords.ts). */
  keywords?: { animals?: string; places?: string };
  /** The PyTorch build for suggestions, when not picked from the graphics card (see src/core/gpu.ts). */
  gpu?: "nvidia" | "amd" | "apple" | "cpu";
}

function settingsFile(): string {
  return path.join(configDir(), "settings.json");
}

export function loadSettings(): Settings {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(), "utf8")) as Settings;
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

export function saveSettings(settings: Settings): void {
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
}

/** One species per line, offered as suggestions when labelling. */
export function speciesFile(): string {
  return path.join(configDir(), "species.txt");
}

export function loadSpecies(): string[] {
  try {
    return [
      ...new Set(
        fs
          .readFileSync(speciesFile(), "utf8")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith("#")),
      ),
    ].sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

export function labelsFile(): string {
  return path.join(configDir(), "labels.db");
}
