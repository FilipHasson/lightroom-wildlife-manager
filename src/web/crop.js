// Crop geometry for the crop window, after LightCraft's crop tool (github.com/storytold/lightcraft,
// crates/geom/src/crop_drag.rs): the handle decides which edges stay put, a locked ratio decides
// the shape, and the photo decides how far a drag may go. A drag that would leave the photo stops
// at its edge instead of pushing the box around.
//
// Rects here are in pixels, {x0, y0, x1, y1}, in the *straightened frame*: the photo turned
// `angle` degrees clockwise about its centre, on a W × H canvas (the photo's own size). The box
// must lie inside the turned photo. render.py turns and crops the full-size photo the same way.

/** Smallest box side, as a fraction of the photo's shorter side. */
export const MIN_FRACTION = 0.02;
export const MAX_ANGLE = 45;

const rad = (a) => (a * Math.PI) / 180;
export const rect = (x0, y0, x1, y1) => ({ x0, y0, x1, y1 });
const lerp = (a, b, t) => rect(a.x0 + (b.x0 - a.x0) * t, a.y0 + (b.y0 - a.y0) * t, a.x1 + (b.x1 - a.x1) * t, a.y1 + (b.y1 - a.y1) * t);
const shift = (r, dx, dy) => rect(r.x0 + dx, r.y0 + dy, r.x1 + dx, r.y1 + dy);

/** Point (x, y) of the straightened frame, back on the photo. */
export function toPhoto(x, y, angle, W, H) {
  const c = Math.cos(rad(angle));
  const s = Math.sin(rad(angle));
  const dx = x - W / 2;
  const dy = y - H / 2;
  return [W / 2 + dx * c + dy * s, H / 2 - dx * s + dy * c];
}

/** Whether a point of the straightened frame is on the photo. */
export function onPhoto(x, y, angle, W, H) {
  const [px, py] = toPhoto(x, y, angle, W, H);
  const e = 1e-6 * Math.max(W, H);
  return px >= -e && py >= -e && px <= W + e && py <= H + e;
}

/** Whether box `r` lies inside the turned photo. */
export function inside(r, angle, W, H) {
  if (!(r.x1 >= r.x0 && r.y1 >= r.y0)) return false;
  if (!angle) {
    const e = 1e-9 * Math.max(W, H);
    return r.x0 >= -e && r.y0 >= -e && r.x1 <= W + e && r.y1 <= H + e;
  }
  return [
    [r.x0, r.y0],
    [r.x1, r.y0],
    [r.x1, r.y1],
    [r.x0, r.y1],
  ].every(([x, y]) => onPhoto(x, y, angle, W, H));
}

/** The largest t in [0, 1] for which ok(t), given ok(0). */
function bisect(ok) {
  if (ok(1)) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 40; i++) {
    const m = (lo + hi) / 2;
    if (ok(m)) lo = m;
    else hi = m;
  }
  return lo;
}

/** `r` shrunk, keeping its shape, about its centre (or the photo's, when its centre is off the photo) until it fits. */
export function fit(r, angle, W, H) {
  if (inside(r, angle, W, H)) return r;
  let cx = (r.x0 + r.x1) / 2;
  let cy = (r.y0 + r.y1) / 2;
  if (!onPhoto(cx, cy, angle, W, H)) [cx, cy] = [W / 2, H / 2];
  const dot = rect(cx, cy, cx, cy);
  // From the dot (fits) towards r: as far as fits.
  return lerp(dot, r, bisect((t) => inside(lerp(dot, r, t), angle, W, H)));
}

/** The biggest box of `ratio` (w/h, or the photo's own shape when null) centred on the photo, inside it at `angle`. */
export function largest(ratio, angle, W, H) {
  const a = ratio ?? W / H;
  let w = W;
  let h = W / a;
  if (h > H) {
    h = H;
    w = H * a;
  }
  return fit(rect((W - w) / 2, (H - h) / 2, (W + w) / 2, (H - h) / 2 + h), angle, W, H);
}

/** Box `r` reshaped to `ratio` about its centre, as large as fits in it, then inside the photo. */
export function reshape(r, ratio, angle, W, H) {
  const cx = (r.x0 + r.x1) / 2;
  const cy = (r.y0 + r.y1) / 2;
  let w = r.x1 - r.x0;
  let h = r.y1 - r.y0;
  if (w / h > ratio) w = h * ratio;
  else h = w / ratio;
  return fit(rect(cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2), angle, W, H);
}

const SIDES = { nw: [1, 0, 1, 0], n: [0, 0, 1, 0], ne: [0, 1, 1, 0], e: [0, 1, 0, 0], se: [0, 1, 0, 1], s: [0, 0, 0, 1], sw: [1, 0, 0, 1], w: [1, 0, 0, 0] };

