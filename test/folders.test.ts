import assert from "node:assert/strict";
import { test } from "node:test";
import { namedFor, planFolders } from "../src/core/folders.ts";
import type { FolderPhoto, Says } from "../src/core/folders.ts";

const DAY = "A:/DSLR Photos/2025/5-18-2025-bears/";
const SPECIES = ["Brown Bear", "Mallard", "American Wigeon", "Bald Eagle"];
const says: Says = (segment) => {
  const s = segment.toLowerCase().replace(/s$/, "");
  const species = SPECIES.find((x) => x.toLowerCase() === s);
  if (species) return { kind: "species", name: species };
  return ["bear", "duck", "bird"].includes(s) ? { kind: "group", name: segment } : null;
};
let id = 0;
const photos = (folder: string, species: string | null, n = 1): FolderPhoto[] => Array.from({ length: n }, () => ({ id: ++id, folder, species }));

test("a group-named folder of one species is renamed; folders inside keep their names", () => {
  const plan = planFolders([...photos(`${DAY}Bears/FemaleBear/`, "Brown Bear", 3), ...photos(`${DAY}Bears/`, "Brown Bear", 2)], says);
  assert.deepEqual(plan.renames.map((r) => [r.from, r.to, r.photos]), [[`${DAY}Bears/`, `${DAY}Brown Bear/`, 5]]);
  assert.equal(plan.nests.length + plan.moves.length + plan.creates.length, 0);
});

test("a folder with a name of its own moves into a species folder, name and all", () => {
  const plan = planFolders(photos(`${DAY}FemaleBear/`, "Brown Bear", 3), says);
  assert.deepEqual(plan.nests.map((n) => [n.folder, n.into]), [[`${DAY}FemaleBear/`, `${DAY}Brown Bear/`]]);
  assert.deepEqual(plan.creates.map((c) => c.folder), [`${DAY}Brown Bear/`]);
  assert.equal(plan.renames.length, 0);
});

test("a folder already named for its species is left alone", () => {
  const plan = planFolders(photos(`${DAY}Mallards/`, "Mallard", 4), says);
  assert.deepEqual(plan, { renames: [], nests: [], creates: [], moves: [], emptied: [], unsorted: 0, waiting: [], stacked: 0, stuckStacks: [] });
});

test("loose photos go to the day folder's species folder, existing or new; unlabelled ones stay", () => {
  const plan = planFolders([...photos(`${DAY}Mallard/`, "Mallard", 2), ...photos(DAY, "Mallard", 3), ...photos(DAY, "Bald Eagle", 1), ...photos(DAY, null, 5)], says);
  assert.deepEqual(
    plan.moves.map((m) => [m.from, m.to, m.photos]),
    [
      [DAY, `${DAY}Mallard/`, 3],
      [DAY, `${DAY}Bald Eagle/`, 1],
    ],
  );
  assert.deepEqual(plan.creates.map((c) => c.folder), [`${DAY}Bald Eagle/`]);
  assert.deepEqual(plan.emptied, []);
});

test("a folder of several species sends its photos up to the day folder's species folders", () => {
  const plan = planFolders([...photos(`${DAY}Misc Birds/`, "Mallard", 2), ...photos(`${DAY}Misc Birds/`, "American Wigeon", 1), ...photos(`${DAY}Misc Birds/Ducks/`, "Mallard", 2)], says);
  // Ducks goes to the day folder's Mallard, never a Mallard folder inside the mixed one.
  assert.deepEqual(plan.renames, []);
  assert.deepEqual(plan.nests.map((n) => [n.folder, n.into]), [[`${DAY}Misc Birds/Ducks/`, `${DAY}Mallard/`]]);
  assert.deepEqual(
    plan.moves.map((m) => [m.from, m.to, m.photos]).sort(),
    [
      [`${DAY}Misc Birds/`, `${DAY}American Wigeon/`, 1],
      [`${DAY}Misc Birds/`, `${DAY}Mallard/`, 2],
    ],
  );
  assert.deepEqual(plan.emptied, [`${DAY}Misc Birds/`]);
});

test("a day folder named for its one species stays; photos outside a day folder aren't sorted", () => {
  const plan = planFolders([...photos("A:/DSLR Photos/2024/3-7-2024-mallard/", "Mallard", 3), ...photos("A:/DSLR Photos/2024/", "Mallard", 2)], says);
  assert.equal(plan.moves.length + plan.creates.length + plan.renames.length, 0);
  assert.equal(plan.unsorted, 2);
});

test("only what's open is planned, judged by its whole day folder", () => {
  const all = [...photos(`${DAY}Bears/`, "Brown Bear", 2), ...photos(DAY, "Mallard", 2)];
  const plan = planFolders(all, says, [`${DAY}Bears/`]);
  assert.equal(plan.renames.length, 1);
  assert.equal(plan.moves.length, 0);
});

