// Unit tests for AI-subtitle plumbing: WebM splitting, chunk planning, segment→cue conversion.
// Run: node scripts/test-stt.mjs
import * as esbuild from "esbuild";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(tmpdir(), "tnm-stt-"));
async function load(rel) {
  const out = join(dir, rel.replace(/[\\/]/g, "_") + ".mjs");
  await esbuild.build({ entryPoints: [resolve(root, rel)], bundle: true, format: "esm", platform: "neutral", outfile: out, logLevel: "silent" });
  return import(pathToFileURL(out).href);
}
const { WebmSplitter, buildWebm } = await load("src/lib/webm.ts");
const plan = await load("src/lib/stt/plan.ts");
const cues = await load("src/lib/stt/cues.ts");

let failures = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? "  ✅" : "  ❌"} ${name}`);
  if (!ok) { console.log("     got :", JSON.stringify(got)); console.log("     want:", JSON.stringify(want)); failures++; }
};
const ok = (name, cond) => eq(name, !!cond, true);

// ---------------------------------------------------------------- synthetic WebM
const u8 = (...a) => Uint8Array.from(a.flat());
const size = (n) => (n < 0x7f ? [0x80 | n] : [0x40 | (n >> 8), n & 0xff]); // 1- or 2-byte vint
const el = (idBytes, body) => u8(idBytes, size(body.length), [...body]);
const uint = (v, n) => Array.from({ length: n }, (_, i) => (v >> (8 * (n - 1 - i))) & 0xff);
const ebml = el([0x1a, 0x45, 0xdf, 0xa3], u8(el([0x42, 0x82], u8([..."webm"].map((c) => c.charCodeAt(0))))));
const segHead = u8([0x18, 0x53, 0x80, 0x67], [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
const seekHead = el([0x11, 0x4d, 0x9b, 0x74], u8([0xec, 0x81, 0x00]));
const info = el([0x15, 0x49, 0xa9, 0x66], el([0x2a, 0xd7, 0xb1], u8(uint(1000000, 3))));
const tracks = el([0x16, 0x54, 0xae, 0x6b], u8([0xae, 0x83, 0xd7, 0x81, 0x01]));
const block = (rel) => el([0xa3], u8([0x81], uint(rel & 0xffff, 2), [0x80], Array(30).fill(7)));
const cluster = (tcMs, rels) => el([0x1f, 0x43, 0xb6, 0x75], u8([...el([0xe7], u8(uint(tcMs, 4)))], ...rels.map((r) => [...block(r)])));
const stream = u8([...ebml], [...segHead], [...seekHead], [...info], [...tracks],
  [...cluster(590001, [0, 20, 9980])], [...cluster(600001, [0, 5000, 9980])], [...cluster(610001, [0, 9980])]);

console.log("WebmSplitter");
for (const step of [stream.length, 7, 1, 33]) {
  const inits = [];
  const out = [];
  const sp = new WebmSplitter((i) => inits.push(i), (c) => out.push(c));
  for (let i = 0; i < stream.length; i += step) sp.push(stream.subarray(i, i + step));
  eq(`chunk size ${step}: one init`, inits.length, 1);
  eq(`chunk size ${step}: clusters' start/end`, out.map((c) => [c.startMs, c.endMs]), [[590001, 600001], [600001, 610001], [610001, 620001]]);
  if (step === 7) {
    const init = inits[0].bytes;
    ok("init drops SeekHead", !Buffer.from(init).includes(Buffer.from([0x11, 0x4d, 0x9b, 0x74])));
    ok("init keeps Info + Tracks", Buffer.from(init).includes(Buffer.from(info)) && Buffer.from(init).includes(Buffer.from(tracks)));
    ok("init Segment size is 'unknown'", Buffer.from(init).includes(Buffer.from(segHead)));
    const file = buildWebm(init, out.slice(1).map((c) => c.bytes));
    eq("rebuilt file = init + chosen clusters", file.length, init.length + out[1].bytes.length + out[2].bytes.length);
  }
}
{
  // A second init mid-stream (player rebuilt its MediaSource) is reported, and later clusters use it.
  const inits = [];
  const out = [];
  const sp = new WebmSplitter((i) => inits.push(i), (c) => out.push(c));
  const info2 = info;
  const tracks2 = el([0x16, 0x54, 0xae, 0x6b], u8([0xae, 0x83, 0xd7, 0x81, 0x02]));
  sp.push(stream);
  sp.push(u8([...ebml], [...segHead], [...info2], [...tracks2], [...cluster(620001, [0])]));
  eq("format switch → second init", inits.length, 2);
  eq("cluster after switch carries new init key", out[out.length - 1].initKey, inits[1].key);
}

