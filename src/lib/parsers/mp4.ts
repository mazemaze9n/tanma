// Dependency-free chapter extraction for MPEG-4 containers (.m4b/.m4a/.mp4/.m4v/.mov) — the
// formats audiobooks ship in. Chapters live in the `moov` box in one of two flavors, and real
// files use either (ffmpeg muxes BOTH):
//
//   1. Nero `chpl` box (moov/udta/chpl): count, then {u64 start in 100-ns units, u8 len, name}.
//      Layout per FFmpeg's mov demuxer: version(1) + flags(3) + unknown(4) + count(1).
//   2. QuickTime chapter track: a text track referenced from the audio track via
//      `trak/tref chap`; each text sample IS a chapter — its payload is the title, its
//      timestamp the start (stts/stsc/stsz/stco sample table).
//
// Only the small `moov` box plus the few-hundred-byte text samples are ever read, so a
// multi-GB file costs the same as a tiny one: top-level boxes are located by reading just
// their 16-byte headers via Blob.slice() and skipping over the payloads.
//
// Chapter ENDS are not stored — callers derive them from the next chapter's start (and the
// file's duration for the last one).

export interface Chapter {
  /** Chapter title ("" when the file's metadata has none). */
  title: string;
  /** Start time in seconds. */
  start: number;
}

const boxType = (b: Uint8Array, o: number): string =>
  String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const u16 = (b: Uint8Array, o: number): number => (b[o] << 8) | b[o + 1];
const u32 = (b: Uint8Array, o: number): number =>
  ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u64 = (b: Uint8Array, o: number): number => {
  // The only u64s read are times in 100-ns units (chpl) or box sizes. Number precision (2^53)
  // covers ~28 hours at 100-ns resolution, far past any real file, so a plain multiply is fine.
  return u32(b, o) * 4294967296 + u32(b, o + 4);
};
/** Full box = 1 version byte + 3 flags bytes before the payload. */
const FULL = 4;

/** Walk a box container's children; each visitor gets (type, payloadStart, payloadLength). */
function walkBoxes(b: Uint8Array, from: number, to: number, visit: (type: string, start: number, len: number) => void): void {
  let o = from;
  while (o + 8 <= to) {
    let size = u32(b, o);
    const type = boxType(b, o + 4);
    if (size === 1) {
      // 64-bit largesize: an extra uint64 carries the real size.
      if (o + 16 > to) break;
      size = u64(b, o + 8);
      visit(type, o + 16, Math.min(size - 16, to - (o + 16)));
      if (size < 16) break;
      o += size;
      continue;
    }
    if (size === 0) size = to - o; // "extends to the end of the container"
    if (size < 8) break; // corrupt
    visit(type, o + 8, Math.min(size - 8, to - (o + 8)));
    o += size;
  }
}

const utf8 = (b: Uint8Array, from: number, to: number): string =>
  new TextDecoder("utf-8").decode(b.subarray(from, to));

// ---------------------------------------------------------------------------
// Nero chpl
// ---------------------------------------------------------------------------

function parseChpl(b: Uint8Array, s: number, e: number): Chapter[] {
  if (e - s < 9) return [];
  const count = b[s + 8]; // u8 chapter count (ffmpeg-compatible; see module comment)
  if (count === 0 || (e - s - 9) / 9 < count) return []; // corrupt/unsupported layout
  const out: Chapter[] = [];
  let o = s + 9;
  for (let i = 0; i < count && o + 9 <= e; i++) {
    const start = u64(b, o) / 10_000_000; // 100-ns units → seconds
    o += 8;
    const len = Math.min(b[o], e - o - 1);
    o += 1;
    out.push({ title: utf8(b, o, o + len), start });
    o += len;
  }
  return out;
}

// ---------------------------------------------------------------------------
// QuickTime chapter (text) track
// ---------------------------------------------------------------------------

/** Parsed sample table: per-sample media timestamp + absolute file offset + byte size. */
interface SampleTable {
  timestamps: number[];
  offsets: number[];
  sizes: number[];
}

