import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error a plain ES module from the web page
import * as C from "../src/web/crop.js";

type R = { x0: number; y0: number; x1: number; y1: number };
const W = 3000;
const H = 2000;
const near = (a: number, b: number, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);
const ratio = (r: R) => (r.x1 - r.x0) / (r.y1 - r.y0);

test("a corner drag keeps the opposite corner and stops at the photo's edge", () => {
  const start = C.rect(1000, 500, 2000, 1500);
  const r: R = C.drag(start, "se", 5000, 5000, null, 0, W, H);
  assert.deepEqual([r.x0, r.y0], [1000, 500]);
  near(r.x1, W);
  near(r.y1, H);
});

test("an edge drag moves only that edge", () => {
  const r: R = C.drag(C.rect(1000, 500, 2000, 1500), "n", 300, -200, null, 0, W, H);
  assert.deepEqual([r.x0, r.x1, r.y1], [1000, 2000, 1500]);
  near(r.y0, 300);
});

test("a locked ratio holds on corners and edges, even against the edge", () => {
  const start = C.rect(1000, 500, 2500, 1500);
  for (const [hd, dx, dy] of [["se", 400, 100], ["nw", -2000, -2000], ["e", 900, 0], ["s", 0, 2000], ["n", 0, -50]] as const) {
    const r: R = C.drag(start, hd, dx, dy, 1.5, 0, W, H);
    near(ratio(r), 1.5);
    assert.ok(C.inside(r, 0, W, H), hd);
  }
});

test("a move keeps the size and slides along the edge", () => {
  const r: R = C.drag(C.rect(1000, 500, 2000, 1500), "move", 5000, 100, null, 0, W, H);
  near(r.x1, W);
  near(r.x1 - r.x0, 1000);
  near(r.y0, 600);
});

test("straightened, the box shrinks to stay on the photo, keeping its shape", () => {
  const full = C.rect(0, 0, W, H);
  for (const angle of [-30, -5, 2.5, 12, 45]) {
    const r: R = C.fit(full, angle, W, H);
    assert.ok(C.inside(r, angle, W, H), String(angle));
    near(ratio(r), 1.5);
    assert.ok(r.x1 - r.x0 < W);
  }
  // Drags of a straightened box stay on the turned photo too.
  const box: R = C.fit(full, 8, W, H);
  for (const hd of ["nw", "n", "ne", "e", "se", "s", "sw", "w", "move"]) assert.ok(C.inside(C.drag(box, hd, 900, -700, null, 8, W, H), 8, W, H), hd);
});

test("a new box from a point, locked or not, stays on the photo", () => {
  const r: R = C.draw(2500, 1500, 9000, 9000, null, 0, W, H);
  assert.deepEqual([r.x0, r.y0], [2500, 1500]);
  near(r.x1, W);
  near(r.y1, H);
  const l: R = C.draw(100, 100, 2000, 400, 1, 0, W, H);
  near(ratio(l), 1);
});

test("the straightened frame maps back to the photo", () => {
  const [x, y] = C.toPhoto(W / 2, H / 2, 30, W, H);
  near(x, W / 2);
  near(y, H / 2);
  // Turned a quarter clockwise, the frame's right-middle came from the photo's top-middle.
  const [tx, ty] = C.toPhoto(W / 2 + 500, H / 2, 90, W, H);
  near(tx, W / 2);
  near(ty, H / 2 - 500);
});
