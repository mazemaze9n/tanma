// Chunk planning for AI subtitles. The timeline is cut into fixed "owned" windows
// (chunk k owns [k·len, (k+1)·len)). Each chunk is transcribed with `pad` seconds of extra
// audio on both sides so a sentence crossing a boundary is heard whole; afterwards only cues
// that START inside the owned window are kept, so overlap never produces duplicates.

export interface ClusterRef {
  /** seconds */
  start: number;
  /** seconds */
  end: number;
  initKey: string;
}

export interface ChunkPlan {
  index: number;
  /** Owned window, seconds. */
  ownStart: number;
  ownEnd: number;
  /** Clusters to decode, in time order (all share one init). */
  clusters: ClusterRef[];
  /** Absolute time of the first decoded sample = transcript time 0. */
  audioStart: number;
}

export interface PlanOptions {
  chunkSec: number;
  padSec: number;
  /** Media duration, seconds. */
  duration: number;
  /** Only plan chunks overlapping [rangeStart, rangeEnd). */
  rangeStart: number;
  rangeEnd: number;
  /** Max tolerated hole between consecutive clusters, seconds. */
  gapTolerance?: number;
}

export function chunkCount(o: Pick<PlanOptions, "chunkSec" | "duration">): number {
  return Math.max(1, Math.ceil(o.duration / o.chunkSec));
}

/** Indices of the chunks overlapping the requested range. */
export function chunksInRange(o: PlanOptions): number[] {
  const out: number[] = [];
  const n = chunkCount(o);
  for (let k = 0; k < n; k++) {
    const s = k * o.chunkSec;
    const e = Math.min(o.duration, (k + 1) * o.chunkSec);
    if (e > o.rangeStart && s < o.rangeEnd) out.push(k);
  }
  return out;
}

/** Sort + drop duplicate clusters (same start from two workers). */
export function dedupeClusters(cs: ClusterRef[]): ClusterRef[] {
  const sorted = [...cs].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: ClusterRef[] = [];
  for (const c of sorted) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.start - c.start) < 0.05) continue;
    out.push(c);
  }
  return out;
}

/**
 * The plan for chunk k if its padded window is fully covered by contiguous clusters that
 * share one init; otherwise null (not ready yet).
 */
export function planChunk(k: number, clusters: ClusterRef[], o: PlanOptions): ChunkPlan | null {
  const tol = o.gapTolerance ?? 0.5;
  const ownStart = k * o.chunkSec;
  const ownEnd = Math.min(o.duration, (k + 1) * o.chunkSec);
  const needStart = Math.max(0, ownStart - o.padSec);
  // The very end of a video often has no audio cluster past the last frame: tolerate that.
  const needEnd = Math.min(o.duration - tol, ownEnd + o.padSec);
  const sorted = dedupeClusters(clusters);
  const picked: ClusterRef[] = [];
  // YouTube clusters start at x.001 s, so a cluster can poke a millisecond into the window —
  // ignore overlaps under `EDGE` instead of decoding 10 s of extra audio for them.
  const EDGE = 0.05;
  for (const c of sorted) {
    if (c.end <= needStart + EDGE || c.start >= needEnd - EDGE) continue;
    picked.push(c);
  }
  if (!picked.length) return null;
  if (picked[0].start > needStart + tol) return null;
  for (let i = 1; i < picked.length; i++) {
    if (picked[i].start > picked[i - 1].end + tol) return null; // hole
    if (picked[i].initKey !== picked[0].initKey) return null; // format switch mid-chunk
  }
  if (picked[picked.length - 1].end < needEnd - tol) return null;
  return { index: k, ownStart, ownEnd, clusters: picked, audioStart: picked[0].start };
}

/**
 * Order in which to transcribe: the chunk under the playhead, then the ones after it,
 * then the ones before it.
 */
export function priorityOrder(indices: number[], playhead: number, chunkSec: number): number[] {
  const cur = Math.floor(playhead / chunkSec);
  const ahead = indices.filter((k) => k >= cur).sort((a, b) => a - b);
  const behind = indices.filter((k) => k < cur).sort((a, b) => b - a);
  return [...ahead, ...behind];
}