// ---------------------------------------------------------------- planning
console.log("plan");
const C = (s, e, k = "a") => ({ start: s, end: e, initKey: k });
const tenSec = (from, to, k) => Array.from({ length: (to - from) / 10 }, (_, i) => C(from + i * 10, from + i * 10 + 10, k));
const opts = { chunkSec: 300, padSec: 10, duration: 1440, rangeStart: 0, rangeEnd: 1440 };
eq("chunk count for 24 min", plan.chunkCount(opts), 5);
eq("chunks in a sub-range", plan.chunksInRange({ ...opts, rangeStart: 290, rangeEnd: 610 }), [0, 1, 2]);
eq("chunk 1 not ready without padding", plan.planChunk(1, tenSec(300, 600), opts), null);
const p1 = plan.planChunk(1, tenSec(280, 620), opts);
eq("chunk 1 ready with ±10 s → audioStart 290", [p1?.audioStart, p1?.clusters.length], [290, 32]);
eq("hole → not ready", plan.planChunk(1, [...tenSec(280, 400), ...tenSec(420, 620)], opts), null);
eq("init switch inside chunk → not ready", plan.planChunk(1, [...tenSec(280, 450, "a"), ...tenSec(450, 620, "b")], opts), null);
eq("duplicate clusters from two workers are merged", plan.dedupeClusters([C(0, 10), C(0, 10), C(10, 20)]).length, 2);
const last = plan.planChunk(4, tenSec(1190, 1440), opts);
eq("last chunk ends at the video end", last?.ownEnd, 1440);
eq("first chunk needs no pre-padding", plan.planChunk(0, tenSec(0, 310), opts)?.audioStart, 0);

// Rolling stretches: 14-min video, 300 s chunks → chunks 0..2.
{
  const o14 = { chunkSec: 300, duration: 840, maxAheadSec: 600 };
  eq("stretch: 10-min cap on a 14-min video → 2 chunks from the playhead", plan.stretchAt(0, o14), [0, 1]);
  eq("stretch: from mid-video", plan.stretchAt(650, o14), [2]);
  eq("stretch: video shorter than the cap → whole video", plan.stretchAt(500, { ...o14, maxAheadSec: 3600 }), [0, 1, 2]);
  eq("extend: not needed at the start", plan.needsExtend(10, [0, 1], o14), false);
  eq("extend: needed approaching the end of the stretch", plan.needsExtend(320, [0, 1], o14), true);
  eq("extend: never once the whole video is wanted", plan.needsExtend(800, [0, 1, 2], o14), false);
  eq("extend: needed after seeking past the stretch", plan.needsExtend(700, [0, 1], o14), true);
  const oLong = { chunkSec: 300, duration: 7200, maxAheadSec: 3600 }; // 2 h video, 60-min stretches
  eq("long: stretch is 12 chunks", plan.stretchAt(0, oLong).length, 12);
  const w = plan.stretchAt(0, oLong);
  eq("long: no extend 30 min in", plan.needsExtend(1800, w, oLong), false);
  eq("long: extend within 2 chunks of the end (50 min in)", plan.needsExtend(3000, w, oLong), true);
  eq("long: next stretch starts at the playhead's chunk", plan.stretchAt(3000, oLong)[0], 10);
  eq("long: extend after seeking backwards before the stretch", plan.needsExtend(100, plan.stretchAt(3600, oLong), oLong), true);
  eq("cap below one chunk still makes progress", plan.stretchAt(0, { chunkSec: 300, duration: 7200, maxAheadSec: 60 }), [0]);
}
eq("priority: playhead chunk, then ahead, then behind", plan.priorityOrder([0, 1, 2, 3, 4], 650, 300), [2, 3, 4, 1, 0]);
eq("slices for 24 min, 3 workers", plan.slices(0, 1440, 3, 120), [{ start: 0, end: 480 }, { start: 480, end: 960 }, { start: 960, end: 1440 }]);
// (300 s chunks: chunk 1 needs [290, 610], chunk 2 needs [590, 910])
eq("missing: nothing captured → whole padded span", plan.missingRanges([1, 2], [], opts), [{ start: 290, end: 910 }]);
eq("missing: hole in the middle + tail", plan.missingRanges([1], [...tenSec(280, 300), ...tenSec(330, 400)], opts), [{ start: 300, end: 330 }, { start: 400, end: 610 }]);
eq("missing: fully covered → none", plan.missingRanges([1], tenSec(280, 620), opts), []);
eq("short range → one slice", plan.slices(100, 200, 3, 120), [{ start: 100, end: 200 }]);