function parseSampleTable(b: Uint8Array, from: number, to: number): SampleTable | null {
  const stts: number[] = [], stsc: number[] = [], stco: number[] = [], stsz: number[] = [];
  let uniformSize = 0;
  walkBoxes(b, from, to, (type, s) => {
    if (type === "stts") {
      const n = Math.min(u32(b, s + FULL), (to - s - FULL - 4) / 8);
      for (let i = 0; i < n; i++) {
        stts.push(u32(b, s + FULL + 4 + i * 8)); // run: sample count
        stts.push(u32(b, s + FULL + 8 + i * 8)); // run: sample delta
      }
    } else if (type === "stsc") {
      const n = Math.min(u32(b, s + FULL), (to - s - FULL - 4) / 12);
      for (let i = 0; i < n; i++) {
        stsc.push(u32(b, s + FULL + 4 + i * 12)); // first chunk (1-based)
        stsc.push(u32(b, s + FULL + 8 + i * 12)); // samples per chunk
        void u32(b, s + FULL + 12 + i * 12); // sample description index — unused
      }
    } else if (type === "stsz") {
      uniformSize = u32(b, s + FULL);
      const count = Math.min(u32(b, s + FULL + 4), (to - s - FULL - 8) / 4);
      if (uniformSize === 0) {
        for (let i = 0; i < count; i++) stsz.push(u32(b, s + FULL + 8 + i * 4));
      } else {
        for (let i = 0; i < count; i++) stsz.push(uniformSize);
      }
    } else if (type === "stco") {
      const n = Math.min(u32(b, s + FULL), (to - s - FULL - 4) / 4);
      for (let i = 0; i < n; i++) stco.push(u32(b, s + FULL + 4 + i * 4));
    } else if (type === "co64") {
      const n = Math.min(u32(b, s + FULL), (to - s - FULL - 4) / 8);
      for (let i = 0; i < n; i++) stco.push(u64(b, s + FULL + 4 + i * 8));
    }
  });
  if (!stco.length || !stsz.length || !stts.length) return null;

  // stsc runs → samples-per-chunk for every chunk index (chunks with no entry inherit the
  // previous run, which is exactly what a "first_chunk" run means).
  const perChunk: number[] = [];
  const runs = stsc.length / 2; // two entries per run: (firstChunk, samplesPerChunk)
  for (let run = 0; run < runs; run++) {
    const firstChunk = stsc[run * 2], count = stsc[run * 2 + 1];
    const nextFirst = run + 1 < runs ? stsc[(run + 1) * 2] : Infinity;
    for (let chunk = firstChunk; chunk < nextFirst && chunk - 1 < stco.length; chunk++) perChunk[chunk - 1] = count;
  }

  const n = stsz.length;
  const timestamps = new Array<number>(n);
  let t = 0;
  for (let i = 0, run = 0; i < n; run += 2) {
    const cnt = stts[run] ?? 0, delta = stts[run + 1] ?? 0;
    for (let k = 0; k < cnt && i < n; k++, i++) { timestamps[i] = t; t += delta; }
    if (cnt === 0) break; // guard against a zero-length run looping forever
  }

  const offsets = new Array<number>(n);
  for (let chunk = 0, si = 0; chunk < perChunk.length && si < n; chunk++) {
    let off = stco[chunk] ?? 0;
    for (let k = 0; k < perChunk[chunk] && si < n; k++, si++) {
      offsets[si] = off;
      off += stsz[si];
    }
  }
  return { timestamps, offsets, sizes: stsz };
}

/** A text sample: u16BE byte length + the text (UTF-8, or UTF-16 with a BOM) + optional
 *  trailing boxes like `encd` (which only declares the encoding) — length-prefix, so we never
 *  need to parse those. */
function decodeTextSample(bytes: Uint8Array): string {
  if (bytes.length < 2) return "";
  const len = Math.min(u16(bytes, 0), bytes.length - 2);
  const text = bytes.subarray(2, 2 + len);
  if (text[0] === 0xef && text[1] === 0xbb && text[2] === 0xbf) return utf8(text, 3, text.length);
  if (text[0] === 0xfe && text[1] === 0xff) return new TextDecoder("utf-16be").decode(text.subarray(2));
  if (text[0] === 0xff && text[1] === 0xfe) return new TextDecoder("utf-16le").decode(text.subarray(2));
  return utf8(text, 0, text.length);
}

// ---------------------------------------------------------------------------

