import assert from "node:assert/strict";
import { test } from "node:test";
import { lightroomCrop } from "../src/core/lightroom-crop.ts";

const near = (a: number | undefined, b: number, eps = 1e-3) => assert.ok(a !== undefined && Math.abs(a - b) < eps, `${a} vs ${b}`);
const settings = (lines: Record<string, string | number>) =>
  `s = { AILook = {  },\n${Object.entries(lines)
    .map(([k, v]) => `${k} = ${v}`)
    .join(",\n")} }`;

test("a photo that isn't cropped has no crop", () => {
  assert.equal(lightroomCrop(settings({ Exposure2012: 0.5, HasCrop: "false" }), 0, 6000, 4000), null);
  assert.equal(lightroomCrop(null, 0, 6000, 4000), null);
});

test("a straightened crop comes out the size Lightroom crops it to (4000 × 2667 of 6000 × 4000)", () => {
  const e = lightroomCrop(settings({ CropLeft: 0.08942, CropTop: 0.104889, CropRight: 0.79911, CropBottom: 0.663075, CropAngle: -6.02 }), 0, 6000, 4000);
  near(e?.crop?.w, 4000 / 6000);
  near(e?.crop?.h, 2667 / 4000);
  assert.equal(e?.angle, 6.02);
});

test("on a photo turned upright, the crop turns with it (5948 × 3346 as stored, so 3346 wide upright)", () => {
  const e = lightroomCrop(settings({ CropLeft: 0.008759, CropTop: 0.053931, CropRight: 0.991241, CropBottom: 0.913649, CropAngle: 0.9 }), 270, 6000, 4000);
  near(e?.crop?.w, 3346 / 4000);
  near(e?.crop?.h, 5948 / 6000);
  assert.equal(e?.angle, -0.9);
});

test("a plain crop lands where Lightroom put it", () => {
  const e = lightroomCrop(settings({ CropLeft: 0.25, CropTop: 0.1, CropRight: 0.75, CropBottom: 0.6, CropAngle: 0 }), 0, 6000, 4000);
  assert.deepEqual(e, { crop: { x: 0.25, y: 0.1, w: 0.5, h: 0.5 } });
  // Turned a quarter clockwise: the stored top edge is upright's right edge.
  const t = lightroomCrop(settings({ CropLeft: 0, CropTop: 0, CropRight: 0.5, CropBottom: 0.25 }), 90, 6000, 4000);
  near(t?.crop?.x, 0.75);
  near(t?.crop?.y, 0);
  near(t?.crop?.w, 0.25);
  near(t?.crop?.h, 0.5);
});