/**
 * Drag `handle` (nw n ne e se s sw w, or move) of box `start` by (dx, dy) pixels. `ratio` (w/h)
 * locks the shape. The edges opposite the handle stay put, a move keeps the size, and the box
 * never leaves the photo: it stops at the edge, and a move slides along it.
 */
export function drag(start, handle, dx, dy, ratio, angle, W, H) {
  const ok = (r) => inside(r, angle, W, H);
  const min = MIN_FRACTION * Math.min(W, H);
  if (handle === "move") {
    const slide = (r, ax, ay) => {
      const t = bisect((t) => ok(shift(r, ax * t, ay * t)));
      return shift(r, ax * t, ay * t);
    };
    return slide(slide(start, dx, 0), 0, dy);
  }
  const [mx0, mx1, my0, my1] = SIDES[handle];
  if (!ratio) {
    const grow = (r, tx, ty) => {
      const target = rect(
        mx0 ? Math.min(r.x0 + tx, r.x1 - min) : r.x0,
        my0 ? Math.min(r.y0 + ty, r.y1 - min) : r.y0,
        mx1 ? Math.max(r.x1 + tx, r.x0 + min) : r.x1,
        my1 ? Math.max(r.y1 + ty, r.y0 + min) : r.y1,
      );
      return lerp(r, target, bisect((t) => ok(lerp(r, target, t))));
    };
    return grow(grow(start, dx, 0), 0, dy);
  }
  const minW = Math.max(min, min * ratio);
  const cx = (start.x0 + start.x1) / 2;
  const cy = (start.y0 + start.y1) / 2;
  let target;
  if (handle === "n" || handle === "s") {
    const [ay, sy, edge] = my0 ? [start.y1, -1, start.y0] : [start.y0, 1, start.y1];
    const h = Math.max(sy * (edge + dy - ay), minW / ratio);
    const w = h * ratio;
    target = rect(cx - w / 2, sy > 0 ? ay : ay - h, cx + w / 2, sy > 0 ? ay + h : ay);
  } else if (handle === "e" || handle === "w") {
    const [ax, sx, edge] = mx0 ? [start.x1, -1, start.x0] : [start.x0, 1, start.x1];
    const w = Math.max(sx * (edge + dx - ax), minW);
    const h = w / ratio;
    target = rect(sx > 0 ? ax : ax - w, cy - h / 2, sx > 0 ? ax + w : ax, cy + h / 2);
  } else {
    const [ax, sx, ex] = mx0 ? [start.x1, -1, start.x0] : [start.x0, 1, start.x1];
    const [ay, sy, ey] = my0 ? [start.y1, -1, start.y0] : [start.y0, 1, start.y1];
    // The pointer's reach across and down, averaged into one width of the locked shape.
    const w = Math.max((sx * (ex + dx - ax) + sy * (ey + dy - ay) * ratio) / 2, minW);
    const h = w / ratio;
    target = rect(sx > 0 ? ax : ax - w, sy > 0 ? ay : ay - h, sx > 0 ? ax + w : ax, sy > 0 ? ay + h : ay);
  }
  // The start has the shape and the target has it, so every step between them has it.
  return lerp(start, target, bisect((t) => ok(lerp(start, target, t))));
}

/** A new box dragged out from point (ax, ay) on the photo to (px, py), in `ratio` when locked, stopped at the photo's edge. */
export function draw(ax, ay, px, py, ratio, angle, W, H) {
  const sx = px >= ax ? 1 : -1;
  const sy = py >= ay ? 1 : -1;
  // Free: each side goes as far as it can, like a corner dragged out of the point.
  if (!ratio) return drag(rect(ax, ay, ax, ay), (sy > 0 ? "s" : "n") + (sx > 0 ? "e" : "w"), px - ax, py - ay, null, angle, W, H);
  let w = Math.abs(px - ax);
  let h = Math.abs(py - ay);
  if (w / Math.max(h, 1e-9) > ratio) h = w / ratio;
  else w = h * ratio;
  const target = rect(sx > 0 ? ax : ax - w, sy > 0 ? ay : ay - h, sx > 0 ? ax + w : ax, sy > 0 ? ay + h : ay);
  const dot = rect(ax, ay, ax, ay);
  return lerp(dot, target, bisect((t) => inside(lerp(dot, target, t), angle, W, H)));
}

/** Normalized {x, y, w, h} (what an edit stores) to pixels and back. */
export const toPx = (c, W, H) => rect(c.x * W, c.y * H, (c.x + c.w) * W, (c.y + c.h) * H);
export const toNorm = (r, W, H) => ({ x: r.x0 / W, y: r.y0 / H, w: (r.x1 - r.x0) / W, h: (r.y1 - r.y0) / H });