interface Track {
  id: number;
  handler: string; // "soun" | "vide" | "text" | "sbtl" | ...
  timescale: number;
  mediaTime: number; // edts/elst presentation offset (media-time units)
  stbl?: [number, number]; // stbl payload bounds within the moov bytes
  chapRefs: number[]; // track ids referenced by this track's `tref chap`
}

/** Locate and read the `moov` box (or null when absent/not an MP4 container). Only box headers
 *  are read while walking — the huge `mdat` is skipped by size, so moov-at-the-end files cost
 *  nothing extra. */
async function readMoov(file: Blob): Promise<Uint8Array | null> {
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (head.length < 8 || boxType(head, 4) !== "ftyp") return null; // not an MP4 box container

  let off = 0;
  while (off + 8 <= file.size) {
    const h = new Uint8Array(await file.slice(off, off + 16).arrayBuffer());
    if (h.length < 8) break;
    let size = u32(h, 0);
    if (size === 1) {
      if (h.length < 16) break;
      size = u64(h, 8);
      if (size < 16 || size > file.size - off) break;
      if (boxType(h, 12) === "moov") return readSlice(file, off + 16, size - 16);
      off += size;
      continue;
    }
    if (size === 0) size = file.size - off;
    if (size < 8) break;
    if (boxType(h, 4) === "moov") return readSlice(file, off + 8, Math.min(size - 8, file.size - (off + 8)));
    off += size;
  }
  return null;
}

/** Slice-read with a sanity cap — moov is metadata, normally well under 1 MB. */
async function readSlice(file: Blob, at: number, size: number): Promise<Uint8Array | null> {
  if (size <= 0 || size > 32 * 1024 * 1024) return null; // corrupt size, or refuse to OOM
  return new Uint8Array(await file.slice(at, at + size).arrayBuffer());
}

/** Extract chapter titles+starts from an MP4-family container. Returns [] when the file has no
 *  chapters — or isn't MP4 at all; callers don't need to pre-check the extension. */
export async function extractMp4Chapters(file: Blob): Promise<Chapter[]> {
  const b = await readMoov(file);
  if (!b) return [];

  const tracks: Track[] = [];
  let chpl: Chapter[] | null = null;
  walkBoxes(b, 0, b.length, (type, start, len) => {
    if (type === "trak") tracks.push(parseTrak(b, start, start + len));
    else if (type === "udta") {
      walkBoxes(b, start, start + len, (t2, s2, l2) => {
        if (t2 === "chpl") chpl = parseChpl(b, s2, s2 + l2);
      });
    }
  });

  // The chapter track is the one the AUDIO track's `tref chap` points at. If nothing is
  // referenced (some muxers omit tref), any lone text track in a file WITHOUT a video track is
  // treated as chapters — in an audio-only file that's the convention; in a movie it would
  // misread a subtitle track as chapters.
  const audio = tracks.find((t) => t.handler === "soun");
  const hasVideo = tracks.some((t) => t.handler === "vide");
  const referenced = audio ? new Set(audio.chapRefs) : new Set<number>();
  const textTracks = tracks.filter(
    (t) => (t.handler === "text" || t.handler === "sbtl") && (referenced.has(t.id) || (!referenced.size && !hasVideo)),
  );

  const fromQt: Chapter[] = [];
  for (const t of textTracks) {
    if (!t.stbl) continue;
    const table = parseSampleTable(b, t.stbl[0], t.stbl[1]);
    if (!table) continue;
    for (let i = 0; i < table.sizes.length; i++) {
      // The samples live out in `mdat`, not in the moov bytes we hold — slice-read each one
      // (a chapter title is a few dozen bytes).
      const bytes = new Uint8Array(await file.slice(table.offsets[i], table.offsets[i] + table.sizes[i]).arrayBuffer());
      const start = Math.max(0, (table.timestamps[i] - t.mediaTime) / t.timescale);
      fromQt.push({ title: decodeTextSample(bytes), start });
    }
  }

  // Both flavors are usually present and identical; keep the longer list (tie → QuickTime,
  // whose timestamps come from the actual sample table rather than rounded 100-ns units).
  // (`nero` alias: TS can't see the closure assignment above and narrows `chpl` to null.)
  const nero = chpl as Chapter[] | null;
  const out = nero && nero.length > fromQt.length ? nero : fromQt;
  return out.filter((c) => Number.isFinite(c.start) && c.start >= 0).sort((a, z) => a.start - z.start);
}

