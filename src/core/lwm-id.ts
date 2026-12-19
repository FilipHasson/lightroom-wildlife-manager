import { createHash } from "node:crypto";

/**
 * A photo's LWM ID: a short code put in the notes of an export ("LWM ID 7K3QF9XM2P"), which
 * iNaturalist keeps with the observation, so the observation leads back to the exact photo. It's
 * worked out from Lightroom's own id for the photo, so it never changes (renaming or moving the
 * photo included), needs nothing kept, and says nothing about the photo to anyone else.
 *
 * Never change how it's made: IDs already on iNaturalist would stop matching.
 */

/** Crockford's base 32: no I, L, O or U, which read as 1, 1, 0 and V. */
const DIGITS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LENGTH = 10;

export function lwmId(global: string): string {
  // 50 bits: among 200,000 photos, the odds that any two share one are about 1 in 50,000.
  let n = createHash("sha256").update(global).digest().readBigUInt64BE(0) >> 14n;
  let out = "";
  for (let i = 0; i < LENGTH; i++) {
    out = DIGITS[Number(n & 31n)]! + out;
    n >>= 5n;
  }
  return out;
}

/** What goes in the notes. */
export const lwmNote = (global: string): string => `LWM ID ${lwmId(global)}`;

/** The LWM IDs in an observation's notes, whatever else was written around them; one per photo when several were combined. */
export function readLwmIds(notes: string | null | undefined): string[] {
  return [...new Set([...(notes ?? "").matchAll(/\bLWM ID:?\s*([0-9A-HJKMNP-TV-Z]{10})\b/gi)].map((m) => m[1]!.toUpperCase()))];
}
