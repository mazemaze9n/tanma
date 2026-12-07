// Minimal streaming WebM (Matroska) splitter for YouTube's DASH audio (itag 250/251, Opus).
//
// The player hands its audio SourceBuffer an init segment (EBML header + Segment header + Info +
// Tracks) followed by Clusters, but appendBuffer() boundaries do NOT line up with elements — a
// single append can hold half a Cluster. So bytes are pushed in append order and this re-splits
// the stream into whole elements: one `init` per EBML header seen, then one `cluster` per Cluster
// with its absolute start/end time (Cluster Timecode + the last block's relative timecode).
//
// Any run of clusters can then be re-assembled into a decodable file with `buildWebm()`:
// init (Segment size rewritten to "unknown", SeekHead/Cues dropped) + clusters.

export interface WebmInit {
  /** Re-assembled init bytes, safe to prepend to any subset of clusters. */
  bytes: Uint8Array;
  /** Cheap content key (length + FNV-1a) so clusters remember which init they belong to. */
  key: string;
  /** TimecodeScale in ns (Matroska default 1 000 000 = 1 ms). */
  timecodeScale: number;
}

export interface WebmCluster {
  /** Absolute start, ms. */
  startMs: number;
  /** Absolute end (start of the last block + one Opus frame), ms. */
  endMs: number;
  bytes: Uint8Array;
  initKey: string;
}

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_CLUSTER = 0x1f43b675;
const ID_INFO = 0x1549a966;
const ID_SEEKHEAD = 0x114d9b74;
const ID_CUES = 0x1c53bb6b;
const ID_TIMECODESCALE = 0x2ad7b1;
const ID_TIMECODE = 0xe7;
const ID_SIMPLEBLOCK = 0xa3;
const ID_BLOCKGROUP = 0xa0;
const ID_BLOCK = 0xa1;

/** Duration we add after the last block's timestamp: one 20 ms Opus frame. */
const LAST_FRAME_MS = 20;

interface Vint {
  value: number;
  len: number;
  unknown: boolean;
}

/** Element ID: keeps the length-marker bits (Matroska IDs are written that way). */
function readId(b: Uint8Array, p: number): { id: number; len: number } | null {
  if (p >= b.length) return null;
  const first = b[p];
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && !(first & mask)) {
    len++;
    mask >>= 1;
  }
  if (len > 4) return { id: -1, len: 1 }; // not a valid ID byte
  if (p + len > b.length) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + b[p + i];
  return { id, len };
}

/** Data-size vint. `unknown` = all value bits set (live streams / unbounded Segment). */
function readSize(b: Uint8Array, p: number): Vint | null {
  if (p >= b.length) return null;
  const first = b[p];
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && !(first & mask)) {
    len++;
    mask >>= 1;
  }
  if (len > 8) return { value: -1, len: 1, unknown: false };
  if (p + len > b.length) return null;
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[p + i];
    if (b[p + i] !== 0xff) allOnes = false;
  }
  return { value, len, unknown: allOnes };
}

function readUint(b: Uint8Array, p: number, n: number): number {
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + b[p + i];
  return v;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function fnv1a(b: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) {
    h ^= b[i];
    h = Math.imul(h, 0x01000193);
  }
  return `${b.length}-${(h >>> 0).toString(16)}`;
}

const SEGMENT_UNKNOWN = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

/** Parse a Cluster body for its Timecode and the latest block timestamp (relative). */
export function clusterTimes(cluster: Uint8Array, headerLen: number, scaleNs: number): { startMs: number; endMs: number } | null {
  let p = headerLen;
  let tc: number | null = null;
  let maxRel = 0;
  const end = cluster.length;
  const toMs = (t: number) => (t * scaleNs) / 1e6;
  while (p < end) {
    const id = readId(cluster, p);
    if (!id || id.id < 0) break;
    const sz = readSize(cluster, p + id.len);
    if (!sz || sz.value < 0 || sz.unknown) break;
    const body = p + id.len + sz.len;
    if (body + sz.value > end) break;
    if (id.id === ID_TIMECODE) {
      tc = readUint(cluster, body, sz.value);
    } else if (id.id === ID_SIMPLEBLOCK) {
      maxRel = Math.max(maxRel, blockRel(cluster, body));
    } else if (id.id === ID_BLOCKGROUP) {
      // BlockGroup → Block (0xA1)
      let q = body;
      const qe = body + sz.value;
      while (q < qe) {
        const cid = readId(cluster, q);
        if (!cid || cid.id < 0) break;
        const cs = readSize(cluster, q + cid.len);
        if (!cs || cs.value < 0) break;
        const cb = q + cid.len + cs.len;
        if (cid.id === ID_BLOCK) maxRel = Math.max(maxRel, blockRel(cluster, cb));
        q = cb + cs.value;
      }
    }
    p = body + sz.value;
  }
  if (tc == null) return null;
  return { startMs: toMs(tc), endMs: toMs(tc + maxRel) + LAST_FRAME_MS };
}

/** A (Simple)Block starts with the track number vint then a signed 16-bit relative timecode. */
function blockRel(b: Uint8Array, p: number): number {
  const track = readSize(b, p);
  if (!track) return 0;
  const q = p + track.len;
  if (q + 2 > b.length) return 0;
  const v = (b[q] << 8) | b[q + 1];
  return v & 0x8000 ? v - 0x10000 : v;
}