function parseTrak(b: Uint8Array, from: number, to: number): Track {
  const t: Track = { id: 0, handler: "", timescale: 0, mediaTime: 0, chapRefs: [] };
  walkBoxes(b, from, to, (type, start, len) => {
    if (type === "tkhd") {
      // version decides ctime/mtime width: v0 = 4+4 bytes, v1 = 8+8 — track id follows them.
      const v = b[start];
      if (v <= 1) t.id = u32(b, start + FULL + (v === 1 ? 16 : 8));
    } else if (type === "tref") {
      walkBoxes(b, start, start + len, (t2, s2, l2) => {
        if (t2 === "chap") for (let o = s2; o + 4 <= s2 + l2; o += 4) t.chapRefs.push(u32(b, o));
      });
    } else if (type === "mdia") {
      walkBoxes(b, start, start + len, (t2, s2, l2) => {
        if (t2 === "hdlr") t.handler = boxType(b, s2 + FULL + 4); // preDefined(4), then handler type
        else if (t2 === "mdhd") {
          const v = b[s2];
          if (v <= 1) t.timescale = u32(b, s2 + FULL + (v === 1 ? 16 : 8));
        } else if (t2 === "minf") {
          walkBoxes(b, s2, s2 + l2, (t3, s3, l3) => {
            if (t3 === "stbl") t.stbl = [s3, s3 + l3];
          });
        }
      });
    } else if (type === "edts") {
      walkBoxes(b, start, start + len, (t2, s2) => {
        // Presentation time = media time − elst media_time (first entry, which is the only one
        // that matters for a chapter track — all its samples share the single edit's offset).
        if (t2 === "elst" && u32(b, s2 + FULL) > 0) {
          const v = b[s2];
          const entryAt = s2 + FULL + 4;
          t.mediaTime = v === 1 ? u64(b, entryAt + 8) : u32(b, entryAt + 4);
        }
      });
    }
  });
  return t;
}

// ---------------------------------------------------------------------------
// Cover art (moov/udta/meta/ilst/covr — iTunes-style metadata, what audiobook vendors embed)
// ---------------------------------------------------------------------------

export interface CoverArt {
  bytes: Uint8Array;
  mime: string;
}

/** The `data` box inside an ilst item declares its type in the flags: 13 = JPEG, 14 = PNG,
 *  15 = GIF, 0 = unspecified (sniff the magic bytes instead). */
function sniffImageMime(bytes: Uint8Array, dataType: number): string {
  if (dataType === 13) return "image/jpeg";
  if (dataType === 14) return "image/png";
  if (dataType === 15) return "image/gif";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  return "image/jpeg"; // iTunes covr is a JPEG in the overwhelming majority of type-0 files
}

/** ilst is a tree of item boxes, each holding one or more `data` boxes; only the `covr` item
 *  interests us. udta/meta (+4 version/flags) / ilst are the levels to descend through — some
 *  muxers put meta straight under moov instead of under udta, hence udta OR meta OR ilst. */
function findCovr(b: Uint8Array, from: number, to: number): CoverArt | null {
  let found: CoverArt | null = null;
  walkBoxes(b, from, to, (type, s, len) => {
    if (found) return;
    if (type === "udta" || type === "ilst") found = findCovr(b, s, s + len);
    else if (type === "meta") found = findCovr(b, s + FULL, s + len); // full box: skip ver/flags
    else if (type === "covr") {
      walkBoxes(b, s, s + len, (t2, s2, l2) => {
        if (t2 === "data" && l2 > 8) {
          const bytes = b.slice(s2 + 8, s2 + l2);
          found = { bytes, mime: sniffImageMime(bytes, u32(b, s2) & 0xffffff) };
        }
      });
    }
  });
  return found;
}

/** Extract the embedded cover art from an MP4-family container (null when there is none). */
export async function extractMp4CoverArt(file: Blob): Promise<CoverArt | null> {
  const b = await readMoov(file);
  return b ? findCovr(b, 0, b.length) : null;
}