// ---------------------------------------------------------------- cues
console.log("cues");
const segs = [
  { start: 5, end: 8, text: " こんにちは。", no_speech_prob: 0.01, avg_logprob: -0.2 },
  { start: 9, end: 11, text: "ご視聴ありがとうございました", no_speech_prob: 0.2, avg_logprob: -0.3 },
  { start: 12, end: 14, text: "えっと", no_speech_prob: 0.9, avg_logprob: -1.5 },
  { start: 15, end: 16, text: "ああああああああ", compression_ratio: 3.1 },
  { start: 300, end: 302, text: "次のチャンク", no_speech_prob: 0 },
];
eq("junk filtered, offset applied, owned window kept",
  cues.segmentsToCues(segs, { offset: 290, keepStart: 290, keepEnd: 590 }).map((c) => [c.start, c.end, c.text]),
  [[295, 298, "こんにちは。"]]);
const long = "今日はとてもいい天気ですね。散歩に行きましょうか。それとも家でゆっくり映画を見ますか？";
const split = cues.splitText(long, 20);
ok("long text split at sentence ends, each ≤ 20", split.length === 3 && split.every((p) => [...p].length <= 20));
eq("split keeps every character", split.join(""), long);
const timed = cues.segmentsToCues([{ start: 0, end: 9, text: long }], { offset: 0, keepStart: 0, keepEnd: 10, maxChars: 20 });
ok("split cue times are contiguous and span the segment", timed.length === 3 && timed[0].start === 0 && Math.abs(timed[2].end - 9) < 1e-9 && timed[1].start === timed[0].end);
eq("hard-wrap with no punctuation", cues.splitText("あ".repeat(45), 20).map((p) => p.length), [20, 20, 5]);
eq("exact repeat collapses into previous cue",
  cues.segmentsToCues([{ start: 0, end: 1, text: "はい" }, { start: 1, end: 2, text: "はい" }], { offset: 0, keepStart: 0, keepEnd: 10 }).map((c) => [c.start, c.end]),
  [[0, 2]]);
eq("mergeCues orders + renumbers", cues.mergeCues([[{ start: 5, end: 6, text: "b" }], [{ start: 1, end: 2, text: "a" }]]).map((c) => [c.id, c.text]), [[0, "a"], [1, "b"]]);

