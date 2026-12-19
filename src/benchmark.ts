/**
 * `npm run benchmark`: times a scan of the same 50 photos on this computer's
 * GPU (when it has one suggestions can use) and on its CPU, then prints a
 * report to paste into a GitHub issue, so speeds can be compared across
 * computers. The worker (worker/bird_worker/bench.py) downloads the photos the
 * first time (14 MB). Nothing in your catalog, photos or labels is read or written.
 */
import { spawn } from "node:child_process";
import os from "node:os";
import { graphicsCards, workerGpu } from "./core/gpu.ts";
import { workerCommand } from "./core/suggest.ts";

interface Run {
  device: "gpu" | "cpu";
  name: string;
  load: number;
  photos: number;
  detect: number;
  frames: number;
  species: number;
  scan: number;
}
interface Result {
  info: { photos: number; bursts: number; torch: string; build: string; threads: number };
  runs: Run[];
  error?: string;
}

const ISSUES = "https://github.com/FilipHasson/lightroom-wildlife-manager/issues";
// Libraries announce every step on stderr; these say nothing about progress.
const NOISE = /Final image preprocessing|creation process complete|Loading model|Loaded built-in|HF_TOKEN|Found default weights|Instantiating model|Loading full pretrained|^\s*$/;

const gpu = workerGpu();
const cards = graphicsCards();
console.log(`Benchmark: a scan of 50 sample photos on ${gpu === "cpu" ? "the CPU" : "the GPU, then the CPU"}.`);
console.log("The first run downloads the photos (14 MB), and PyTorch and the models (a few GB) if suggestions haven't run on this computer yet.\n");

const [cmd, args] = workerCommand("bird-bench");
const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
let out = "";
const errLines: string[] = [];
child.stdout.setEncoding("utf8").on("data", (c: string) => (out += c));
let partial = "";
child.stderr.setEncoding("utf8").on("data", (c: string) => {
  partial += c;
  const lines = partial.split(/\r?\n|\r/);
  partial = lines.pop() ?? "";
  for (const line of lines) {
    errLines.push(line);
    if (!NOISE.test(line)) console.log(line);
  }
});
child.on("error", (err) => {
  const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
  console.error(missing ? "Couldn't run uv. Install it (winget install astral-sh.uv), or set LBM_UV to its path." : err.message);
  process.exit(1);
});
child.on("close", (code) => {
  let result: Result | null = null;
  try {
    result = JSON.parse(out.trim().split("\n").pop() ?? "") as Result;
  } catch {
    // reported below
  }
  if (code !== 0 || !result || result.error) {
    console.error(`\nThe benchmark failed: ${result?.error ?? `the worker stopped (exit code ${code}).`}`);
    console.error(errLines.slice(-15).join("\n"));
    process.exit(1);
  }
  console.log("\n" + report(result) + "\n");
  console.log(`To share it, paste everything from "## Benchmark" into a new issue: ${ISSUES}`);
});

function seconds(s: number): string {
  return `${s.toFixed(1)} s`;
}

function per1000(run: Run): string {
  const min = (run.scan / run.photos) * 1000 / 60;
  return min < 1 ? "under a minute" : `about ${Math.round(min)} min`;
}

export function report(r: Result): string {
  const cpus = os.cpus();
  const rows = r.runs.map((run) =>
    [
      run.device === "gpu" ? `GPU (${run.name})` : "CPU",
      seconds(run.load),
      `${seconds(run.detect)} (${(run.photos / run.detect).toFixed(1)} photos/s)`,
      `${seconds(run.species)} (${run.frames} frames)`,
      seconds(run.scan),
      per1000(run),
    ].join(" | "),
  );
  return [
    "## Benchmark",
    "",
    "| | |",
    "| --- | --- |",
    `| System | ${os.version()} (${os.release()}, ${os.arch()}) |`,
    `| Processor | ${cpus[0]?.model.trim() ?? "unknown"}, ${os.availableParallelism()} threads |`,
    `| Memory | ${Math.round(os.totalmem() / 2 ** 30)} GB |`,
    `| Graphics | ${cards.length ? cards.join(", ") : "unknown"} |`,
    `| PyTorch | ${r.info.torch}${gpu === "cpu" ? "" : ` (${r.info.build})`}, ${r.info.threads} CPU threads |`,
    "",
    `${r.info.photos} photos in ${r.info.bursts} bursts:`,
    "",
    "| On | Load models | Find the animal | Name the species | Whole scan | 1,000 photos |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map((row) => `| ${row} |`),
  ].join("\n");
}
