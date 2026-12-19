// A photo's Lightroom crop, so a photo cropped in Lightroom opens in the crop
// window with the same crop. Read from the catalog only
// (Adobe_imageDevelopSettings.text); nothing is written there.

/** A crop as the app keeps it: a box (0–1) on the photo turned `angle`° clockwise. See src/web/crop.js. */
export type Crop = {
  crop?: { x: number; y: number; w: number; h: number };
  angle?: number;
  /** The shape the box is locked to, as chosen in the crop window. */
  aspect?: string;
};

/** A top-level value of Lightroom's settings text (`s = { Key = value, … }`). */
function value(text: string, key: string): string | undefined {
  // The last one: a profile's own settings (inside Look = { … }) come before the photo's.
  const all = [...text.matchAll(new RegExp(`(?:^|\\n|\\{ )${key} = ([^,\\n}]+)`, "g"))];
  return all.at(-1)?.[1]?.trim();
}
function num(text: string, key: string): number | undefined {
  const v = value(text, key);
  const n = v === undefined ? NaN : Number(v);
  return Number.isFinite(n) ? n : undefined;
}
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Lightroom's crop as the app keeps it, or null when there's none. `rotate` is the photo's
 * turn to upright (0, 90, 180, 270 clockwise) and `w × h` its size as stored, before that turn.
 * Lightroom stores the box's top-left
 * and bottom-right corners (CropLeft/Top, CropRight/Bottom, 0–1 of the photo as
 * stored) and the box's turn, CropAngle. The crop window turns the photo instead,
 * the other way, and keeps the box upright: the same pixels.
 */
export function lightroomCrop(text: string | null, rotate: number, w: number, h: number): Crop | null {
  if (!text || !w || !h) return null;
  if (value(text, "HasCrop") === "false") return null;
  const L = num(text, "CropLeft") ?? 0;
  const T = num(text, "CropTop") ?? 0;
  const R = num(text, "CropRight") ?? 1;
  const B = num(text, "CropBottom") ?? 1;
  const a = num(text, "CropAngle") ?? 0;
  if (L <= 0 && T <= 0 && R >= 1 && B >= 1 && !a) return null;
  // The box on the photo as stored, in pixels: its centre, size and turn.
  const rad = (a * Math.PI) / 180;
  const dx = (R - L) * w;
  const dy = (B - T) * h;
  let bw = dx * Math.cos(rad) + dy * Math.sin(rad);
  let bh = -dx * Math.sin(rad) + dy * Math.cos(rad);
  let cx = ((L + R) / 2) * w;
  let cy = ((T + B) / 2) * h;
  if (!(bw > 0 && bh > 0)) return null;
  // Turned upright, as the app shows it. The box's own turn is the same either way.
  let W = w;
  let H = h;
  if (rotate === 90) [cx, cy, W, H, bw, bh] = [h - cy, cx, h, w, bh, bw];
  else if (rotate === 270) [cx, cy, W, H, bw, bh] = [cy, w - cx, h, w, bh, bw];
  else if (rotate === 180) [cx, cy] = [w - cx, h - cy];
  // The straightened frame: the photo turned -a about its centre, which carries the box's centre with it.
  const t = -rad;
  const ox = cx - W / 2;
  const oy = cy - H / 2;
  const fx = W / 2 + ox * Math.cos(t) - oy * Math.sin(t);
  const fy = H / 2 + ox * Math.sin(t) + oy * Math.cos(t);
  const crop = {
    x: clamp((fx - bw / 2) / W, 0, 1),
    y: clamp((fy - bh / 2) / H, 0, 1),
    w: clamp(bw / W, 0, 1),
    h: clamp(bh / H, 0, 1),
  };
  crop.w = Math.min(crop.w, 1 - crop.x);
  crop.h = Math.min(crop.h, 1 - crop.y);
  const angle = Math.round(-a * 100) / 100;
  return angle ? { crop, angle } : { crop };
}