// ---------------------------------------------------------------- SABR format choice
console.log("sabr");
{
  const out = join(dir, "sabr-pick.mjs");
  await esbuild.build({
    stdin: { contents: `export { pickAudioFormat } from "./src/content/aisubs/sabrDownload.ts"; export { buildSabrFormat } from "googlevideo/utils";`, resolveDir: root, loader: "ts" },
    bundle: true, format: "esm", platform: "browser", outfile: out, logLevel: "silent",
  });
  const { pickAudioFormat, buildSabrFormat } = await import(pathToFileURL(out).href);
  // Shapes as they appear in a YouTube player response's streamingData.adaptiveFormats.
  const raw = [
    { itag: 248, mimeType: 'video/webm; codecs="vp9"', bitrate: 2600000, width: 1920, height: 1080, lastModified: "1700000000000001", approxDurationMs: "1440000", quality: "hd1080", qualityLabel: "1080p", fps: 30 },
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000, lastModified: "1700000000000002", approxDurationMs: "1440000", audioQuality: "AUDIO_QUALITY_MEDIUM", audioChannels: 2 },
    { itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 140000, lastModified: "1700000000000003", approxDurationMs: "1440000", audioQuality: "AUDIO_QUALITY_MEDIUM", audioChannels: 2 },
    { itag: 249, mimeType: 'audio/webm; codecs="opus"', bitrate: 56000, lastModified: "1700000000000004", approxDurationMs: "1440000", audioQuality: "AUDIO_QUALITY_LOW", audioChannels: 2 },
  ];
  const fmts = raw.map((f) => buildSabrFormat(f));
  eq("buildSabrFormat marks audio-only tracks", fmts.map((f) => [f.itag, f.hasAudio, f.hasVideo]), [[248, false, true], [140, true, false], [251, true, false], [249, true, false]]);
  eq("picks lowest-bitrate WebM/Opus audio (itag 249)", pickAudioFormat(fmts)?.itag, 249);
  eq("no WebM audio → none", pickAudioFormat(fmts.filter((f) => !/webm/.test(f.mimeType ?? "") || f.hasVideo))?.itag, undefined);

  // Stream lifecycle with the real library (network never answers): cancelling the unused video
  // stream must NOT be done — it aborts the whole SabrStream — while draining it is harmless.
  const out2 = join(dir, "sabr-life.mjs");
  await esbuild.build({
    stdin: { contents: `export { drain } from "./src/content/aisubs/sabrDownload.ts"; export { SabrStream } from "googlevideo/sabr-stream"; export { EnabledTrackTypes, buildSabrFormat } from "googlevideo/utils";`, resolveDir: root, loader: "ts" },
    bundle: true, format: "esm", platform: "browser", outfile: out2, logLevel: "silent",
  });
  const L = await import(pathToFileURL(out2).href);
  const lifeFormats = raw.map((f) => L.buildSabrFormat(f));
  const audioErrored = async (handleVideo) => {
    const stream = new L.SabrStream({
      videoId: "x", fetchFunction: () => new Promise(() => {}), serverAbrStreamingUrl: "https://x.googlevideo.com/videoplayback?sabr=1",
      videoPlaybackUstreamerConfig: "AA==", clientInfo: { clientName: 1, clientVersion: "2.0" }, formats: lifeFormats,
    });
    stream.on("error", () => {});
    const s = stream.start({ audioFormat: lifeFormats[3], enabledTrackTypes: L.EnabledTrackTypes.AUDIO_ONLY, startTimeMs: 0, isPostLiveDvr: false, maxRetries: 0 });
    handleVideo(s.videoStream);
    const reader = s.audioStream.getReader();
    const res = await Promise.race([reader.read().then(() => "data", (e) => `error: ${e?.message ?? e}`), new Promise((r) => setTimeout(() => r("pending"), 300))]);
    await stream.abort().catch(() => {});
    return res;
  };
  eq("cancelling the video stream aborts audio (library behaviour)", (await audioErrored((v) => v.cancel().catch(() => {}))).startsWith("error"), true);
  eq("draining the video stream leaves audio alive", await audioErrored((v) => void L.drain(v)), "pending");
}

