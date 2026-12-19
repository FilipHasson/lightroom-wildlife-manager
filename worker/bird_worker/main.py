"""GPU worker for Lightroom Wildlife Manager.

Reads one job as JSON on stdin and writes JSON lines on stdout:

  {"event": "stage", "stage": "...", "message": "..."}       what it's doing now
  {"event": "progress", "stage": "...", "done": n, "total": m, "rate": per_second}
  {"event": "photo", "key": ..., "bird": {...} | null}      one per photo, after detection
  {"event": "burst", "index": i, "frames": [keys], "top": [{"species", "common", "family", "p"}]}
  {"event": "done", "seconds": s}
  {"event": "error", "message": "..."}

Logs (including download bars) go to stderr. The worker only reads photo files.
A file with no preview inside (a denoised or phone DNG, a Photoshop TIFF) is
decoded once into JPEGs in the app's own folder, at the paths the app gives.

The job:
  {"photos": [{"key", "file", "preview": [start, length] | null, "full": [start, length] | null,
               "fullFile": path?, "decode": {"preview": path, "full": path}?, "rotate": deg}],
   "bursts": [[photo index, ...], ...],
   "framesPerBurst": 3}
"""

from __future__ import annotations

import contextlib
import json
import math
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

BIRD = 16  # COCO label for "bird" in torchvision's detection models
MIN_SCORE = 0.35
# MegaDetector finds any animal; the bird detector only runs on frames it finds nothing in.
MD_ANIMAL = "1"
MD_MIN_SCORE = 0.2
MD_URL = "https://github.com/agentmorris/MegaDetector/releases/download/v5.0/md_v5a.0.1.pt"
MD_BYTES = 281_000_000
# Other animals in a frame (an eagle beside the cormorant) are identified too,
# when MegaDetector is this sure of them, up to this many.
OTHER_MIN_SCORE = 0.5
MAX_OTHERS = 8  # a raft of ducks: several species in one frame
# Only birds in focus: at least this share of the sharpest animal's focus score…
OTHER_MIN_SHARPNESS = 0.35
# …and at least this many preview pixels on their shorter side.
OTHER_MIN_SIDE = 40
# An extra animal is reported when its own crop names it this confidently.
ALSO_MIN_P = 0.5
# Mostly plant, fungus or person: not an animal (the app uses the same line).
NOT_BIRD_P = 0.35


# Events get the real stdout to themselves. Libraries print to stdout too
# (torch hub announces downloads there), so sys.stdout is pointed at stderr.
_events = sys.stdout
sys.stdout = sys.stderr


def emit(event: str, **fields: Any) -> None:
    # allow_nan=False: a NaN must fail loudly here, not become invalid JSON
    # that the app can only drop.
    _events.write(json.dumps({"event": event, **fields}, allow_nan=False) + "\n")
    _events.flush()


class Progress:
    """Emits progress at most four times a second, and always at the end."""

    def __init__(self, stage: str, total: int) -> None:
        self.stage = stage
        self.total = total
        self.done = 0
        self.start = time.perf_counter()
        self.last = 0.0
        emit("progress", stage=stage, done=0, total=total, rate=0)

    def add(self, n: int) -> None:
        self.done += n
        now = time.perf_counter()
        if now - self.last >= 0.25 or self.done >= self.total:
            self.last = now
            elapsed = max(now - self.start, 1e-6)
            emit("progress", stage=self.stage, done=self.done, total=self.total, rate=round(self.done / elapsed, 1))


def read_bytes(file: str, span: list[int]) -> bytes:
    with open(file, "rb") as f:
        f.seek(span[0])
        return f.read(span[1])


# A decoded file's smaller JPEG, for finding the animal and for the grid.
DECODED_PREVIEW_SIDE = 1600


