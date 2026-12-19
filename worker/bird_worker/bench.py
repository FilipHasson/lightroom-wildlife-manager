"""Times a scan on this computer, for `npm run benchmark` (src/benchmark.ts).

Runs the same 50 photos for everyone (10 bursts of 5, from the repository
author's own photos), downloaded the first time it runs (14 MB) into the
worker's cache. The scan uses the worker's own code: on the GPU when PyTorch
can use one, then on the CPU. Progress goes to stderr as plain lines; the
results are one JSON line on stdout. Nothing is saved but the photos.
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import sys
import time
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

from bird_worker import main as worker

PHOTOS_URL = "https://github.com/FilipHasson/lightroom-wildlife-manager/releases/download/benchmark-photos-1/lwm-benchmark-photos-1.zip"
PHOTOS_SHA256 = "bd8990849fe72ddcf04e658af2d4f0bd149c14c3f09b77a076e206e50dd9da19"


def photos_dir() -> Path:
    """The benchmark photos, downloaded and checked once. LWM_BENCH_ZIP: a zip on disk instead."""
    folder = worker.cache_dir() / "benchmark-photos-1"
    if (folder / "photos.json").exists():
        return folder
    local = os.environ.get("LWM_BENCH_ZIP")
    zip_path = Path(local) if local else worker.cache_dir() / "benchmark-photos-1.zip"
    if not local:
        print(f"Downloading the benchmark photos (14 MB) from {PHOTOS_URL}", file=sys.stderr, flush=True)
        shown = [-1]

        def hook(blocks: int, size: int, total: int) -> None:
            pct = min(100, blocks * size * 100 // total) if total > 0 else 0
            if pct // 10 != shown[0]:
                shown[0] = pct // 10
                print(f"  {pct}%", file=sys.stderr, flush=True)

        tmp = zip_path.with_suffix(".part")
        urllib.request.urlretrieve(PHOTOS_URL, tmp, hook)
        tmp.replace(zip_path)
    digest = hashlib.sha256(zip_path.read_bytes()).hexdigest()
    if digest != PHOTOS_SHA256:
        if not local:
            zip_path.unlink()
        raise RuntimeError(f"The benchmark photos aren't the expected ones (sha256 {digest}).")
    tmp_dir = folder.with_name(folder.name + ".part")
    with zipfile.ZipFile(zip_path) as z:
        z.extractall(tmp_dir)
    (tmp_dir / "benchmark-photos").replace(folder)
    tmp_dir.rmdir()
    if not local:
        zip_path.unlink()
    return folder


def make_job(folder: Path) -> dict:
    """A scan job like the app's, over the benchmark photos: the preview is the whole file."""
    manifest = json.loads((folder / "photos.json").read_text(encoding="utf-8"))
    photos: list[dict] = []
    bursts: list[list[int]] = []
    for b in manifest["bursts"]:
        members = []
        for p in b["photos"]:
            file = folder / p["file"]
            members.append(len(photos))
            photos.append({"key": p["file"], "file": str(file), "preview": [0, file.stat().st_size], "full": None, "rotate": p.get("rotate", 0)})
        bursts.append(members)
    return {"folder": "benchmark", "photos": photos, "bursts": bursts, "framesPerBurst": 3, "commonNames": {}, "region": None, "allowed": None}


def run_on(job: dict, force_cpu: bool) -> dict:
    import torch

    where = "CPU" if force_cpu or not gpu_available() else "GPU"
    marks: dict[str, float] = {}
    last = [0.0]
    species_frames = [0]

    def emit(event: str, **f: Any) -> None:
        now = time.perf_counter()
        if event == "stage":
            marks.setdefault(f["stage"], now)
            print(f"  [{where}] {f.get('message', '')}", file=sys.stderr, flush=True)
        elif event == "progress":
            if f["stage"] == "species":
                species_frames[0] = f["total"]
            if not f["total"] or (now - last[0] < 2 and f["done"] < f["total"]):
                return
            last[0] = now
            print(f"  [{where}] {f['stage']}: {f['done']:,} of {f['total']:,} ({f['rate']} a second)", file=sys.stderr, flush=True)

    worker.emit = emit
    started = time.perf_counter()
    models = worker.load_models(job, force_cpu=force_cpu)
    loaded = time.perf_counter()
    worker.run(models, job)
    ended = time.perf_counter()
    kind = models["device"].type
    on_gpu = kind != "cpu"
    result = {
        "device": "gpu" if on_gpu else "cpu",
        "name": torch.cuda.get_device_name(0) if kind == "cuda" else f"{chip()} GPU" if kind == "mps" else chip(),
        "load": round(loaded - started, 1),
        "photos": len(job["photos"]),
        "detect": round(marks["species"] - marks["detect"], 1),
        "frames": species_frames[0],
        "species": round(ended - marks["species"], 1),
        "scan": round(ended - marks["detect"], 1),
    }
    models["pool"].shutdown()
    del models
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    if kind == "mps":
        torch.mps.empty_cache()
    return result


def gpu_available() -> bool:
    """A GPU the worker would use: NVIDIA's or AMD's, or Apple's unless the CPU was chosen."""
    import torch

    if torch.cuda.is_available():
        return True
    return torch.backends.mps.is_available() and os.environ.get("LWM_DEVICE") != "cpu"


def chip() -> str:
    """The processor's name: platform.processor() is only "arm" on a Mac."""
    if sys.platform == "darwin":
        import subprocess

        try:
            return subprocess.run(["sysctl", "-n", "machdep.cpu.brand_string"], capture_output=True, text=True, check=True).stdout.strip() or "CPU"
        except (OSError, subprocess.CalledProcessError):
            pass
    return platform.processor() or "CPU"


def main() -> None:
    try:
        job = make_job(photos_dir())
        import torch

        info = {
            "photos": len(job["photos"]),
            "bursts": len(job["bursts"]),
            "torch": torch.__version__,
            "build": f"ROCm {torch.version.hip}" if torch.version.hip else f"CUDA {torch.version.cuda}" if torch.version.cuda else "Metal" if gpu_available() else "CPU",
            "threads": torch.get_num_threads(),
        }
        runs = []
        if gpu_available():
            print("On the GPU:", file=sys.stderr, flush=True)
            runs.append(run_on(job, force_cpu=False))
        print("On the CPU:", file=sys.stderr, flush=True)
        runs.append(run_on(job, force_cpu=True))
        worker._events.write(json.dumps({"info": info, "runs": runs}) + "\n")
        worker._events.flush()
    except Exception as err:  # noqa: BLE001
        import traceback

        traceback.print_exc()
        worker._events.write(json.dumps({"error": f"{type(err).__name__}: {err}"}) + "\n")
        worker._events.flush()
        sys.exit(1)