// ---------------------------------------------------------------- STT client + key check (fetch stubbed)
console.log("client");
{
  const client = await load("src/lib/stt/client.ts");
  const keyTest = await load("src/lib/stt/keyTest.ts");
  const realFetch = globalThis.fetch;
  const calls = [];
  const reply = (status, body, headers = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  let handler = () => reply(500, {});
  globalThis.fetch = async (url, init = {}) => {
    let form = null;
    let json = null;
    if (init.body instanceof FormData) form = Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === "string" ? v : `<file ${v.size}>`]));
    else if (typeof init.body === "string") json = JSON.parse(init.body);
    const call = { url: String(url), auth: init.headers?.Authorization, ctype: init.headers?.["Content-Type"], form, json, model: form?.model ?? json?.model };
    calls.push(call);
    return handler(call);
  };
  const GROQ = "https://api.groq.com/openai/v1";
  const OR = "https://openrouter.ai/api/v1";
  const base = { prompt: "", chunkSec: 300, directDownload: true, workers: 3, maxAheadMin: 60, openrouterOnly: "deepinfra" };
  const groqMain = { ...base, baseUrl: GROQ, apiKey: "gk", model: "whisper-large-v3", fallbackModel: "whisper-large-v3-turbo", backup: { enabled: false, baseUrl: OR, apiKey: "", model: "openai/whisper-large-v3" } };
  const withBackup = { ...groqMain, backup: { enabled: true, baseUrl: OR, apiKey: "ok", model: "openai/whisper-large-v3" } };
  const orMain = { ...base, baseUrl: OR + "/", apiKey: "k1", model: "openai/whisper-large-v3", fallbackModel: "", backup: groqMain.backup };
  const req = { audio: new Blob([new Uint8Array([1, 2, 3, 250])]), filename: "a.mp3", language: "ja", prompt: "こんにちは。" };
  const err = async (p) => p.then(() => null, (e) => e);
  const seg = { text: "テスト", segments: [{ start: 1, end: 2, text: "テスト", no_speech_prob: 0.1 }] };
  try {
    // Groq: OpenAI-style multipart upload.
    client.resetCooldowns();
    handler = () => reply(200, seg);
    const r0 = await client.transcribe(req, groqMain);
    const c0 = calls.at(-1);
    eq("Groq: multipart with model, verbose_json, segment timestamps, language, prompt",
      [c0.url, c0.form?.model, c0.form?.response_format, c0.form?.["timestamp_granularities[]"], c0.form?.language, c0.form?.prompt, c0.form?.file, c0.auth],
      [GROQ + "/audio/transcriptions", "whisper-large-v3", "verbose_json", "segment", "ja", "こんにちは。", "<file 4>", "Bearer gk"]);
    eq("segments parsed, answered by the main service", [r0.segments.map((g) => [g.start, g.end, g.text]), r0.via], [[[1, 2, "テスト"]], "main"]);

    // OpenRouter: JSON body, pinned to DeepInfra with no fallback to other upstreams.
    const r1 = await client.transcribe(req, orMain);
    const c1 = calls.at(-1);
    eq("OpenRouter: JSON body to …/api/v1/audio/transcriptions", [c1.url, c1.ctype, !!c1.json, c1.auth], [OR + "/audio/transcriptions", "application/json", true, "Bearer k1"]);
    eq("OpenRouter: base64 mp3 audio + verbose_json + segment timestamps + language + prompt",
      [c1.json.input_audio, c1.json.response_format, c1.json.timestamp_granularities, c1.json.language, c1.json.prompt],
      [{ data: Buffer.from([1, 2, 3, 250]).toString("base64"), format: "mp3" }, "verbose_json", ["segment"], "ja", "こんにちは。"]);
    eq("OpenRouter: only DeepInfra, no fallbacks", c1.json.provider, { only: ["deepinfra"], order: ["deepinfra"], allow_fallbacks: false });
    eq("OpenRouter: several providers kept in order", (await client.transcribe(req, { ...orMain, openrouterOnly: "DeepInfra, together" }), calls.at(-1).json.provider.only), ["deepinfra", "together"]);
    await client.transcribe(req, { ...orMain, openrouterOnly: "" });
    eq("OpenRouter: empty provider list → OpenRouter's own routing", calls.at(-1).json.provider, undefined);
    eq("OpenRouter result", r1.segments.length, 1);
    handler = () => reply(404, { error: { message: "No endpoints found" } });
    const e404 = await err(client.transcribe(req, orMain));
    eq("OpenRouter 404 explains the provider pin", [e404?.status, /no allowed OpenRouter provider "deepinfra"/.test(e404?.message ?? "")], [404, true]);

    // Response checks.
    client.resetCooldowns();
    handler = () => reply(200, { text: "テキストだけ" });
    const e1 = await err(client.transcribe(req, groqMain));
    eq("text without timestamps → clear 422 error", [e1?.status, /without timestamps/.test(e1?.message ?? "")], [422, true]);
    handler = () => reply(200, { text: "" });
    eq("silence (no text, no segments) → empty, not an error", (await client.transcribe(req, groqMain)).segments, []);
    handler = () => reply(401, { error: { message: "Invalid API Key" } });
    const e401 = await err(client.transcribe(req, withBackup));
    eq("main key rejected → fails (backup isn't a cover for a wrong main key)", [e401?.status, calls.at(-1).url.startsWith(GROQ)], [401, true]);

    // Fallback chain: Groq model → Groq turbo → backup (OpenRouter/DeepInfra).
    client.resetCooldowns();
    handler = (c) => (c.url.startsWith(GROQ) && c.model === "whisper-large-v3" ? reply(429, { error: { message: "rate limited" } }, { "retry-after": "7" }) : reply(200, seg));
    let n0 = calls.length;
    const r3 = await client.transcribe(req, groqMain);
    eq("429 → the fallback model", [calls.slice(n0).map((c) => c.model), r3.model, r3.via], [["whisper-large-v3", "whisper-large-v3-turbo"], "whisper-large-v3-turbo", "main"]);
    n0 = calls.length;
    await client.transcribe(req, groqMain);
    eq("…and the limited model is skipped while it cools down", calls.slice(n0).map((c) => c.model), ["whisper-large-v3-turbo"]);

    client.resetCooldowns();
    handler = (c) => (c.url.startsWith(GROQ) ? reply(429, { error: { message: "rate limited" } }, { "retry-after": "600" }) : reply(200, seg));
    n0 = calls.length;
    const r4 = await client.transcribe(req, withBackup);
    eq("both Groq models limited → backup service answers", [calls.slice(n0).map((c) => c.model), r4.via, r4.model, calls.at(-1).json?.provider?.only], [["whisper-large-v3", "whisper-large-v3-turbo", "openai/whisper-large-v3"], "backup", "openai/whisper-large-v3", ["deepinfra"]]);
    n0 = calls.length;
    await client.transcribe(req, withBackup);
    eq("while Groq cools down, parts go straight to the backup", calls.slice(n0).map((c) => c.url.startsWith(OR)), [true]);
    const eNoBk = await err(client.transcribe(req, groqMain));
    eq("no backup set → wait (429) for the soonest cooldown", [eNoBk?.status, eNoBk?.retryAfter > 500, /rate-limited/.test(eNoBk?.message ?? "") || /rate-limited/.test(String(eNoBk?.message))], [429, true, true]);
    eq("backup without a key is skipped", [(await err(client.transcribe(req, { ...withBackup, backup: { ...withBackup.backup, apiKey: "" } })))?.status], [429]);

    client.resetCooldowns();
    handler = (c) => (c.url.startsWith(GROQ) ? reply(429, { error: { message: "rate limited" } }, { "retry-after": "30" }) : reply(402, { error: { message: "Insufficient credits" } }));
    const e402 = await err(client.transcribe(req, withBackup));
    eq("backup out of credits → wait for Groq instead of failing, and say why", [e402?.status, /Insufficient credits/.test(e402?.message ?? ""), e402?.retryAfter <= 30], [429, true, true]);
    n0 = calls.length;
    await err(client.transcribe(req, withBackup));
    eq("…and the broken backup isn't retried for a while", calls.slice(n0).length, 0);

    client.resetCooldowns();
    handler = (c) => (c.url.startsWith(GROQ) ? reply(503, { error: { message: "over capacity" } }) : reply(200, seg));
    eq("Groq down (5xx) → backup", (await client.transcribe(req, withBackup)).via, "backup");
    client.resetCooldowns();
    handler = (c) => (c.url.startsWith(GROQ) ? reply(429, {}, { "retry-after": "1" }) : reply(400, { error: { message: "bad audio" } }));
    const e400 = await err(client.transcribe(req, withBackup));
    eq("any other backup error → park it and wait for Groq, saying why", [e400?.status, /backup \(openrouter\.ai\): bad audio/.test(e400?.message ?? "")], [429, true]);
    client.resetCooldowns();
    handler = (c) => (c.url.startsWith(GROQ) ? reply(429, {}, { "retry-after": "1" }) : reply(200, { text: "テキストだけ" }));
    const e422b = await err(client.transcribe(req, withBackup));
    eq("backup reply without timestamps doesn't kill the run (429 wait, not 422)", [e422b?.status, /without timestamps/.test(e422b?.message ?? "")], [429, true]);
    handler = () => reply(402, { error: { message: "Insufficient credits" } });
    client.resetCooldowns();
    const e402m = await err(client.transcribe(req, orMain));
    eq("402 on the MAIN service surfaces as 402 (stops the run)", [e402m?.status, e402m?.message], [402, "Insufficient credits"]);

    // Key check: OpenRouter asks /key (its model lists are public), lists Whisper models only.
    handler = (c) =>
      c.url.endsWith("/key")
        ? c.auth === "Bearer good" ? reply(200, { data: { limit_remaining: 4.5, usage: 0.5 } }) : reply(401, { error: { message: "No auth credentials found" } })
        : reply(200, { data: [{ id: "openai/whisper-large-v3" }, { id: "fish-audio/transcribe-1" }, { id: "openai/whisper-large-v3-turbo" }] });
    const k1 = await keyTest.testKey(OR, "good");
    eq("OpenRouter key check: ok, credits, Whisper models", [k1.ok, k1.credits, k1.models], [true, "$4.50 left on this key", ["openai/whisper-large-v3", "openai/whisper-large-v3-turbo"]]);
    eq("OpenRouter key check uses /key, not the public model list", calls.at(-2).url, OR + "/key");
    const k2 = await keyTest.testKey(OR, "bad");
    eq("OpenRouter bad key → HTTP 401 with message", [k2.ok, k2.error], [false, "HTTP 401: No auth credentials found"]);
    handler = (c) => (c.auth === "Bearer g" ? reply(200, { data: [{ id: "whisper-large-v3" }] }) : reply(401, { error: { message: "Invalid API Key" } }));
    eq("Groq-style key check lists /models", (await keyTest.testKey(GROQ, "g")).models, ["whisper-large-v3"]);
  } finally {
    globalThis.fetch = realFetch;
  }
  const settings = await load("src/lib/stt/settings.ts").catch(() => null);
  if (settings) {
    eq("OpenRouter, Groq, OpenAI need a key; a local server doesn't",
      [OR, GROQ, "https://api.openai.com/v1", "http://localhost:8000/v1"].map(settings.sttNeedsKey), [true, true, true, false]);
    eq("isOpenRouter", [OR, "https://openrouter.ai/api/v1/", GROQ, "https://notopenrouter.ai.example.com/v1"].map(settings.isOpenRouter), [true, true, false, false]);
  }
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