/**
 * Time ranges still missing for the given chunks (padded windows minus captured clusters),
 * merged and clipped to [0, duration] — what a second round of workers should fetch.
 */
export function missingRanges(indices: number[], clusters: ClusterRef[], o: Pick<PlanOptions, "chunkSec" | "padSec" | "duration">): { start: number; end: number }[] {
  const tol = 0.5;
  const need: { start: number; end: number }[] = indices
    .map((k) => ({ start: Math.max(0, k * o.chunkSec - o.padSec), end: Math.min(o.duration, (k + 1) * o.chunkSec + o.padSec) }))
    .sort((a, b) => a.start - b.start);
  const have = dedupeClusters(clusters);
  const gaps: { start: number; end: number }[] = [];
  for (const n of need) {
    let cur = n.start;
    for (const c of have) {
      if (c.end <= cur + tol) continue;
      if (c.start >= n.end) break;
      if (c.start > cur + tol) gaps.push({ start: cur, end: Math.min(c.start, n.end) });
      cur = Math.max(cur, c.end);
      if (cur >= n.end - tol) break;
    }
    if (cur < n.end - tol) gaps.push({ start: cur, end: n.end });
  }
  // merge touching gaps
  const out: { start: number; end: number }[] = [];
  for (const g of gaps.sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && g.start <= last.end + tol) last.end = Math.max(last.end, g.end);
    else out.push({ ...g });
  }
  return out;
}

/** Split [start, end) into ~equal worker slices of at least `minSec`. */
export function slices(start: number, end: number, maxWorkers: number, minSec: number): { start: number; end: number }[] {
  const span = Math.max(0, end - start);
  if (!span) return [];
  const n = Math.max(1, Math.min(maxWorkers, Math.floor(span / minSec) || 1));
  const step = span / n;
  const out: { start: number; end: number }[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ start: Math.floor(start + i * step), end: Math.ceil(i === n - 1 ? end : start + (i + 1) * step) });
  }
  return out;
}

// ---------------------------------------------------------------- rolling stretches
// Long videos are transcribed one stretch at a time (maxAhead seconds from the playhead's chunk);
// the next stretch is added when the playhead nears the end of what's wanted.

export interface StretchOptions {
  chunkSec: number;
  duration: number;
  /** Seconds per stretch (the "max minutes ahead" setting). */
  maxAheadSec: number;
}

function lastChunkOf(o: StretchOptions): number {
  return Math.max(0, Math.ceil(o.duration / o.chunkSec) - 1);
}

/** Chunks in one stretch: the whole video if it fits in maxAheadSec, else at least one. */
export function spanChunks(o: StretchOptions): number {
  if (o.duration <= o.maxAheadSec) return lastChunkOf(o) + 1;
  return Math.max(1, Math.floor(o.maxAheadSec / o.chunkSec));
}

/** The stretch of chunk indices starting at the playhead's chunk (all chunks for a short video). */
export function stretchAt(t: number, o: StretchOptions): number[] {
  const last = lastChunkOf(o);
  const span = spanChunks(o);
  const first = span > last ? 0 : Math.min(last, Math.max(0, Math.floor(t / o.chunkSec)));
  const out: number[] = [];
  for (let k = first; k <= Math.min(last, first + span - 1); k++) out.push(k);
  return out;
}

/** True when the playhead's chunk, or one of the next `lead` chunks, isn't wanted yet. */
export function needsExtend(t: number, wanted: readonly number[], o: StretchOptions): boolean {
  const last = lastChunkOf(o);
  if (wanted.length > last) return false; // whole video already wanted
  const cur = Math.min(last, Math.max(0, Math.floor(t / o.chunkSec)));
  const lead = Math.min(2, Math.max(1, Math.floor(spanChunks(o) / 2)));
  for (let k = cur; k <= Math.min(last, cur + lead); k++) if (!wanted.includes(k)) return true;
  return false;
}