test("labelled photos move even where some aren't labelled; those stay, and their folder never moves whole", () => {
  const unlabelled = (folder: string, n: number): FolderPhoto[] => Array.from({ length: n }, () => ({ id: ++id, folder, species: null, unlabelled: true }));
  const plan = planFolders([...photos(`${DAY}Small Birds/`, "Mallard", 3), ...unlabelled(`${DAY}Small Birds/`, 5), ...photos(`${DAY}Small Birds/Ducks/`, "Mallard", 2), ...photos(DAY, "Mallard", 1), ...unlabelled(DAY, 4)], says);
  assert.deepEqual(plan.waiting, []);
  assert.deepEqual(plan.renames, []);
  assert.deepEqual(plan.nests.map((n) => [n.folder, n.into]), [[`${DAY}Small Birds/Ducks/`, `${DAY}Mallard/`]]);
  assert.deepEqual(plan.moves.map((m) => [m.from, m.to, m.photos]).sort(), [[DAY, `${DAY}Mallard/`, 1], [`${DAY}Small Birds/`, `${DAY}Mallard/`, 3]]);
});

test("namedFor reads plurals, aliases and day folder names", () => {
  assert.ok(namedFor("Mallards", "Mallard", says));
  assert.ok(namedFor("3-7-2024-red-tailed-hawk", "Red-tailed Hawk", says));
  assert.ok(!namedFor("FemaleBear", "Brown Bear", says));
});

test("a folder named for one species that also holds others keeps that species; only the others move", () => {
  const plan = planFolders([...photos(`${DAY}Mallard/`, "Mallard", 3), ...photos(`${DAY}Mallard/`, "Bald Eagle", 1)], says);
  assert.deepEqual(plan.moves.map((m) => [m.from, m.to, m.photos]), [[`${DAY}Mallard/`, `${DAY}Bald Eagle/`, 1]]);
  assert.deepEqual(plan.emptied, []);
});

test("a stack moves whole when all of it is one species; a mixed stack stays, and is listed", () => {
  const stack = (n: number, species: string | null, folder = DAY): FolderPhoto => ({ id: ++id, folder, species, stack: n });
  const plan = planFolders([stack(1, "Mallard"), stack(1, "Mallard"), stack(2, "Mallard"), stack(2, "Bald Eagle"), ...photos(`${DAY}Mallard/`, "Mallard", 2)], says);
  assert.deepEqual(plan.moves.map((m) => [m.from, m.to, m.photos]), [[DAY, `${DAY}Mallard/`, 2]]);
  assert.equal(plan.stacked, 2);
  assert.equal(plan.stuckStacks.length, 1);
  assert.equal(plan.stuckStacks[0]!.photos.length, 2);
});

test("a species folder inside one for the same species loses the extra level", () => {
  const plan = planFolders([...photos(`${DAY}Atlantic Puffin/`, "Atlantic Puffin", 2), ...photos(`${DAY}Atlantic Puffin/Atlantic Puffin/Flights/`, "Atlantic Puffin", 3), ...photos(`${DAY}Atlantic Puffin/Atlantic Puffin/`, "Atlantic Puffin", 1)], says);
  assert.deepEqual(plan.nests.map((n) => [n.folder, n.into]), [[`${DAY}Atlantic Puffin/Atlantic Puffin/Flights/`, `${DAY}Atlantic Puffin/`]]);
  assert.deepEqual(plan.moves.map((m) => [m.from, m.to, m.photos]), [[`${DAY}Atlantic Puffin/Atlantic Puffin/`, `${DAY}Atlantic Puffin/`, 1]]);
});

test("another species' folder inside a species folder goes up to the day folder", () => {
  const plan = planFolders([...photos(`${DAY}Atlantic Puffin/`, "Atlantic Puffin", 2), ...photos(`${DAY}Atlantic Puffin/American Herring Gull/Colony/`, "American Herring Gull", 3), ...photos(`${DAY}Atlantic Puffin/Flights/`, "Atlantic Puffin", 2)], says);
  assert.deepEqual(plan.nests.map((n) => [n.folder, n.into]), [[`${DAY}Atlantic Puffin/American Herring Gull/`, DAY]]);
  assert.deepEqual(plan.moves, []);
});

test("a folder of one species under a mixed one goes to the day folder's species folder", () => {
  const plan = planFolders([...photos(`${DAY}Puffins-Evening/Flight-40/`, "Atlantic Puffin", 2), ...photos(`${DAY}Puffins-Evening/Nesting/`, "American Herring Gull", 1), ...photos(`${DAY}Atlantic Puffin/`, "Atlantic Puffin", 1)], says);
  assert.deepEqual(plan.nests.map((n) => [n.folder, n.into]).sort(), [[`${DAY}Puffins-Evening/Flight-40/`, `${DAY}Atlantic Puffin/`], [`${DAY}Puffins-Evening/Nesting/`, `${DAY}American Herring Gull/`]]);
});

test("a group label gets a folder named for the group", () => {
  const plan = planFolders(photos(DAY, "Squirrel", 2), says);
  assert.deepEqual(plan.moves.map((m) => [m.to, m.photos]), [[`${DAY}Squirrel/`, 2]]);
});
