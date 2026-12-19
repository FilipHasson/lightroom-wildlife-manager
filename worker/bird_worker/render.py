"""Writes cropped JPEGs for iNaturalist.

Reads one JSON request per line on stdin and writes one JSON reply per line
on stdout ({"id": ..., "ok": true, ...} or {"id": ..., "error": "..."}).

  {"id", "op": "export", "file", "span", "rotate", "crop", "angle", "shape",
   "out", "longEdge", "quality", "exif"}
      The JPEG at `span` ([start, length]) inside `file` (the finished picture the
      camera stored in its raw), turned upright by `rotate` degrees clockwise,
      straightened, cropped, scaled down to `longEdge` and saved at `out`, which
      must not exist yet. Its colours are left exactly as the camera made them.
      `shape` ([w, h]) comes with a crop measured on the raw by Lightroom: the crop
      is left out when the JPEG isn't that shape (a 16:9 JPEG of a 3:2 raw).

Photo files are only ever opened for reading. Nothing is written except the
file named by `out`, and an existing file is never replaced.
"""

from __future__ import annotations

import json
import math
import sys
from io import BytesIO
from pathlib import Path

import numpy as np

TURNS = {90: 0, 180: 1, 270: 2}  # cv2.ROTATE_90_CLOCKWISE, ROTATE_180, ROTATE_90_COUNTERCLOCKWISE


def read_jpeg(file: str, span: list[int], rotate: int) -> tuple[np.ndarray, bytes | None]:
    """The JPEG at `span` in `file` as upright 8-bit RGB, and its colour profile when it has one."""
    import cv2
    from PIL import Image

    with open(file, "rb") as f:
        f.seek(span[0])
        data = f.read(span[1])
    # Turned by Lightroom's orientation alone, as everywhere in the app: the JPEG's own is ignored.
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
    if img is None:
        raise OSError("the preview in this file can't be read")
    img = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    if rotate in TURNS:
        img = cv2.rotate(img, TURNS[rotate])
    with Image.open(BytesIO(data)) as im:
        profile = im.info.get("icc_profile")
    return img, profile


def crop_transform(w: int, h: int, crop: dict | None, angle: float) -> tuple[np.ndarray, int, int]:
    """A crop of a w × h photo: the 2×3 affine from crop pixels to photo pixels, and the
    crop's size. The crop is of the straightened frame (the photo turned `angle` degrees clockwise
    about its centre, its own size; see src/web/crop.js)."""
    c = crop or {"x": 0, "y": 0, "w": 1, "h": 1}
    x0, y0 = c["x"] * w, c["y"] * h
    cw, ch = max(1, round(c["w"] * w)), max(1, round(c["h"] * h))
    if not angle:
        return np.array([[1, 0, max(0, round(x0))], [0, 1, max(0, round(y0))]], dtype=np.float64), cw, ch
    t = math.radians(angle)
    co, si = math.cos(t), math.sin(t)
    ox, oy = (w - 1) / 2, (h - 1) / 2
    # Crop pixel (u, v) is straightened point q = (x0 + u, y0 + v), which came from photo
    # point O + R(-angle)(q - O), R(-angle) = [[cos, sin], [-sin, cos]] (crop.js toPhoto).
    qx, qy = x0 - ox, y0 - oy
    return np.array([[co, si, ox + co * qx + si * qy], [-si, co, oy - si * qx + co * qy]], dtype=np.float64), cw, ch


def cropped(img: np.ndarray, crop: dict | None, angle: float) -> np.ndarray:
    m, cw, ch = crop_transform(img.shape[1], img.shape[0], crop, angle)
    if not angle:
        x, y = int(m[0, 2]), int(m[1, 2])
        return img[y : y + ch, x : x + cw]
    import cv2

    return cv2.warpAffine(img, m, (cw, ch), flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)


def shrink(img: np.ndarray, side: int) -> np.ndarray:
    import cv2

    h, w = img.shape[:2]
    if max(h, w) <= side:
        return img
    f = side / max(h, w)
    return cv2.resize(img, (max(1, round(w * f)), max(1, round(h * f))), interpolation=cv2.INTER_AREA)


def write_new(out: str, data: bytes) -> None:
    """Writes `out`, which must not exist yet: never replaces a file."""
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    part = Path(out + ".part")
    part.write_bytes(data)
    try:
        if Path(out).exists():
            raise FileExistsError(f"{out} already exists")
        part.rename(out)  # fails rather than replace on Windows
    finally:
        if part.exists():
            part.unlink()


def jpeg_bytes(rgb8: np.ndarray, quality: int, exif: dict | None = None, profile: bytes | None = None) -> bytes:
    from PIL import Image

    img = Image.fromarray(np.ascontiguousarray(rgb8), "RGB")
    kwargs = {"quality": int(quality), "optimize": True}
    if profile:
        kwargs["icc_profile"] = profile
    if exif:
        ex = Image.Exif()
        if exif.get("date"):
            ex.get_ifd(0x8769)[0x9003] = exif["date"]  # DateTimeOriginal "YYYY:MM:DD HH:MM:SS"
            ex[0x0132] = exif["date"]  # DateTime
        if exif.get("lat") is not None and exif.get("lon") is not None:
            gps = ex.get_ifd(0x8825)

            def dms(x: float):
                x = abs(x)
                d = int(x)
                m = int((x - d) * 60)
                s = round(((x - d) * 60 - m) * 60, 4)
                return (float(d), float(m), float(s))

            gps[1] = "N" if exif["lat"] >= 0 else "S"
            gps[2] = dms(exif["lat"])
            gps[3] = "E" if exif["lon"] >= 0 else "W"
            gps[4] = dms(exif["lon"])
        if exif.get("description"):
            ex[0x010E] = exif["description"]
        kwargs["exif"] = ex.tobytes()
    buf = BytesIO()
    img.save(buf, "JPEG", **kwargs)
    return buf.getvalue()


def handle(req: dict) -> dict:
    if req["op"] != "export":
        raise ValueError(f"unknown op {req['op']}")
    img, profile = read_jpeg(req["file"], req["span"], int(req.get("rotate") or 0))
    crop, angle, shape = req.get("crop"), float(req.get("angle") or 0), req.get("shape")
    if shape and abs((img.shape[1] / img.shape[0]) / (shape[0] / shape[1]) - 1) > 0.01:
        crop, angle = None, 0.0
    img = shrink(cropped(img, crop, angle), int(req.get("longEdge", 3840)))
    write_new(req["out"], jpeg_bytes(img, int(req.get("quality", 90)), req.get("exif"), profile))
    return {"w": img.shape[1], "h": img.shape[0]}


def main() -> None:
    out = sys.stdout
    print(json.dumps({"ready": True}), file=out, flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            continue
        try:
            reply = {"id": req.get("id"), "ok": True, **handle(req)}
        except Exception as err:  # reported to the app, which shows it
            reply = {"id": req.get("id"), "error": f"{type(err).__name__}: {err}"}
        print(json.dumps(reply), file=out, flush=True)


if __name__ == "__main__":
    main()
