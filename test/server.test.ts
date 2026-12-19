import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, test } from "node:test";
import { isLocalHost, startServer } from "../src/server/server.ts";
import type { StartedServer } from "../src/server/server.ts";
import { makeFixture } from "./fixtures.ts";
import type { Fixture } from "./fixtures.ts";

let fx: Fixture | undefined;
let server: StartedServer | undefined;
afterEach(async () => {
  await server?.close();
  fx?.cleanup();
});

async function start() {
  fx = makeFixture();
  server = await startServer({ port: 0, catalog: fx.catalog, remember: false });
  return server;
}

async function post(path: string, body: unknown) {
  const res = await fetch(`${server!.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("only local Host headers are accepted", async () => {
  assert.equal(isLocalHost("127.0.0.1:4118"), true);
  assert.equal(isLocalHost("[::1]:4118"), true);
  assert.equal(isLocalHost("evil.example:4118"), false);
  assert.equal(isLocalHost(undefined), false);

  await start();
  const status = await new Promise<number>((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: server!.port, path: "/api/state", headers: { host: "evil.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      })
      .on("error", reject);
  });
  assert.equal(status, 403);
});

test("a folder comes back as bursts, and labels stick to its photos", async () => {
  await start();
  const state = (await (await fetch(`${server!.url}/api/state`)).json()) as { folders: { id: number }[] };
  assert.equal(state.folders.length, 1);

  const folder = async () =>
    (await (await fetch(`${server!.url}/api/folder?id=${fx!.folderId}&gap=10`)).json()) as {
      photos: { id: number; global: string; label: { species: string } | null; file?: string }[];
      bursts: { first: number; count: number }[];
    };
  let data = await folder();
  assert.equal(data.photos.length, 10);
  assert.deepEqual(data.bursts.map((b) => b.count), [4, 2, 1, 3]);
  assert.equal(data.photos[0]!.file, undefined, "file paths stay on the server");

  const first = data.photos.slice(0, 4).map((p) => p.global);
  assert.equal((await post("/api/labels", { photos: first, species: "Red-tailed Hawk" })).status, 200);
  data = await folder();
  assert.deepEqual(
    data.photos.map((p) => p.label?.species ?? null),
    ["Red-tailed Hawk", "Red-tailed Hawk", "Red-tailed Hawk", "Red-tailed Hawk", null, null, null, null, null, null],
  );
  const species = (await (await fetch(`${server!.url}/api/species`)).json()) as { species: string[] };
  assert.ok(species.species.includes("Red-tailed Hawk"));

  assert.equal((await post("/api/labels", { photos: "nope", species: "x" })).status, 400);
});

test("previews are served as JPEG, and unknown photos are a 404", async () => {
  await start();
  const data = (await (await fetch(`${server!.url}/api/folder?id=${fx!.folderId}`)).json()) as { photos: { id: number }[] };
  const res = await fetch(`${server!.url}/api/photo/${data.photos[0]!.id}/preview`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/jpeg");
  assert.equal((await res.arrayBuffer()).byteLength, 200);
  assert.equal((await fetch(`${server!.url}/api/photo/999999/preview`)).status, 404);
  assert.equal((await fetch(`${server!.url}/api/photo/1/huge`)).status, 404);
});

test("writes must be JSON", async () => {
  await start();
  const res = await fetch(`${server!.url}/api/labels`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "photos=a&species=b",
  });
  assert.equal(res.status, 415);
});

test("a folder by path shows everything inside it; several paths merge without repeats", async () => {
  await start();
  const state = (await (await fetch(`${server!.url}/api/state`)).json()) as { folders: { id: number; path: string }[] };
  const leaf = state.folders.find((f) => f.id === fx!.folderId)!.path;
  const year = leaf.replace(/[^/]+\/$/, "");
  const get = async (q: string) =>
    (await (await fetch(`${server!.url}/api/folder?${q}&gap=10`)).json()) as { photos: { name: string; folder: string; file?: string }[] };

  const byYear = await get(`path=${encodeURIComponent(year)}`);
  assert.equal(byYear.photos.length, 10, "the year holds no photos itself, only its folder's");
  assert.equal(byYear.photos[0]!.folder, leaf);
  assert.equal(byYear.photos[0]!.file, undefined, "file paths stay on the server");

  const both = await get(`path=${encodeURIComponent(year)}&path=${encodeURIComponent(leaf)}`);
  assert.equal(both.photos.length, 10);
  assert.deepEqual(both.photos.map((p) => p.name), byYear.photos.map((p) => p.name));

  assert.equal((await fetch(`${server!.url}/api/folder?path=${encodeURIComponent("Z:/nowhere/")}`)).status, 404);
});

test("a photo's LWM ID is given out to copy, the same as exports carry", async () => {
  const { lwmNote } = await import("../src/core/lwm-id.ts");
  const s = await start();
  const res = await fetch(`${s.url}/api/lwm-id?photo=IMG-6`);
  const body = (await res.json()) as { id: string; note: string };
  assert.equal(body.note, lwmNote("IMG-6"));
  assert.equal(body.note, `LWM ID ${body.id}`);
  assert.equal((await fetch(`${s.url}/api/lwm-id`)).status, 400);
});
