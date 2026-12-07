// Unit tests for lib/parsers/mp4 — chapter extraction from .m4b/.m4a/.mp4 containers.
// Fixtures are synthesized box-by-box (plus the real ffmpeg-generated test/sample-audiobook.m4b),
// passed in as Blobs — the parser only uses Blob.slice(), so it runs in plain node.
// Run: node scripts/test-mp4chapters.mjs
import * as esbuild from "esbuild";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(tmpdir(), "tnm-mp4-"));
const { code } = await esbuild.transform(await readFile(resolve(root, "src/lib/parsers/mp4.ts"), "utf8"), { loader: "ts", format: "esm" });
const out = join(dir, "mp4.mjs");
await writeFile(out, code);
const P = await import(pathToFileURL(out).href);

let failures = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? "  ✅" : "  ❌"} ${name}`);
  if (!ok) {
    console.log("     got :", JSON.stringify(got));
    console.log("     want:", JSON.stringify(want));
    failures++;
  }
};

// ---- MP4 box builder ----------------------------------------------------------------------
const enc = (s) => new TextEncoder().encode(s);
const cat = (...a) => {
  const A = a.map((x) => (x instanceof Uint8Array ? x : new Uint8Array(x)));
  const n = A.reduce((s, x) => s + x.length, 0);
  const o = new Uint8Array(n);
  let p = 0;
  for (const x of A) { o.set(x, p); p += x.length; }
  return o;
};
const u32b = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
const u16b = (n) => new Uint8Array([(n >> 8) & 0xff, n & 0xff]);
const u64b = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n)); return b; };
const box = (type, ...payload) => {
  const body = cat(...payload);
  return cat(u32b(body.length + 8), enc(type), body);
};

/** A text chapter sample as muxers write it: u16BE length + text (+ optional trailing box). */
const textSample = (title) => cat(u16b(enc(title).length), enc(title), box("encd", u32b(0x100)));

// chpl: version(1)+flags(3), unknown u32, u8 count, then {u64 start in 100ns, u8 len, name}.
const chpl = (chapters) =>
  box("chpl", new Uint8Array([1, 0, 0, 0]), u32b(0), new Uint8Array([chapters.length]),
    ...chapters.map((c) => cat(u64b(Math.round(c.start * 10_000_000)), new Uint8Array([enc(c.title).length]), enc(c.title))));

/** tkhd/mdhd v0 payload: ver/flags(4) + ctime(4) + mtime(4) — id/timescale follow. */
const tkhd = (id) => box("tkhd", new Uint8Array(12), u32b(id));
const mdhd = (timescale) => box("mdhd", new Uint8Array(12), u32b(timescale), u32b(0), u16b(0x55c4), u16b(0));
const hdlr = (subtype) => box("hdlr", u32b(0), u32b(0), enc(subtype), u32b(0), u32b(0), u32b(0), enc("Handler"));

const audioTrack = (id, chapId) =>
  box("trak", tkhd(id), ...(chapId == null ? [] : [box("tref", box("chap", u32b(chapId)))]),
    box("mdia", mdhd(44100), hdlr("soun"), box("minf", box("stbl", box("stsd", u32b(0), u32b(0))))));

/** QuickTime chapter text track: samples (all in chunk 1) start at `chunkOffset`. */
const qtTrack = (id, timescale, delta, sizes, chunkOffset) =>
  box("trak", tkhd(id),
    box("mdia", mdhd(timescale), hdlr("text"),
      box("minf", box("stbl",
        box("stsd", u32b(0), u32b(1), box("text", new Uint8Array(32))),
        box("stts", u32b(0), u32b(1), u32b(sizes.length), u32b(delta)),
        box("stsc", u32b(0), u32b(1), u32b(1), u32b(sizes.length), u32b(1)),
        box("stsz", u32b(0), u32b(0), u32b(sizes.length), ...sizes.map(u32b)),
        box("stco", u32b(0), u32b(1), u32b(chunkOffset)),
      )),
    ));

const CHAPTERS = [
  { title: "Chapter One", start: 0 },
  { title: "第二章 Second", start: 2 }, // UTF-8 titles must survive the round-trip
  { title: "Chapter Three", start: 4 },
];

/**
 * Assemble a file: [ftyp][mdat header][fake audio][chapter samples][moov]. moov sits at the END
 * (the walk must skip mdat purely by size). `tracks` is a factory because the chapter samples'
 * file offset isn't known until ftyp/mdat headers are laid out.
 */
function buildFile({ tracks = () => [], udta = [], mdatLen = 64, largesizeMdat = false }) {
  const samples = cat(...CHAPTERS.map((c) => textSample(c.title)));
  const ftyp = box("ftyp", enc("M4A "), u32b(0), enc("M4A mp42isom"));
  const mdatSize = 8 + mdatLen + samples.length;
  const mdatHeader = largesizeMdat ? cat(u32b(1), enc("mdat"), u64b(16 + mdatLen + samples.length)) : cat(u32b(mdatSize), enc("mdat"));
  const chunkOffset = ftyp.length + mdatHeader.length + mdatLen;
  const sizes = CHAPTERS.map((c) => textSample(c.title).length);
  const moov = box("moov", ...tracks(chunkOffset, sizes), ...(udta.length ? [box("udta", ...udta)] : []));
  return asFile(cat(ftyp, mdatHeader, new Uint8Array(mdatLen), samples, moov));
}
const asFile = (bytes) => new Blob([bytes], { type: "audio/mp4" });

console.log("\nnot an MP4 / no chapters");
{
  eq("garbage returns []", await P.extractMp4Chapters(asFile(enc("this is not an mp4 file"))), []);
  const noChapters = cat(box("ftyp", enc("isom")), box("moov", box("mvhd", new Uint8Array(100))));
  eq("mp4 without chapters returns []", await P.extractMp4Chapters(asFile(noChapters)), []);
}

console.log("\nNero chpl only");
{
  eq("titles + starts", await P.extractMp4Chapters(buildFile({ tracks: (o, sizes) => [audioTrack(1, 2), qtTrack(2, 1000, 2000, sizes, o)], udta: [chpl(CHAPTERS)] })), CHAPTERS);
  eq("…with the QT track REMOVED too", await P.extractMp4Chapters(buildFile({ tracks: () => [audioTrack(1, 2)], udta: [chpl(CHAPTERS)] })), CHAPTERS);
}

console.log("\nQuickTime chapter track only (no chpl)");
{
  const got = await P.extractMp4Chapters(buildFile({ tracks: (o, sizes) => [audioTrack(1, 2), qtTrack(2, 1000, 2000, sizes, o)] }));
  eq("titles + starts from the sample table", got, CHAPTERS);
}

console.log("\nno tref chap, audio-only file — lone text track is chapters by convention");
{
  // tkhd id 1 on BOTH traks (no referenced ids to match), no video track anywhere.
  const got = await P.extractMp4Chapters(buildFile({ tracks: (o, sizes) => [audioTrack(1, null), qtTrack(1, 1000, 2000, sizes, o)] }));
  eq("unreferenced text track in an audio-only file still becomes chapters", got, CHAPTERS);
}

console.log("\nsubtitle track of a VIDEO file must NOT become chapters");
{
  // Same lone text track, but a video track exists → the fallback is off (a movie's subtitle
  // lines would otherwise be misread as chapter titles).
  const videTrack = box("trak", tkhd(9), box("mdia", mdhd(1000), hdlr("vide"), box("minf", box("stbl", box("stsd", u32b(0), u32b(0))))));
  const got = await P.extractMp4Chapters(buildFile({ tracks: (o, sizes) => [videTrack, audioTrack(1, 99), qtTrack(1, 1000, 2000, sizes, o)] }));
  eq("no chapters when a video track exists and nothing is referenced", got, []);
}

console.log("\nboth flavors present (what ffmpeg muxes)");
{
  const mk = (o, sizes) => [audioTrack(1, 2), qtTrack(2, 1000, 2000, sizes, o)];
  eq("tie → QuickTime timestamps", await P.extractMp4Chapters(buildFile({ tracks: mk, udta: [chpl(CHAPTERS)] })), CHAPTERS);

  // A chpl with MORE entries wins — the longer list is the better-curated one.
  const longer = [...CHAPTERS, { title: "Bonus", start: 6 }];
  eq("longer chpl wins over shorter QT track", await P.extractMp4Chapters(buildFile({ tracks: mk, udta: [chpl(longer)] })), longer);
}

console.log("\nlargeness + layout");
{
  // 64-bit largesize mdat with a big fake payload — the top-level walk must skip it by size.
  const got = await P.extractMp4Chapters(buildFile({
    tracks: (o, sizes) => [audioTrack(1, 2), qtTrack(2, 1000, 2000, sizes, o)],
    udta: [chpl(CHAPTERS)], mdatLen: 5_000_000, largesizeMdat: true,
  }));
  eq("64-bit mdat skip finds moov chapters", got, CHAPTERS);

  // Samples packed directly into mdat's payload (no fake audio before them).
  const packed = await P.extractMp4Chapters(buildFile({
    tracks: (o, sizes) => [audioTrack(1, 2), qtTrack(2, 1000, 2000, sizes, o)],
    mdatLen: 0,
  }));
  eq("samples at the very start of mdat", packed, CHAPTERS);
}

console.log("\nreal ffmpeg-generated fixture");
{
  const buf = await readFile(resolve(root, "test/sample-audiobook.m4b"));
  const got = await P.extractMp4Chapters(new Blob([buf]));
  eq("3 chapters", got.length, 3);
  eq("titles", got.map((c) => c.title), ["Chapter One", "第二章 Second", "Chapter Three"]);
  eq("starts", got.map((c) => c.start), [0, 2, 4]);
  const art = await P.extractMp4CoverArt(new Blob([buf]));
  eq("fixture cover extracted", art?.mime, "image/png");
  eq("…and it's a real PNG (magic bytes)", [art?.bytes?.[0], art?.bytes?.[1], art?.bytes?.[2], art?.bytes?.[3]], [0x89, 0x50, 0x4e, 0x47]);
}

console.log("\ncover art (extractMp4CoverArt)");
{
  const JPEG = [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3];
  const PNG = [0x89, 0x50, 0x4e, 0x47, 9, 9];
  const meta = (covr) => box("meta", new Uint8Array(4), box("hdlr", u32b(0), u32b(0), enc("mdir"), u32b(0), enc("appl")), box("ilst", covr));
  const covr = (bytes, dataType) => box("covr", box("data", new Uint8Array([0, 0, 0, dataType]), u32b(0), new Uint8Array(bytes)));

  const withCover = buildFile({ tracks: (o, sizes) => [audioTrack(1, 2), qtTrack(2, 1000, 2000, sizes, o)], udta: [meta(covr(JPEG, 13)), chpl(CHAPTERS)] });
  const art = await P.extractMp4CoverArt(withCover);
  eq("jpeg data type 13", art?.mime, "image/jpeg");
  eq("bytes intact", [...(art?.bytes ?? [])], JPEG);
  eq("chapters unaffected by a cover in the same udta", await P.extractMp4Chapters(withCover), CHAPTERS);

  const png = await P.extractMp4CoverArt(buildFile({ tracks: () => [audioTrack(1, 2)], udta: [meta(covr(PNG, 14))] }));
  eq("png data type 14", png?.mime, "image/png");

  const implicit = await P.extractMp4CoverArt(buildFile({ tracks: () => [audioTrack(1, 2)], udta: [meta(covr(JPEG, 0))] }));
  eq("type 0 sniffs jpeg magic", implicit?.mime, "image/jpeg");

  const none = await P.extractMp4CoverArt(buildFile({ tracks: () => [audioTrack(1, 2)], udta: [chpl(CHAPTERS)] }));
  eq("no covr → null", none, null);

  // meta directly under moov (no udta) — some muxers do this.
  const moovMeta = cat(box("ftyp", enc("isom")), box("moov", box("meta", new Uint8Array(4), box("ilst", covr(PNG, 0)))));
  const direct = await P.extractMp4CoverArt(asFile(moovMeta));
  eq("meta directly under moov found", direct?.mime, "image/png");
}

console.log(failures === 0 ? "\nMP4 CHAPTERS: ALL TESTS PASS ✅" : `\n${failures} TEST(S) FAILED ❌`);
process.exit(failures === 0 ? 0 : 1);
