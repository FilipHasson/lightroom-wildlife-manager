#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// The flag above silences the notice that `node:sqlite` is experimental. It
// has to be a process flag: the warning fires while the module graph loads.

import { spawn } from "node:child_process";
import path from "node:path";
import { configDir } from "./core/config.ts";
import { startServer } from "./server/server.ts";

const DEFAULT_PORT = 4118;

function parseArgs(argv: string[]): { port: number; open: boolean; help: boolean; catalog?: string } {
  const args: { port: number; open: boolean; help: boolean; catalog?: string } = {
    port: DEFAULT_PORT,
    open: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-open") args.open = false;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--port" || arg === "-p") {
      const value = Number(argv[++i]);
      if (Number.isFinite(value)) args.port = value;
    } else if (arg === "--catalog" || arg === "-c") {
      const value = argv[++i];
      if (value) args.catalog = path.resolve(value);
    }
  }
  return args;
}

function openBrowser(url: string): void {
  const [command, commandArgs] =
    process.platform === "win32"
      ? ["cmd.exe", ["/c", "start", "", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    spawn(command, commandArgs, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {
    // No browser on this box; the URL is printed.
  }
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`Lightroom Wildlife Manager: sort a folder of wildlife photos by species

  Usage: lightroom-wildlife-manager [options]

  Options:
    -c, --catalog <path>  The .lrcat file to work on (otherwise the last one used)
    -p, --port <n>        Port for the local UI (default ${DEFAULT_PORT})
        --no-open         Don't open a browser window
    -h, --help            Show this message

  Settings and labels: ${configDir()}

The catalog and photos are only read, never changed. Lightroom can stay open.`);
  process.exit(0);
}

const server = await startServer({ port: args.port, lookUpNames: true, ...(args.catalog ? { catalog: args.catalog } : {}) });
console.log(`\n  Lightroom Wildlife Manager  ${server.url}\n`);
if (args.open) openBrowser(server.url);

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await server.close().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