/**
 * Push appendBuffer() bytes in order; get whole inits/clusters out. One instance per
 * SourceBuffer (a new MediaSource / SourceBuffer = a new stream).
 */
export class WebmSplitter {
  private buf: Uint8Array = new Uint8Array(0);
  private init: WebmInit | null = null;
  /** Init pieces collected after an EBML header until the first Cluster. */
  private pendingInit: Uint8Array[] | null = null;
  private pendingScale = 1_000_000;
  /** Inside a Segment we iterate its children; before one we expect EBML/Segment headers. */
  private inSegment = false;

  constructor(
    private readonly onInit: (init: WebmInit) => void,
    private readonly onCluster: (c: WebmCluster) => void,
  ) {}

  get currentInit(): WebmInit | null {
    return this.init;
  }

  push(chunk: Uint8Array): void {
    if (!chunk.length) return;
    this.buf = this.buf.length ? concat([this.buf, chunk]) : chunk.slice();
    this.drain();
  }

  private drain(): void {
    let p = 0;
    const b = this.buf;
    for (;;) {
      const id = readId(b, p);
      if (!id) break;
      if (id.id < 0) {
        // Lost sync: skip to the next Cluster / EBML header.
        const next = this.resync(b, p + 1);
        if (next < 0) {
          p = Math.max(p, b.length - 3); // keep a possible split ID
          break;
        }
        p = next;
        continue;
      }
      const sz = readSize(b, p + id.len);
      if (!sz) break;
      const head = id.len + sz.len;

      if (id.id === ID_EBML) {
        if (sz.unknown || sz.value < 0) { p += 1; continue; }
        if (p + head + sz.value > b.length) break;
        this.pendingInit = [b.slice(p, p + head + sz.value)];
        this.pendingScale = 1_000_000;
        this.inSegment = false;
        p += head + sz.value;
        continue;
      }
      if (id.id === ID_SEGMENT) {
        // Never wait for the whole Segment: descend into it.
        if (this.pendingInit) this.pendingInit.push(SEGMENT_UNKNOWN);
        this.inSegment = true;
        p += head;
        continue;
      }
      if (id.id === ID_CLUSTER) {
        this.finishInit();
        if (sz.unknown) {
          // Unbounded cluster: it ends where the next Cluster/EBML header begins.
          const next = this.resync(b, p + head);
          if (next < 0) break;
          this.emitCluster(b.slice(p, next), head);
          p = next;
          continue;
        }
        if (p + head + sz.value > b.length) break;
        this.emitCluster(b.slice(p, p + head + sz.value), head);
        p += head + sz.value;
        continue;
      }
      // Any other element (Info, Tracks, SeekHead, Cues, Void, Tags…) — needs its full body.
      if (sz.unknown || sz.value < 0) { p += 1; continue; }
      if (p + head + sz.value > b.length) break;
      const el = b.slice(p, p + head + sz.value);
      if (this.pendingInit && this.inSegment && id.id !== ID_SEEKHEAD && id.id !== ID_CUES) {
        this.pendingInit.push(el);
        if (id.id === ID_INFO) this.pendingScale = readScale(el, head) ?? this.pendingScale;
      }
      p += head + sz.value;
    }
    this.buf = p >= b.length ? new Uint8Array(0) : b.slice(p);
  }

  private finishInit(): void {
    if (!this.pendingInit) return;
    const bytes = concat(this.pendingInit);
    this.pendingInit = null;
    const key = fnv1a(bytes);
    if (this.init?.key !== key) {
      this.init = { bytes, key, timecodeScale: this.pendingScale };
      this.onInit(this.init);
    }
  }

  private emitCluster(bytes: Uint8Array, headerLen: number): void {
    if (!this.init) return; // a cluster with no init can't be decoded — drop it
    const t = clusterTimes(bytes, headerLen, this.init.timecodeScale);
    if (!t) return;
    this.onCluster({ ...t, bytes, initKey: this.init.key });
  }

  /** Offset of the next Cluster or EBML header at/after `from`, or -1. */
  private resync(b: Uint8Array, from: number): number {
    for (let i = from; i + 4 <= b.length; i++) {
      const v = readUint(b, i, 4);
      if (v === ID_CLUSTER || v === ID_EBML) return i;
    }
    return -1;
  }
}

/** TimecodeScale (ns) from an Info element, if present. */
function readScale(info: Uint8Array, headerLen: number): number | null {
  let p = headerLen;
  while (p < info.length) {
    const id = readId(info, p);
    if (!id || id.id < 0) return null;
    const sz = readSize(info, p + id.len);
    if (!sz || sz.value < 0) return null;
    const body = p + id.len + sz.len;
    if (id.id === ID_TIMECODESCALE) return readUint(info, body, sz.value);
    p = body + sz.value;
  }
  return null;
}

/** Re-assemble a decodable WebM file: init + clusters (in time order). */
export function buildWebm(init: Uint8Array, clusters: Uint8Array[]): Uint8Array {
  return concat([init, ...clusters]);
}