def decode_file(p: dict) -> None:
    """Makes JPEGs for a photo file with none inside, and points `p` at them.

    Denoised DNGs (Topaz Photo, DxO), Lightroom Mobile DNGs and Photoshop TIFFs
    hold only image data. The photo is opened for reading only; the JPEGs go
    where the app said (its own folder), kept as stored: not turned upright,
    as the app turns them, the same as a raw file's own preview.
    """
    import cv2
    import numpy as np

    paths = p.pop("decode")
    if not (Path(paths["preview"]).exists() and Path(paths["full"]).exists()):
        if p["file"].lower().endswith(".dng"):
            import rawpy

            with rawpy.imread(p["file"]) as raw:
                rgb = raw.postprocess(use_camera_wb=True, output_bps=8, user_flip=0)
            img = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
        else:
            img = cv2.imread(p["file"], cv2.IMREAD_UNCHANGED | cv2.IMREAD_IGNORE_ORIENTATION)
            if img is None:
                raise OSError("not an image OpenCV can read")
            if img.dtype == np.uint16:
                img = (img // 257).astype(np.uint8)
            elif img.dtype != np.uint8:  # 32-bit float, 0 to 1
                img = (np.clip(img, 0, 1) * 255).astype(np.uint8)
            if img.ndim == 2:
                img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
            elif img.shape[2] == 4:
                img = cv2.cvtColor(img, cv2.COLOR_BGRA2BGR)
        side = max(img.shape[:2])
        small = img if side <= DECODED_PREVIEW_SIDE else cv2.resize(img, None, fx=DECODED_PREVIEW_SIDE / side, fy=DECODED_PREVIEW_SIDE / side, interpolation=cv2.INTER_AREA)
        Path(paths["full"]).parent.mkdir(parents=True, exist_ok=True)
        for out, pixels in ((paths["full"], img), (paths["preview"], small)):
            ok, jpeg = cv2.imencode(".jpg", pixels, [cv2.IMWRITE_JPEG_QUALITY, 92])
            if not ok:
                raise OSError("couldn't make a JPEG from it")
            # Written whole then moved into place, so a stopped scan leaves no half file.
            part = out + ".part"
            Path(part).write_bytes(jpeg.tobytes())
            Path(part).replace(out)
    p["file"] = paths["preview"]
    p["preview"] = [0, Path(paths["preview"]).stat().st_size]
    p["fullFile"] = paths["full"]
    p["full"] = [0, Path(paths["full"]).stat().st_size]


def preview_bytes(p: dict) -> bytes:
    """The photo's preview JPEG: from inside the file, or decoded first."""
    if p.get("decode"):
        decode_file(p)
    return read_bytes(p["file"], p["preview"])


def full_bytes(p: dict) -> bytes:
    """The photo's full-size JPEG, or its preview when there's nothing bigger."""
    if p.get("decode"):
        decode_file(p)
    if p.get("full"):
        return read_bytes(p.get("fullFile") or p["file"], p["full"])
    return read_bytes(p["file"], p["preview"])


def main() -> None:
    started = time.perf_counter()
    try:
        # One folder per line. The models load once and stay loaded, and the
        # app prepares the next folder while this one runs.
        models = None
        index = 0
        for line in sys.stdin:
            if not line.strip():
                continue
            job = json.loads(line)
            if models is None:
                models = load_models(job)
            if "identify" in job:
                # An area you picked in the viewer: answered on its own, and a
                # failure here doesn't stop the worker.
                try:
                    identify(models, job)
                except Exception as err:  # noqa: BLE001
                    emit("identified", id=job["identify"], error=f"{type(err).__name__}: {err}")
                continue
            emit("part", index=index, folder=job.get("folder"))
            run(models, job)
            emit("partDone", index=index)
            index += 1
        emit("done", seconds=round(time.perf_counter() - started, 1))
    except Exception as err:  # noqa: BLE001 - every failure must reach the UI
        import traceback

        traceback.print_exc()
        emit("error", message=f"{type(err).__name__}: {err}")
        sys.exit(1)


def load_models(job: dict, force_cpu: bool = False) -> dict:
    """The models, on the GPU when there's one PyTorch can use, otherwise the CPU.
    force_cpu: the CPU even with a GPU (for the benchmark)."""
    emit("stage", stage="start", message="Starting the models")
    import torch
    from torchvision.io import decode_jpeg
    from torchvision.models.detection import FasterRCNN_ResNet50_FPN_V2_Weights, fasterrcnn_resnet50_fpn_v2

    # AMD's build (ROCm) answers to "cuda" too, so the same code runs on both.
    amd = torch.version.hip is not None
    # LWM_DEVICE=cpu: the app's CPU setting, on a Mac where the same PyTorch build also has Apple's GPU.
    benchmark = force_cpu
    force_cpu = force_cpu or os.environ.get("LWM_DEVICE") == "cpu"
    cuda = torch.cuda.is_available() and not force_cpu
    # Apple's GPU (Metal), in PyPI's PyTorch for Macs: the app's "apple" build.
    mps = not cuda and not force_cpu and torch.backends.mps.is_available()
    gpu = cuda or mps
    device = torch.device("cuda" if cuda else "mps" if mps else "cpu")
    if cuda:
        print(f"Using {torch.cuda.get_device_name(0)} ({'ROCm ' + torch.version.hip if amd else 'CUDA ' + str(torch.version.cuda)})", file=sys.stderr)
    elif mps:
        print("Using Apple's GPU (Metal)", file=sys.stderr)
    elif not benchmark:
        # No usable GPU (none, an unsupported one, a missing driver) or the CPU
        # chosen in Settings: slow, so the scan says so. Not for the benchmark,
        # which times the CPU on purpose.
        emit("stage", stage="start", message="Using the CPU, which is about 10 to 20 times slower than a supported graphics card")
    if (cuda and amd) or mps:
        # Decoding JPEGs on the GPU uses NVIDIA's nvJPEG, which AMD's build and
        # Apple's GPU don't have: decode on the CPU (the reading threads keep it
        # fed) and move them over.
        decode_jpeg = cpu_decoder(decode_jpeg)
    # Off on purpose: with it on, cuDNN spent 18 s tuning before the first batch
    # and the run was no faster afterwards (32 photos/s either way on a 3080).
    torch.backends.cudnn.benchmark = False

    # ---- models ----
    # An area drawn in the viewer is already found: no detectors needed.
    megadetector = detector = None
    if "identify" not in job:
        emit("stage", stage="models", message="Loading MegaDetector")
        megadetector = load_megadetector(cpu=not gpu)
        emit("stage", stage="models", message="Loading the bird detector")
        with DownloadWatch("the bird detector", [Path(torch.hub.get_dir()) / "checkpoints"], 167_000_000):
            detector = fasterrcnn_resnet50_fpn_v2(weights=FasterRCNN_ResNet50_FPN_V2_Weights.DEFAULT, box_score_thresh=0.2)
        detector.eval().requires_grad_(False).to(device)

    emit("stage", stage="models", message="Loading BioCLIP 2")
    classifier = load_classifier(device)
    # Your own names for species. iNaturalist's names ("Common Loon" for
    # BioCLIP's "Great Northern Diver") come from each folder's region list.
    renamed = classifier.rename(job.get("commonNames") or {})
    if renamed:
        emit("stage", stage="models", message=f"Using your names for {renamed:,} species")
    # Your folder names and labels don't steer the scan: they may be wrong, and
    # the scan is there to check them. Only the region list narrows it.
    # Threads read the next batches from disk while the GPU decodes and runs this one.
    pool = ThreadPoolExecutor(max_workers=8)
    return {"torch": torch, "decode_jpeg": decode_jpeg, "device": device, "detector": detector, "megadetector": megadetector, "classifier": classifier, "pool": pool}


def cpu_decoder(decode_jpeg: Any) -> Any:
    """decode_jpeg(data, device=...) that decodes on the CPU, then moves the image to the device.
    Takes one tensor or a list, like torchvision's."""

    def decode(data: Any, device: Any) -> Any:
        if isinstance(data, list):
            return [decode_jpeg(d).to(device) for d in data]
        return decode_jpeg(data).to(device)

    return decode


def run(models: dict, job: dict) -> None:
    """One folder: find the animal in every frame, then name it in each burst."""
    torch, decode_jpeg, device = models["torch"], models["decode_jpeg"], models["device"]
    detector, classifier, pool = models["detector"], models["classifier"], models["pool"]
    photos: list[dict] = job["photos"]
    bursts: list[list[int]] = job["bursts"]
    per_burst = int(job.get("framesPerBurst", 3))

    # The folder's region: only birds recorded there can be suggested.
    allowed = job.get("allowed")
    if allowed:
        matched = classifier.allow(allowed)
        others = classifier.allow_animals(allowed)
        place = job.get("region") or "the region"
        emit("stage", stage="models", message=f"Limited to {matched:,} birds and {others:,} other animals recorded in {place}")
    else:
        classifier.allowed = None
        classifier.names = list(classifier.base_names)
        classifier.reweight()
        classifier.allow_animals([])

    # ---- detection on every frame ----
    batch = 8
    detections: list[dict | None] = [None] * len(photos)
    undecoded = sum(1 for p in photos if p.get("decode"))
    decoding = f" (decoding {undecoded:,} with no preview inside)" if undecoded else ""
    emit("stage", stage="detect", message=f"Finding the animal in {len(photos):,} photos{decoding}")
    progress = Progress("detect", len(photos))

    def load(i: int) -> tuple[int, bytes | None]:
        p = photos[i]
        try:
            return i, preview_bytes(p)
        except Exception as err:  # an unreadable or undecodable file is left out, not the whole folder
            print(f"Couldn't read {p['file']}: {err}", file=sys.stderr)
            return i, None

    chunks = [list(range(s, min(s + batch, len(photos)))) for s in range(0, len(photos), batch)]
    ahead = 4
    pending = [pool.map(load, chunk) for chunk in chunks[:ahead]]
    for n in range(len(chunks)):
        loaded = list(pending.pop(0))
        if n + ahead < len(chunks):
            pending.append(pool.map(load, chunks[n + ahead]))
        good = [(i, b) for i, b in loaded if b]
        if good:
            images = decode_jpeg([torch.frombuffer(bytearray(b), dtype=torch.uint8) for _, b in good], device=device)
            tensors = [img.float().div_(255) for img in images]
            # MegaDetector first: it finds any animal.
            arrays = [img.permute(1, 2, 0).cpu().numpy() for img in images]
            with contextlib.redirect_stdout(sys.stderr):
                found = models["megadetector"].generate_detections_one_batch(
                    arrays, [str(i) for i, _ in good], detection_threshold=MD_MIN_SCORE
                )
            missed = []
            for (i, _), img, res in zip(good, tensors, found):
                detections[i] = best_animal(img, res)
                if detections[i] is None:
                    missed.append((i, img))
            # The bird detector catches some birds MegaDetector doesn't.
            if missed:
                # Half precision only helps a GPU; on the CPU it's slower.
                with torch.inference_mode(), torch.autocast(device.type, dtype=torch.float16, enabled=device.type == "cuda"):
                    outputs = detector([img for _, img in missed])
                for (i, img), out in zip(missed, outputs):
                    detections[i] = best_bird(img, out)
            del images, arrays
        for i, _ in loaded:
            emit("photo", key=photos[i]["key"], bird=public(detections[i]))
        progress.add(len(loaded))

    # ---- species on the best frames of each burst ----
    picks: list[tuple[int, list[int]]] = []
    for b, members in enumerate(bursts):
        with_bird = sorted((i for i in members if detections[i]), key=lambda i: detections[i]["quality"], reverse=True)
        picks.append((b, with_bird[:per_burst]))

    jobs = [i for _, frames in picks for i in frames]
    emit("stage", stage="species", message=f"Identifying {len(jobs):,} frames from {len(bursts):,} bursts")
    progress = Progress("species", len(jobs))
    probs_by_frame: dict[int, Any] = {}
    # Scores for the other animals in a frame, by frame.
    other_probs: dict[int, list[Any]] = {}

    def load_full(i: int) -> tuple[int, bytes | None]:
        try:
            return i, full_bytes(photos[i])
        except Exception:
            return i, None

    for s in range(0, len(jobs), 16):
        part = jobs[s : s + 16]
        loaded = [(i, b) for i, b in pool.map(load_full, part) if b]
        if loaded:
            images = decode_jpeg([torch.frombuffer(bytearray(b), dtype=torch.uint8) for _, b in loaded], device=device)
            crops, owners = [], []
            for (i, _), img in zip(loaded, images):
                turn = photos[i].get("rotate", 0)
                crops.append(square_crop(img, detections[i]["box"], turn))
                owners.append((i, None))
                for box in detections[i].get("others", []):
                    crops.append(square_crop(img, box, turn))
                    owners.append((i, box))
            del images
            for (i, extra), row in zip(owners, classifier.probabilities(crops)):
                if extra is not None:
                    # Kept with its box and frame, so each "also" can be drawn where it is.
                    other_probs.setdefault(i, []).append((photos[i]["key"], extra, row))
                else:
                    probs_by_frame[i] = row
        progress.add(len(part))

    for b, frames in picks:
        rows = [probs_by_frame[i] for i in frames if i in probs_by_frame and bool(torch.isfinite(probs_by_frame[i]).all())]
        if len(rows) < len([i for i in frames if i in probs_by_frame]):
            print(f"Burst {b}: left out frames whose scores weren't numbers", file=sys.stderr)
        if not rows:
            emit("burst", index=b, frames=[photos[i]["key"] for i in frames], top=[], notBird=None)
            continue
        mean = torch.stack(rows).mean(0)
        top = classifier.top(mean, 5)
        emit(
            "burst",
            index=b,
            frames=[photos[i]["key"] for i in frames],
            top=top,
            notBird=classifier.not_bird(mean),
            also=also_in(classifier, [o for i in frames for o in other_probs.get(i, [])], top[0]["species"] if top else None),
        )


def identify(models: dict, job: dict) -> None:
    """Names what's in a box you drew on a photo: cropped from the full-size JPEG,
    so a small subject keeps every pixel the camera gave it."""
    import torch

    torch_, decode_jpeg, device, classifier = models["torch"], models["decode_jpeg"], models["device"], models["classifier"]
    allowed = job.get("allowed")
    # Applying a region's list takes seconds; the next area is usually in the same region.
    key = (job.get("region"), len(allowed or []))
    if getattr(classifier, "region_key", None) != key:
        if allowed:
            classifier.allow(allowed)
            classifier.allow_animals(allowed)
        else:
            classifier.allowed = None
            classifier.names = list(classifier.base_names)
            classifier.reweight()
            classifier.allow_animals([])
        classifier.region_key = key
    p = job["photo"]
    raw = full_bytes(p)
    img = decode_jpeg(torch_.frombuffer(bytearray(raw), dtype=torch_.uint8), device=device)
    _, h, w = img.shape
    x0, y0, x1, y1 = job["box"]
    crop = square_crop(img, [x0, y0, x1, y1], p.get("rotate", 0))
    row = classifier.probabilities([crop])[0]
    if not bool(torch.isfinite(row).all()):
        raise RuntimeError("The scores for that area weren't numbers; try a slightly different box.")
    not_bird = classifier.not_bird(row)
    emit(
        "identified",
        id=job["identify"],
        top=classifier.top(row, 5),
        notBird=not_bird,
        # Something that isn't on the lists (a spider, a moth): named from every animal BioCLIP knows.
        anyAnimal=classifier.any_animal(crop) if not_bird["p"] >= NOT_BIRD_P and not_bird["name"] not in ("Plant", "Fungus", "Person") else [],
        pixels=[round((x1 - x0) * w), round((y1 - y0) * h)],
    )


def also_in(classifier: Classifier, crops: list, main: str | None) -> list[dict]:
    """Other species in the burst, from the other animals' crops ((frame, box, scores)):
    the best score each species got, and every box (by frame) it was named in."""
    import torch

    best: dict[str, dict] = {}
    where: dict[str, list[dict]] = {}
    for frame, box, row in crops:
        if not bool(torch.isfinite(row).all()) or classifier.not_bird(row)["p"] >= NOT_BIRD_P:
            continue
        guess = classifier.top(row, 1)
        if not guess or guess[0]["p"] < ALSO_MIN_P or guess[0]["species"] == main:
            continue
        g = guess[0]
        where.setdefault(g["species"], []).append({"frame": frame, "box": [round(float(v), 4) for v in box]})
        if g["species"] not in best or g["p"] > best[g["species"]]["p"]:
            best[g["species"]] = g
    found = sorted(best.values(), key=lambda g: g["p"], reverse=True)[:8]
    return [{**g, "where": where[g["species"]]} for g in found]


def best_animal(img: Any, res: dict) -> dict | None:
    """MegaDetector's most confident animal box ([x, y, w, h] as fractions of the image)."""
    if res.get("failure"):
        print(f"MegaDetector couldn't read frame {res.get('file')}: {res['failure']}", file=sys.stderr)
        return None
    animals = [d for d in res.get("detections") or [] if d["category"] == MD_ANIMAL and d["conf"] >= MD_MIN_SCORE]
    if not animals:
        return None
    animals.sort(key=lambda d: d["conf"], reverse=True)
    best = animals[0]
    h, w = img.shape[1], img.shape[2]
    x, y, bw, bh = best["bbox"]
    found = describe(img, [x * w, y * h, (x + bw) * w, (y + bh) * h], float(best["conf"]), len(animals), "animal")
    # Other animals clearly apart from the main one, for "also in this burst":
    # sharp and big enough to identify, so out-of-focus birds are left out.
    candidates = []
    for d in animals[1:]:
        if d["conf"] < OTHER_MIN_SCORE:
            break
        ox, oy, ow, oh = d["bbox"]
        if min(ow * w, oh * h) < OTHER_MIN_SIDE:
            continue
        region = img[:, int(oy * h) : int((oy + oh) * h) + 1, int(ox * w) : int((ox + ow) * w) + 1]
        candidates.append((d, sharpness(region)))
    focus = max([found["sharpness"]] + [sh for _, sh in candidates])
    others: list[list[float]] = []
    kept = [best["bbox"]]
    for d, sh in candidates:
        if len(others) >= MAX_OTHERS:
            break
        if sh < focus * OTHER_MIN_SHARPNESS:
            continue
        if all(overlap(d["bbox"], k) < 0.3 for k in kept):
            ox, oy, ow, oh = d["bbox"]
            others.append([ox, oy, ox + ow, oy + oh])
            kept.append(d["bbox"])
    if others:
        found["others"] = others
    return found


def overlap(a: list[float], b: list[float]) -> float:
    """Intersection over union of two [x, y, w, h] boxes."""
    ix = max(0.0, min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = a[2] * a[3] + b[2] * b[3] - inter
    return inter / union if union > 0 else 0.0


def best_bird(img: Any, out: dict) -> dict | None:
    """The bird detector's most confident bird box."""
    import torch

    keep = (out["labels"] == BIRD) & (out["scores"] >= MIN_SCORE)
    if not bool(keep.any()):
        return None
    scores = out["scores"][keep]
    boxes = out["boxes"][keep]
    j = int(torch.argmax(scores))
    return describe(img, [float(v) for v in boxes[j]], float(scores[j]), int(keep.sum()), "bird")


def describe(img: Any, box: list[float], score: float, count: int, found_by: str) -> dict:
    """A detection with a sharpness score for picking frames. `box` is in pixels."""
    h, w = img.shape[1], img.shape[2]
    x0, y0, x1, y1 = box
    area = max(1.0, (x1 - x0) * (y1 - y0)) / (w * h)
    sharp = sharpness(img[:, int(y0) : int(y1) + 1, int(x0) : int(x1) + 1])
    return {
        "box": [x0 / w, y0 / h, x1 / w, y1 / h],
        "score": score,
        "area": area,
        "sharpness": sharp,
        "count": count,
        "by": found_by,
        # Bigger, sharper and more certain animals make better frames to identify.
        "quality": score * math.log1p(area * 1000) * math.log1p(sharp),
    }


def sharpness(region: Any) -> float:
    """Variance of the Laplacian of the grey crop, a standard focus measure."""
    # Plain slicing, not conv2d: every crop is a different size, and cuDNN
    # would re-tune its algorithm for each new shape (it made detection 50x slower).
    if region.shape[1] < 3 or region.shape[2] < 3:
        return 0.0
    g = region[0] * 0.299 + region[1] * 0.587 + region[2] * 0.114
    lap = g[1:-1, :-2] + g[1:-1, 2:] + g[:-2, 1:-1] + g[2:, 1:-1] - 4 * g[1:-1, 1:-1]
    return float(lap.float().var() * 1e4)


def public(d: dict | None) -> dict | None:
    if not d:
        return None

    def tidy(v: Any) -> Any:
        if isinstance(v, list):
            return [tidy(x) for x in v]
        return round(v, 4) if isinstance(v, float) else v

    return {k: tidy(v) for k, v in d.items()}


def square_crop(img: Any, box: list[float], rotate: int) -> Any:
    """A square around the bird with some margin, from whichever JPEG was read, turned upright."""
    import torch

    _, h, w = img.shape
    x0, y0, x1, y1 = box[0] * w, box[1] * h, box[2] * w, box[3] * h
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    side = min(max(max(x1 - x0, y1 - y0) * 1.25, 64), w, h)
    left = int(min(max(cx - side / 2, 0), w - side))
    top = int(min(max(cy - side / 2, 0), h - side))
    out = img[:, top : top + int(side), left : left + int(side)]
    turns = {90: -1, 180: 2, 270: 1}.get(rotate, 0)
    return torch.rot90(out, turns, dims=(1, 2)) if turns else out


# Birds iNaturalist now splits (or has moved to another genus) that BioCLIP 2
# learned under the older name: the region list's scientific name -> the
# model's. Without these, a region list with only the new name rules the bird
# out, and the scan picks a lookalike (a Northern Harrier became a Short-eared
# Owl). Checked against the model's names; add one when a region bird it should
# know never comes up.
OLDER_NAMES = {
    "Circus hudsonius": "Circus cyaneus",  # Northern Harrier, split from Hen Harrier
    "Astur atricapillus": "Accipiter gentilis",  # American Goshawk, split from Northern Goshawk
    "Cistothorus paludicola": "Cistothorus palustris",  # Western Marsh Wren
    "Vireo swainsoni": "Vireo gilvus",  # Western Warbling Vireo
    "Sula brewsteri": "Sula leucogaster",  # Cocos Booby, from Brown Booby
    "Anarhynchus mongolus": "Charadrius mongolus",  # Siberian Sand-Plover
    "Anthus japonicus": "Anthus rubescens",  # Siberian Pipit, from Buff-bellied Pipit
    "Porphyrio poliocephalus": "Porphyrio porphyrio",  # Gray-headed Swamphen
    "Psittacara holochlorus": "Aratinga holochlora",  # Green Parakeet
    "Psittacara wagleri": "Aratinga wagleri",  # Scarlet-fronted Parakeet
    "Psittacara finschi": "Aratinga finschi",  # Crimson-fronted Parakeet
    "Trogon ambiguus": "Trogon elegans",  # Coppery-tailed Trogon
    "Cinnyris ornatus": "Cinnyris jugularis",  # Ornate Sunbird, from Olive-backed
    "Butorides atricapilla": "Butorides striata",  # Little Heron, from Striated
    "Ardea intermedia": "Egretta intermedia",  # Medium (Intermediate) Egret
    "Mixornis gularis": "Macronus gularis",  # Pin-striped Tit-Babbler
    "Terpsiphone affinis": "Terpsiphone paradisi",  # Blyth's Paradise-Flycatcher
    "Terpsiphone incei": "Terpsiphone paradisi",  # Amur Paradise-Flycatcher
    "Taenioptynx brodiei": "Glaucidium brodiei",  # Collared Owlet
    "Larus mongolicus": "Larus vegae",  # Mongolian Gull
    "Chelidorhynx hypoxanthus": "Chelidorhynx hypoxantha",  # Yellow-bellied Fairy-Fantail
    "Botaurus eurhythmus": "Ixobrychus eurhythmus",  # Schrenck's Bittern
    "Colaptes mexicanoides": "Colaptes auratus",  # Guatemalan Flicker
    "Contopus bogotensis": "Contopus cinereus",  # Northern Tropical Pewee
    "Basileuterus delattrii": "Basileuterus rufifrons",  # Chestnut-capped Warbler
    "Xenops mexicanus": "Xenops minutus",  # Northern Plain-Xenops
}


def with_older_names(allowed: list[dict]) -> list[dict]:
    """The region list, plus each split bird again under the model's older name, carrying the list's common name.

    Skipped when the older name is on the list itself (both are there: the model
    can't tell them apart, so the bird keeps its own name), and only the first
    of two birds split from one name takes it.
    """
    listed = {normalise(a.get("species", "")) for a in allowed}
    out = list(allowed)
    taken: set[str] = set()
    for a in allowed:
        older = OLDER_NAMES.get(a.get("species", ""))
        if not older or normalise(older) in listed or older in taken:
            continue
        taken.add(older)
        out.append({**a, "species": older})
    return out


class Classifier:
    """BioCLIP 2 against every bird species, plus "decoys": other animals and plants.

    The text matrix holds the birds first, then the decoys. Softmax runs over
    all of them, so a crop of an alligator puts its weight on Crocodylia
    rather than on whichever bird looks least unlike it.
    """

    def __init__(self, model: Any, txt: Any, names: list, decoy_txt: Any, decoy_names: list, device: Any, animals: dict | None = None) -> None:
        import torch

        self.model = model
        self.device = device
        self.birds = len(names)
        # BioCLIP's names, plus yours; a folder's region list renames on top (allow()).
        self.base_names = list(names)
        self.mine: dict = {}
        self.others_weight = 0.1
        self.base_txt = torch.cat([txt, decoy_txt], dim=1)
        self.txt = self.base_txt
        # Every other animal species BioCLIP knows (CPU, half precision), so a
        # region's mammals, reptiles, insects… can be scored at species level.
        self.animals = animals
        self.animal_index = {f"{t[-2]} {t[-1]}".lower(): i for i, (t, _) in enumerate(animals["names"])} if animals else {}
        self.region_names: list = []  # (taxa, common, group) for the region's non-bird animals
        self.region_weights = None
        self.haystack = ""
        # Decoys of groups a region list covers stay in the softmax (all ~6,000
        # mammals together are what outweigh plants and fungi for a moose), but
        # their weight counts as "an animal the region list names", not "not a bird".
        self.decoy_classes = [taxa[2] if len(taxa) > 2 and taxa[0] == "Animalia" else None for taxa, _ in decoy_names]
        self.covered = None  # bool per decoy: its group is named from the region list
        self.names = names
        self.decoy_names = decoy_names
        # Non-birds are named at a coarse level ("Crocodilian", "Squirrel"):
        # each decoy belongs to one such label, and a label's score is the sum
        # of its members', which holds up far better than one species' score.
        labels = [coarse_label(taxa, name) for taxa, name in decoy_names]
        self.coarse = sorted(set(labels))
        position = {label: i for i, label in enumerate(self.coarse)}
        self.coarse_index = torch.tensor([position[label] for label in labels], device=device)
        self.weights = None  # always None now: your folder names and labels don't weight the scan
        self.allowed = None  # allow(): 1 for birds recorded in the region, else 0
        self.scale = model.logit_scale.detach().exp().float()
        self.mean = torch.tensor([0.48145466, 0.4578275, 0.40821073], device=device).view(1, 3, 1, 1)
        self.std = torch.tensor([0.26862954, 0.26130258, 0.27577711], device=device).view(1, 3, 1, 1)

    def probabilities(self, crops: list) -> Any:
        import torch
        import torch.nn.functional as F

        batch = torch.cat(
            [F.interpolate(c[None].float().div(255), size=(224, 224), mode="bilinear", antialias=True) for c in crops]
        )
        batch = (batch - self.mean) / self.std
        # Full precision on purpose: in half precision some batches came out as
        # NaN, which silently lost whole bursts. This step is a few hundred
        # frames a day, so the speed doesn't matter.
        def scores(feats: Any) -> Any:
            return F.softmax(self.scale * feats @ self.txt, dim=1)

        with torch.inference_mode():
            feats = F.normalize(self.model.encode_image(batch).float(), dim=-1)
            probs = scores(feats)
            bad = ~torch.isfinite(probs).all(dim=1)
            for i in bad.nonzero().flatten().tolist():
                # Retry the frame on its own before giving up on it.
                alone = F.normalize(self.model.encode_image(batch[i : i + 1]).float(), dim=-1)
                probs[i] = scores(alone)[0]
            return probs

    def any_animal(self, crop: Any, k: int = 5) -> list[dict]:
        """The best of every non-bird animal species BioCLIP knows (about 324,000),
        for an area whose subject isn't on the region's lists: a spider, a moth."""
        import torch
        import torch.nn.functional as F

        if not self.animals:
            return []
        batch = F.interpolate(crop[None].float().div(255), size=(224, 224), mode="bilinear", antialias=True)
        batch = (batch - self.mean) / self.std
        with torch.inference_mode():
            feats = F.normalize(self.model.encode_image(batch).float(), dim=-1)[0]
            txt = self.animals["txt"]
            logits = torch.empty((txt.shape[0],), device=feats.device)
            step = 50_000  # a slice at a time onto the GPU: the whole list is about 500 MB
            for i in range(0, txt.shape[0], step):
                logits[i : i + step] = txt[i : i + step].to(feats.device).float() @ feats
            probs = F.softmax(self.scale * logits, dim=0)
            values, indices = probs.topk(k)
        out = []
        for p, i in zip(values.tolist(), indices.tolist()):
            taxa, common = self.animals["names"][i]
            species = f"{taxa[-2]} {taxa[-1]}"
            out.append({
                "species": species,
                "common": self.mine.get(species) or common or "",
                "family": taxa[4] if len(taxa) > 4 else "",
                "group": CLASS_GROUP.get(taxa[2], "fish" if taxa[1] == "Chordata" else "") if len(taxa) > 2 else "",
                "p": round(p, 4),
            })
        return out

    def rename(self, common_names: dict) -> int:
        """Your own names, by scientific name ("Ursus arctos" → "Grizzly Bear"). They win over
        every list. Returns how many changed."""
        self.mine = dict(common_names)
        changed = 0
        for i, (taxa, common) in enumerate(self.base_names):
            if len(taxa) < 2:
                continue
            better = self.mine.get(f"{taxa[-2]} {taxa[-1]}")
            if better and better != common:
                self.base_names[i] = (taxa, better)
                changed += 1
        self.names = list(self.base_names)
        return changed

    def reweight(self) -> int:
        """Weights from `haystack`, which is empty: nothing is favoured (kept so the region
        code stays the same if a trusted source of names is ever added)."""
        import torch

        haystack, others = self.haystack, self.others_weight
        weights = torch.full((self.birds,), others, device=self.txt.device)
        found = 0
        for i, (_, common) in enumerate(self.names):
            name = normalise(common or "")
            if len(name) >= 4 and re.search(rf"(?:^|\s){re.escape(name)}(?:\s|$)", haystack):
                weights[i] = 1.0
                found += 1
        self.weights = weights if found else None
        return found

    def allow_animals(self, allowed: list[dict]) -> int:
        """The region's other animals ({"species", "common", "group"}) join the
        birds as species-level candidates, and the coarse decoys for those
        groups step aside. Returns how many were found in BioCLIP's list."""
        import torch

        self.txt, self.region_names, self.region_weights, self.covered = self.base_txt, [], None, None
        if not self.animals:
            return 0
        cols, names = [], []
        for a in allowed:
            if a.get("group") in (None, "bird"):
                continue
            i = self.animal_index.get(normalise(a.get("species", "")))
            if i is None:
                continue
            taxa, common = self.animals["names"][i]
            cols.append(i)
            names.append((taxa, self.mine.get(f"{taxa[-2]} {taxa[-1]}") or a.get("common") or common or "", a["group"]))
        if not cols:
            return 0
        region = self.animals["txt"][cols].to(self.device).float().T
        self.txt = torch.cat([self.base_txt, region], dim=1)
        self.region_names = names
        covered: set = set()
        for g in {g for _, _, g in names}:
            covered |= COVERED_CLASSES.get(g, set())
        self.covered = torch.tensor([c in covered for c in self.decoy_classes], device=self.device)
        if self.haystack:
            w = [1.0 if len(normalise(c)) >= 4 and re.search(rf"(?:^|\s){re.escape(normalise(c))}(?:\s|$)", self.haystack) else 0.1 for _, c, _ in names]
            self.region_weights = torch.tensor(w, device=self.device) if any(x == 1.0 for x in w) or self.weights is not None else None
        return len(cols)

    def allow(self, allowed: list[dict]) -> int:
        """Only birds in `allowed` ({"species": scientific, "common": name}) can be suggested.

        Matched on the scientific name first, then on the common name, since the
        two taxonomies split and lump a few species differently.
        """
        import torch

        allowed = with_older_names(allowed)
        # Names from this region's list only: BioCLIP's taxonomy predates some
        # splits, so one scientific name can mean different birds in different
        # lists (Setophaga petechia is "Mangrove Yellow Warbler" in Florida).
        listed = {normalise(a.get("species", "")): a.get("common") for a in allowed if a.get("common")}
        self.names = list(self.base_names)
        for i, (taxa, _) in enumerate(self.names):
            key = f"{taxa[-2]} {taxa[-1]}"
            better = listed.get(normalise(key))
            if better and key not in self.mine:
                self.names[i] = (taxa, better)
        self.reweight()
        sci = {normalise(a.get("species", "")) for a in allowed}
        common = {normalise(a.get("common", "")) for a in allowed if a.get("common")}
        mask = torch.zeros((self.birds,), device=self.txt.device)
        for i, (taxa, name) in enumerate(self.names):
            if normalise(f"{taxa[-2]} {taxa[-1]}") in sci or (name and normalise(name) in common):
                mask[i] = 1.0
        found = int(mask.sum())
        self.allowed = mask if found else None
        return found

    def not_bird(self, probs: Any) -> dict:
        """How much of the probability went to non-birds, and what they most likely are.

        `name` is a coarse label ("Crocodilian", "Squirrel", "Butterfly or moth");
        `share` is how much of the non-bird probability it holds.
        """
        import torch

        decoys = probs[self.birds : self.base_txt.shape[1]]
        if self.covered is not None:
            decoys = decoys.masked_fill(self.covered, 0.0)
        p = float(decoys.sum())
        sums = torch.zeros((len(self.coarse),), device=decoys.device).index_add_(0, self.coarse_index, decoys)
        j = int(sums.argmax())
        out = {
            "p": round(p, 4),
            "name": self.coarse[j],
            "share": round(float(sums[j]) / p, 4) if p > 0 else 0.0,
            "group": self.coarse[j].lower(),
        }
        # A label that is one species ("Eastern racer") carries its scientific
        # name, so the app can match it to iNaturalist's name for it.
        members = self.coarse_index == j
        if int(members.sum()) == 1:
            taxa = self.decoy_names[int(members.nonzero()[0])][0]
            if len(taxa) >= 7:
                out["species"] = f"{taxa[-2]} {taxa[-1]}"
        return out

    def top(self, probs: Any, k: int) -> list[dict]:
        """The best species among the birds and the region's other animals."""
        import torch

        birds = probs[: self.birds]
        if self.weights is not None:
            birds = birds * self.weights
        if self.allowed is not None:
            birds = birds * self.allowed
        parts = [birds]
        if self.region_names:
            others = probs[self.base_txt.shape[1] :]
            if self.region_weights is not None:
                others = others * self.region_weights
            elif self.weights is not None:
                others = others * 0.1  # birds are weighted 0.1 unless favoured; keep the scale even
            parts.append(others)
        scores = torch.cat(parts)
        total = float(scores.sum())
        if total <= 0:
            return []
        scores = scores / total
        values, indices = scores.topk(min(k, scores.numel()))
        out = []
        for p, i in zip(values.tolist(), indices.tolist()):
            if p <= 0:
                break
            if i < self.birds:
                sci, common = self.names[i]
                group = "bird"
            else:
                sci, common, group = self.region_names[i - self.birds]
            out.append({
                "species": f"{sci[-2]} {sci[-1]}",
                "common": common or "",
                "family": sci[4] if len(sci) > 4 else "",
                "group": group,
                "p": round(p, 4),
            })
        return out


SNAKE_FAMILIES = {
    "Acrochordidae", "Aniliidae", "Anomalepididae", "Anomochilidae", "Atractaspididae", "Boidae", "Bolyeriidae",
    "Calamariidae", "Candoiidae", "Charinidae", "Colubridae", "Cyclocoridae", "Cylindrophiidae", "Dipsadidae",
    "Elapidae", "Elapoididae", "Erycidae", "Gerrhopilidae", "Grayiidae", "Homalopsidae", "Lamprophiidae",
    "Leptotyphlopidae", "Loxocemidae", "Natricidae", "Pareidae", "Pareatidae", "Prosymnidae", "Psammophiidae",
    "Pseudaspididae", "Pseudoxyrhophiidae", "Pythonidae", "Sanziniidae", "Sibynophiidae", "Tropidophiidae",
    "Typhlopidae", "Ungaliophiidae", "Uropeltidae", "Viperidae", "Xenodermidae", "Xenopeltidae", "Xenotyphlopidae",
}
MAMMAL_FAMILIES = {
    "Sciuridae": "Squirrel", "Castoridae": "Beaver", "Erethizontidae": "Porcupine", "Leporidae": "Rabbit or hare",
    "Cervidae": "Deer", "Bovidae": "Bovid", "Suidae": "Pig", "Equidae": "Horse", "Ursidae": "Bear",
    "Canidae": "Canid", "Felidae": "Cat", "Mustelidae": "Mustelid", "Procyonidae": "Raccoon", "Mephitidae": "Skunk",
    "Otariidae": "Sea lion", "Phocidae": "Seal", "Odobenidae": "Walrus", "Delphinidae": "Dolphin",
    "Phocoenidae": "Porpoise", "Balaenopteridae": "Whale", "Eschrichtiidae": "Whale", "Balaenidae": "Whale",
    "Physeteridae": "Whale", "Didelphidae": "Opossum", "Cercopithecidae": "Monkey", "Atelidae": "Monkey",
    "Cebidae": "Monkey", "Pitheciidae": "Monkey", "Aotidae": "Monkey", "Hylobatidae": "Ape", "Macropodidae": "Kangaroo",
    "Ailuridae": "Red panda", "Herpestidae": "Mongoose", "Viverridae": "Civet", "Elephantidae": "Elephant",
    "Giraffidae": "Giraffe", "Rhinocerotidae": "Rhinoceros", "Hippopotamidae": "Hippopotamus", "Camelidae": "Camel",
    "Talpidae": "Mole", "Soricidae": "Shrew", "Erinaceidae": "Hedgehog", "Dasypodidae": "Armadillo",
}
MAMMAL_ORDERS = {
    "Rodentia": "Rodent", "Carnivora": "Carnivore", "Artiodactyla": "Hoofed mammal", "Perissodactyla": "Hoofed mammal",
    "Primates": "Primate", "Chiroptera": "Bat", "Lagomorpha": "Rabbit or hare", "Cetacea": "Whale",
    "Eulipotyphla": "Shrew or mole", "Didelphimorphia": "Opossum", "Diprotodontia": "Marsupial",
}
INSECT_ORDERS = {
    "Lepidoptera": "Butterfly or moth", "Odonata": "Dragonfly or damselfly", "Hymenoptera": "Bee, wasp or ant",
    "Coleoptera": "Beetle", "Diptera": "Fly", "Hemiptera": "True bug", "Orthoptera": "Grasshopper or cricket",
    "Mantodea": "Mantis", "Ephemeroptera": "Mayfly", "Blattodea": "Cockroach or termite",
}


def coarse_label(taxa: Any, common: str) -> str:
    """What a non-bird is called: the level a photo usually settles, not the species."""
    kingdom, phylum, cls, order, family, genus = (list(taxa) + [""] * 7)[:6]
    if genus == "Homo":
        return "Person"
    if kingdom == "Plantae":
        return "Plant"
    if kingdom == "Fungi":
        return "Fungus"
    if cls == "Crocodylia":
        return "Crocodilian"
    if cls == "Testudines":
        return "Turtle"
    if cls == "Squamata":
        return "Snake" if family in SNAKE_FAMILIES else "Lizard"
    if cls == "Amphibia":
        return {"Anura": "Frog or toad", "Caudata": "Salamander"}.get(order, "Amphibian")
    if cls == "Mammalia":
        if family == "Hominidae":
            return "Ape"
        return MAMMAL_FAMILIES.get(family) or MAMMAL_ORDERS.get(order, "Mammal")
    if cls == "Insecta":
        return INSECT_ORDERS.get(order, "Insect")
    if cls == "Arachnida":
        return "Spider" if order == "Araneae" else "Arachnid"
    group = decoy_group(taxa)
    return group[0].upper() + group[1:]


def decoy_group(taxa: Any) -> str:
    """A plain word for what a decoy is: "mammal", "reptile", "insect", "plant"..."""
    if isinstance(taxa, str):
        return taxa
    kingdom, phylum, cls, order = (list(taxa) + ["", "", "", ""])[:4]
    if kingdom == "Plantae":
        return "plant"
    if kingdom == "Fungi":
        return "fungus"
    return {
        "Mammalia": "mammal",
        "Squamata": "reptile",
        "Testudines": "turtle",
        "Crocodylia": "crocodilian",
        "Amphibia": "amphibian",
        "Insecta": "insect",
        "Arachnida": "spider",
        "Malacostraca": "crustacean",
        "Gastropoda": "snail",
        "Bivalvia": "clam",
        "Elasmobranchii": "fish",
        "Actinopterygii": "fish",
    }.get(cls, "fish" if phylum == "Chordata" and not cls else "animal")


def normalise(text: str) -> str:
    """Lower case, words only: "12-11-2025-Red-tailed_Hawk" and "Red-tailed Hawk" both contain "red tailed hawk"."""
    text = text.lower().replace("grey", "gray").replace("'", "")
    return re.sub(r"[^a-z]+", " ", text).strip()


def cache_dir() -> Path:
    """Where the worker keeps what it derives from the downloads (not the downloads themselves)."""
    import os

    base = os.environ.get("LOCALAPPDATA") or str(Path.home() / ".cache")
    root = Path(base) / "lightroom-wildlife-manager"
    # Moved over from the tool's earlier names, once.
    for name in ("lightroom-bird-manager",):
        old = Path(base) / name
        if root.exists() or not old.exists():
            continue
        try:
            old.rename(root)
        except OSError:
            root = old
            break
    path = root / "models"
    path.mkdir(parents=True, exist_ok=True)
    return path


class DownloadWatch:
    """Reports download progress by watching the Hugging Face and torch caches grow.

    The libraries' own progress bars don't show when output isn't a terminal,
    so this polls the cache folders and emits progress events instead.
    """

    def __init__(self, label: str, folders: list[Path], expected_bytes: int) -> None:
        import threading

        self.label = label
        self.folders = folders
        self.expected = expected_bytes
        self.start = self.size()
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self.watch, daemon=True)
        self.thread.start()

    def size(self) -> int:
        total = 0
        for folder in self.folders:
            if folder.is_file():
                total += folder.stat().st_size
            elif folder.exists():
                for f in folder.rglob("*"):
                    try:
                        if f.is_file():
                            total += f.stat().st_size
                    except OSError:
                        pass
        return total

    def watch(self) -> None:
        began = time.perf_counter()
        announced = False
        while not self.stop_event.wait(1.0):
            got = self.size() - self.start
            if got < 1_000_000:
                continue
            if not announced:
                emit("stage", stage="download", message=f"Downloading {self.label} (first run only)")
                announced = True
            rate = got / max(time.perf_counter() - began, 1e-6)
            emit(
                "progress",
                stage="download",
                done=round(got / 1e6),
                total=round(max(self.expected, got) / 1e6),
                unit="MB",
                rate=round(rate / 1e6, 1),
            )

    def __enter__(self) -> "DownloadWatch":
        return self

    def __exit__(self, *_: Any) -> None:
        self.stop_event.set()
        self.thread.join()


def hf_cache() -> Path:
    import os

    return Path(os.environ.get("HF_HOME") or Path.home() / ".cache" / "huggingface") / "hub"


# Kept whole, species by species: what a bird photographer meets most.
# The decoy classes a region list replaces with real species (Tree of Life class names).
COVERED_CLASSES = {
    "mammal": {"Mammalia"},
    "reptile": {"Squamata", "Testudines", "Crocodylia", "Sphenodontia"},
    "amphibian": {"Amphibia"},
    "insect": {"Insecta"},
    "arachnid": {"Arachnida"},
    "fish": {""},  # ray-finned fish have no class name in the Tree of Life list
}

# Classes whose species can be suggested when a region's list includes them.
ANIMAL_CLASSES = {c for cs in COVERED_CLASSES.values() for c in cs} | {"Insecta", "Arachnida"}

DECOY_SPECIES_CLASSES = {"Mammalia", "Squamata", "Testudines", "Crocodylia", "Sphenodontia", "Amphibia"}
# Too many species to keep: one averaged entry per family instead.
DECOY_FAMILY_KINGDOMS = {"Plantae", "Fungi"}
DECOY_FAMILY_CLASSES = {"Insecta", "Arachnida", "Malacostraca", "Gastropoda", "Bivalvia", "Elasmobranchii", "Actinopterygii", ""}


def build_cache(all_txt: Any, all_names: list) -> dict:
    """Birds, and decoys: other species whole, or as family averages."""
    import torch
    import torch.nn.functional as F

    birds = [i for i, n in enumerate(all_names) if len(n[0]) > 2 and n[0][2] == "Aves"]
    species = []
    families: dict[tuple, list[int]] = {}
    for i, (taxa, _) in enumerate(all_names):
        kingdom, phylum, cls = taxa[0], taxa[1], taxa[2]
        if cls == "Aves":
            continue
        if kingdom == "Animalia" and phylum == "Chordata" and cls in DECOY_SPECIES_CLASSES:
            species.append(i)
        elif kingdom in DECOY_FAMILY_KINGDOMS or (
            kingdom == "Animalia" and cls in DECOY_FAMILY_CLASSES and (cls or phylum == "Chordata")
        ):
            key = tuple(taxa[:5]) if taxa[4] else tuple(taxa[:4])
            families.setdefault(key, []).append(i)

    decoy_txt = [all_txt[:, species]]
    decoy_names = [all_names[i] for i in species]
    fam_vectors = []
    for key, members in families.items():
        fam_vectors.append(F.normalize(all_txt[:, members].float().mean(dim=1), dim=0))
        decoy_names.append([list(key), key[-1]])
    if fam_vectors:
        decoy_txt.append(torch.stack(fam_vectors, dim=1).to(all_txt.dtype))
    return {
        "txt": all_txt[:, birds].to(torch.float16).contiguous(),
        "names": [all_names[i] for i in birds],
        "decoy_txt": torch.cat(decoy_txt, dim=1).to(torch.float16).contiguous(),
        "decoy_names": decoy_names,
    }


# The app's animal groups by taxonomic class (fish have no single class).
CLASS_GROUP = {"Mammalia": "mammal", "Reptilia": "reptile", "Amphibia": "amphibian", "Insecta": "insect", "Arachnida": "arachnid"}


def is_listed_animal(taxa: list) -> bool:
    """A non-bird animal of a group region lists cover (mammals, reptiles, amphibians, insects, arachnids, fish)."""
    if len(taxa) < 7 or taxa[0] != "Animalia" or not taxa[5] or not taxa[6]:
        return False
    cls = taxa[2]
    if cls == "":
        return taxa[1] == "Chordata"
    return cls in ANIMAL_CLASSES


def load_animals() -> dict:
    """Every mammal, reptile, amphibian, insect, arachnid and fish species BioCLIP 2
    knows, as rows of text embeddings. Built once from the Tree of Life download
    (about 500 MB on disk), then read from disk as a region needs it."""
    import torch

    cache_file = cache_dir() / "bioclip-2-animals.pt"
    if not cache_file.exists():
        from bioclip.predict import TreeOfLifeClassifier

        tol = TreeOfLifeClassifier.__new__(TreeOfLifeClassifier)
        tol.model_str = "hf-hub:imageomics/bioclip-2"
        emit("stage", stage="models", message="Preparing the other animals' species list (first run only, about a minute)")
        with DownloadWatch(
            "the species list", [hf_cache() / "datasets--imageomics--TreeOfLife-200M"], 2_750_000_000
        ):
            all_txt = tol.get_txt_emb()
            all_names = tol.get_txt_names()
        keep = [i for i, (taxa, _) in enumerate(all_names) if is_listed_animal(taxa)]
        saved = {
            "txt": all_txt[:, keep].T.to(torch.float16).contiguous(),
            "names": [all_names[i] for i in keep],
        }
        del all_txt, all_names
        tmp = cache_file.with_suffix(".tmp")
        torch.save(saved, tmp)
        tmp.replace(cache_file)
    return torch.load(cache_file, map_location="cpu", mmap=True, weights_only=True)


def load_megadetector(cpu: bool = False) -> Any:
    """MegaDetector v5a, downloaded once (about 280 MB) into the worker's cache."""
    import urllib.request

    path = cache_dir() / "md_v5a.0.1.pt"
    if not path.exists():
        tmp = path.with_suffix(".part")
        with DownloadWatch("MegaDetector", [tmp], MD_BYTES):
            urllib.request.urlretrieve(MD_URL, tmp)
        tmp.replace(path)
    from megadetector.detection.run_detector import load_detector

    with contextlib.redirect_stdout(sys.stderr):
        # Left to itself it picks the GPU (or Apple's), whatever the other models use.
        return load_detector(str(path), force_cpu=cpu)


def load_classifier(device: Any) -> Classifier:
    """BioCLIP 2, the 11k bird species, and the non-bird decoys.

    The first run downloads BioCLIP 2 (1.6 GB) and the Tree of Life species
    embeddings (2.7 GB), keeps what it needs, and saves that (about 60 MB) so
    later runs start in seconds.
    """
    import open_clip
    import torch

    model_str = "hf-hub:imageomics/bioclip-2"
    cache_file = cache_dir() / "bioclip-2-birds-and-decoys.pt"

    with DownloadWatch("BioCLIP 2", [hf_cache() / "models--imageomics--bioclip-2"], 1_650_000_000):
        model, _ = open_clip.create_model_from_pretrained(model_str, device=device)
    model = model.eval().requires_grad_(False)

    if cache_file.exists():
        saved = torch.load(cache_file, map_location="cpu")
    else:
        from bioclip.predict import TreeOfLifeClassifier

        # pybioclip knows where the precomputed Tree of Life embeddings live.
        # Its constructor would load a second copy of the model, so only the
        # embedding helpers are borrowed.
        tol = TreeOfLifeClassifier.__new__(TreeOfLifeClassifier)
        tol.model_str = model_str
        emit("stage", stage="models", message="Preparing the species lists (first run only, about a minute)")
        with DownloadWatch(
            "the species list", [hf_cache() / "datasets--imageomics--TreeOfLife-200M"], 2_750_000_000
        ):
            all_txt = tol.get_txt_emb()
            all_names = tol.get_txt_names()
        saved = build_cache(all_txt, all_names)
        del all_txt, all_names
        tmp = cache_file.with_suffix(".tmp")
        torch.save(saved, tmp)
        tmp.replace(cache_file)
        old = cache_dir() / "bioclip-2-aves.pt"
        old.unlink(missing_ok=True)

    names, decoy_names = saved["names"], saved["decoy_names"]
    emit(
        "stage",
        stage="models",
        message=f"BioCLIP 2 ready: {len(names):,} bird species and {len(decoy_names):,} other animals and plants",
    )
    animals = load_animals()
    emit("stage", stage="models", message=f"{len(animals['names']):,} other animal species ready for regions that list them")
    return Classifier(
        model,
        saved["txt"].to(device).float(),
        names,
        saved["decoy_txt"].to(device).float(),
        decoy_names,
        device,
        animals,
    )


if __name__ == "__main__":
    main()
