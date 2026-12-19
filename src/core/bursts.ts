/**
 * A day of thousands of photos is a few hundred sightings: bursts of
 * near-identical frames. Splitting wherever the gap between two capture
 * times is longer than `gapSeconds` recovers them.
 */

export interface Burst {
  /** Index into the photo list of the first frame. */
  first: number;
  /** Number of frames. */
  count: number;
  /** Index of the frame shown for the burst. */
  cover: number;
}

/**
 * `joined[i]` true keeps photo i in the same burst as the photo before it,
 * whatever the gap: bursts you combined, one sighting the clock split.
 */
export function groupBursts(times: (number | null)[], gapSeconds: number, joined: boolean[] = []): Burst[] {
  const bursts: Burst[] = [];
  const gap = Math.max(0, gapSeconds) * 1000;
  let start = 0;
  for (let i = 1; i <= times.length; i++) {
    const prev = times[i - 1];
    const cur = times[i];
    const split = i === times.length || (!joined[i] && (prev == null || cur == null || cur - prev > gap));
    if (!split) continue;
    const count = i - start;
    if (count > 0) bursts.push({ first: start, count, cover: start + Math.floor((count - 1) / 2) });
    start = i;
  }
  return bursts;
}
