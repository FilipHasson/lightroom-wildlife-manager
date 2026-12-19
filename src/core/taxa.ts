import { lookupTaxon } from "./inat.ts";
import { animalGroups, groupOf, keyName } from "./keywords.ts";
import { knownBirdNames, lookedUpTaxa, NO_ANIMAL, NOT_ANIMALS, saveTaxon, usedSpecies } from "./labels.ts";

/**
 * Species you labelled by a name no region list has ("Banana Slug", "Stratiomys badia") would be
 * taken for birds: nothing else says what they are. Each is looked up on iNaturalist once (only
 * the name is sent) and kept in labels.db, so it's grouped, keyworded and listed as what it is.
 */

/** Labelled names nothing here can place, and not looked up yet. */
export function namesToLookUp(): string[] {
  const birds = new Set(knownBirdNames().map(keyName));
  const animals = animalGroups();
  const looked = lookedUpTaxa();
  return usedSpecies().filter(
    (n) => n !== NO_ANIMAL && !NOT_ANIMALS.has(n) && !looked.has(n) && !birds.has(keyName(n)) && groupOf(n, birds, animals) === undefined,
  );
}

let running: Promise<void> | null = null;
let again = false;

/** Looks up whatever is new, one name a second; a second call while it runs goes round again after. */
export function lookUpNames(fetcher: typeof fetch = fetch, pause = 1000): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      const names = namesToLookUp();
      for (const [i, name] of names.entries()) {
        if (i) await new Promise((r) => setTimeout(r, pause));
        console.log(`Looking up species names on iNaturalist: ${i + 1} of ${names.length} (${name})`);
        try {
          saveTaxon(name, await lookupTaxon(name, fetcher));
        } catch (err) {
          // Offline or iNaturalist busy: tried again next time.
          console.log(`Couldn't look up ${name}: ${err instanceof Error ? err.message : err}`);
          return;
        }
      }
    } while (again);
  })().finally(() => (running = null));
  return running;
}
