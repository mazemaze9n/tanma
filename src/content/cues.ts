import type { Cue } from "../common/types";

/** Find the cue covering time t, using a hint index to stay O(1) while playing. */
export function findCueAt(cues: Cue[], t: number, hint: number): number {
  if (!cues.length) return -1;
  const within = (i: number) => i >= 0 && i < cues.length && t >= cues[i].start && t < cues[i].end;
  if (within(hint)) return hint;
  if (within(hint + 1)) return hint + 1;
  // binary search
  let lo = 0,
    hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t < cues[mid].start) hi = mid - 1;
    else if (t >= cues[mid].end) lo = mid + 1;
    else return mid;
  }
  return -1;
}
