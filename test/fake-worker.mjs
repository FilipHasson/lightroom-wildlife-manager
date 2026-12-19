// Stands in for the Python worker: reads one folder per line, answers like it would.
import readline from "node:readline";
const out = (e) => process.stdout.write(JSON.stringify(e) + "\n");
console.error("fake worker log line");
let index = 0;
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  const job = JSON.parse(line);
  out({ event: "part", index, folder: job.folder });
  out({ event: "stage", stage: "detect", message: `Finding the animal in ${job.photos.length} photos` });
  job.photos.forEach((p, i) => {
    out({ event: "progress", stage: "detect", done: i + 1, total: job.photos.length, rate: 10 });
    // Every photo but the last burst has a bird.
    const last = job.bursts.at(-1);
    out({ event: "photo", key: p.key, bird: last.includes(i) ? null : { box: [0.1, 0.1, 0.3, 0.3], score: 0.9, sharpness: 5, count: 1 } });
  });
  job.bursts.forEach((members, b) => {
    if (b === job.bursts.length - 1) return;
    out({ event: "burst", index: b, frames: [job.photos[members[0]].key], top: [{ species: "Hirundo rustica", common: "barn swallow", family: "Hirundinidae", p: 0.86 }], notBird: { p: 0.01, name: "Fly", share: 0.6, group: "fly" } });
  });
  out({ event: "partDone", index });
  index++;
});
lines.on("close", () => out({ event: "done", seconds: 0.1 }));
