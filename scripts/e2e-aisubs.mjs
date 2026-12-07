// End-to-end test of AI subtitles against a REAL YouTube video, with a LOCAL mock
// speech-to-text server standing in for Groq (no API key needed). Verifies:
//   audio acquired (direct SABR download, or 16× worker windows) → stored in IndexedDB
//   → chunks decoded to 16 kHz MP3 → uploaded with the right size/duration
//   → segments mapped to absolute cue times → captured audio cleared afterwards.
// Run: node scripts/e2e-aisubs.mjs [distDir] [videoId] [--mode=direct|windows] [--headed] [--profile=DIR]
//   --mode=direct  (default) expects the SABR download to do it all, with no windows
//   --mode=windows disables the direct download and expects 16× capture windows
//   --headed --profile=DIR  visible browser with a kept profile; if YouTube shows Google's
//                  "unusual traffic" check, the test waits for YOU to solve it in that window.
// Don't run this repeatedly back-to-back: automated YouTube loads can get the IP bot-checked.
import { chromium } from "playwright";
import http from "node:http";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pos = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const flag = (name) => process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))?.split("=")[1] ?? (process.argv.includes(`--${name}`) ? true : undefined);
const distDir = resolve(root, pos[0] || "dist");
const VID = pos[1] || "KfojOyBEFF0";
const MODE = flag("mode") === "windows" ? "windows" : "direct";
const HEADED = !!flag("headed");
const PROFILE = typeof flag("profile") === "string" ? resolve(flag("profile")) : "";
const CHUNK = 120;
const AHEAD_MIN = 6; // long video → range [0, 360] → 3 chunks
const KBPS = 48;

let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "  ✅" : "  ❌"} ${name}${extra ? `  (${extra})` : ""}`);
  if (!cond) failures++;
};
const log = (...a) => console.log("•", ...a);

// ------------------------------------------------------------ mock STT server
const requests = [];
const server = http.createServer((req, res) => {
  if (req.method !== "POST" || !req.url.endsWith("/audio/transcriptions")) {
    res.writeHead(404).end();
    return;
  }
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const boundary = /boundary=(.+)$/.exec(req.headers["content-type"] || "")?.[1];
    const fields = {};
    let fileBytes = 0;
    let fileHead = null;
    for (const part of body.toString("latin1").split(`--${boundary}`)) {
      const m = /name="([^"]+)"(?:; filename="([^"]*)")?/.exec(part);
      if (!m) continue;
      const val = part.slice(part.indexOf("\r\n\r\n") + 4, part.lastIndexOf("\r\n"));
      if (m[2] !== undefined) {
        fileBytes = val.length;
        fileHead = Buffer.from(val.slice(0, 3), "latin1");
      } else fields[m[1]] = val;
    }
    requests.push({ fields, fileBytes, fileHead, auth: req.headers.authorization });
    // Canned transcript: one line at +15 s and one at +60 s of whatever file we got.
    const out = {
      text: "",
      duration: (fileBytes * 8) / (KBPS * 1000),
      segments: [
        { start: 15, end: 18, text: "テストの一行目です。", no_speech_prob: 0.01, avg_logprob: -0.2 },
        { start: 60, end: 63, text: "二行目もあります。", no_speech_prob: 0.01, avg_logprob: -0.2 },
        { start: 64, end: 66, text: "ご視聴ありがとうございました", no_speech_prob: 0.1, avg_logprob: -0.3 },
      ],
    };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
log(`mock STT on :${port}`);

// ------------------------------------------------------------ browser
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";
const context = await chromium.launchPersistentContext(PROFILE, {
  headless: false,
  userAgent: UA,
  viewport: { width: 1280, height: 760 },
  args: [
    ...(HEADED ? [] : ["--headless=new"]), "--mute-audio",
    "--disable-blink-features=AutomationControlled",
    `--disable-extensions-except=${distDir}`, `--load-extension=${distDir}`,
    "--no-first-run", "--no-default-browser-check",
  ],
});
await context.addInitScript(() => {
  Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  window.__ai = [];
  window.addEventListener("message", (e) => {
    if (e.data && e.data.source === "tnm-aisubs") window.__ai.push(e.data);
  });
});
await context.addCookies([
  { name: "CONSENT", value: "YES+cb", domain: ".youtube.com", path: "/" },
  { name: "SOCS", value: "CAI", domain: ".youtube.com", path: "/" },
]);
const sw = context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker", { timeout: 10000 }));
await sw.evaluate(async (s) => chrome.storage.local.set({ "tnm:stt": s }), {
  baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "test-key", model: "whisper-large-v3", fallbackModel: "",
  prompt: "", chunkSec: CHUNK, workers: 3, maxAheadMin: AHEAD_MIN, directDownload: MODE === "direct",
});
await sw.evaluate(async (vid) => { await chrome.storage.local.remove(`tnm:aisubs:${vid}`); await chrome.storage.local.set({ "tnm:aisubsDevHook": true }); }, VID);

const page = context.pages()[0] || (await context.newPage());
const tnmLogs = [];
page.on("console", (m) => { const t = m.text(); if (t.includes("[tnm-aisubs]")) { tnmLogs.push(t); console.log("    [page]", t.slice(0, 220)); } });
await page.goto(`https://www.youtube.com/watch?v=${VID}`, { waitUntil: "domcontentloaded" });
if (/google\.[a-z.]+\/sorry\//.test(page.url())) {
  if (!HEADED) {
    console.log("\n❌ YouTube redirected to Google's 'unusual traffic' check. Re-run with --headed --profile=DIR and solve it in the window.");
    await context.close(); server.close(); process.exit(2);
  }
  console.log("\n⏸  Google's 'unusual traffic' check is showing. Please solve it in the browser window — waiting up to 5 minutes…");
  await page.waitForURL(/youtube\.com\/watch/, { timeout: 300_000 });
}
await page.waitForSelector("video", { state: "attached", timeout: 45000 });
await page.waitForFunction(() => Number.isFinite(document.querySelector("video")?.duration), null, { timeout: 30000 });
await page.evaluate(() => { const v = document.querySelector("video"); v.muted = true; v.pause(); v.currentTime = 0; });
await page.waitForTimeout(1500);

const t0 = Date.now();
await page.evaluate(() => window.postMessage({ source: "tnm-cmd", cmd: "aiSubsStart", lang: "ja" }, "*"));

let maxWorkers = 0;
let finished = null;
while (Date.now() - t0 < 180_000) {
  await page.waitForTimeout(3000);
  const workers = context.pages().filter((p) => p.url().includes("tnm-audiodl="));
  maxWorkers = Math.max(maxWorkers, workers.length);
  const ai = await page.evaluate(() => window.__ai);
  const lastCues = [...ai].reverse().find((m) => m.kind === "cues");
  const statuses = ai.filter((m) => m.kind === "status").map((m) => m.text);
  const wstate = [];
  for (const w of workers) {
    wstate.push(await w.evaluate(() => {
      const v = document.querySelector("video");
      const h = location.hash.match(/tnm-audiodl=[\w-]+\.(\d+)\.(\d+)\.(\d+)\.(\d+)/);
      return v ? `#${h?.[1]}[${h?.[2]}-${h?.[3]} r${h?.[4]}] t=${Math.round(v.currentTime)} x${v.playbackRate} ${v.paused ? "PAUSED" : "play"}${v.muted ? " muted" : ""}${document.querySelector(".ad-showing") ? " AD" : ""} rs=${v.readyState}` : "no video";
    }).catch((e) => `err ${String(e).slice(0, 40)}`));
  }
  log(`+${Math.round((Date.now() - t0) / 1000)}s workers=${workers.length} reqs=${requests.length} progress=${JSON.stringify(lastCues?.progress ?? null)} ${statuses.slice(-1)[0] ?? ""}`);
  for (const s of wstate) console.log("      ", s);
  finished = ai.find((m) => m.kind === "finished");
  if (finished || ai.some((m) => m.kind === "status" && m.level === "error")) break;
}
const elapsed = (Date.now() - t0) / 1000;
await page.waitForTimeout(2000);
const ai = await page.evaluate(() => window.__ai);
const cues = [...ai].reverse().find((m) => m.kind === "cues")?.cues ?? [];
const errors = ai.filter((m) => m.kind === "status" && m.level === "error").map((m) => m.text);
const leftWorkers = context.pages().filter((p) => p.url().includes("tnm-audiodl=")).length;
const leftAudio = await page.evaluate(() => new Promise((res) => {
  const r = indexedDB.open("tnm-aisubs");
  r.onsuccess = () => { const c = r.result.transaction("clusters").objectStore("clusters").count(); c.onsuccess = () => res(c.result); };
  r.onerror = () => res(-1);
}));

console.log(`\nResults (${elapsed.toFixed(0)} s)`);
check("no error status", !errors.length, errors.join(" | "));
check("finished", !!finished);
if (MODE === "direct") {
  const direct = tnmLogs.filter((t) => t.includes("direct download"));
  check("direct SABR download succeeded", direct.length > 0 && direct.every((t) => / ok,/.test(t)), direct.join(" | ") || "no direct-download log");
  check("no capture windows were needed", maxWorkers === 0, `max ${maxWorkers}`);
} else {
  check("worker windows were opened", maxWorkers >= 1, `max ${maxWorkers}`);
}
check("worker windows closed afterwards", leftWorkers === 0, `${leftWorkers} left`);
check("3 chunks uploaded", requests.length === 3, `${requests.length}`);
check("uploads are MP3", requests.every((r) => r.fileHead && (r.fileHead[0] === 0xff || r.fileHead.toString("latin1") === "ID3")));
check("upload carries model, language, verbose_json, key", requests.every((r) => r.fields.model === "whisper-large-v3" && r.fields.language === "ja" && r.fields.response_format === "verbose_json" && r.auth === "Bearer test-key"));
const durs = requests.map((r) => (r.fileBytes * 8) / (KBPS * 1000)).sort((a, b) => a - b);
// chunk 0: [0, 130] ; chunks 1, 2: [k·120−10, k·120+130] → ~130 s and ~140 s of audio
check("chunk audio durations match padded windows", durs.length === 3 && Math.abs(durs[0] - 130) < 12 && durs.slice(1).every((d) => Math.abs(d - 140) < 12), durs.map((d) => d.toFixed(1)).join(", "));
const starts = cues.map((c) => Math.round(c.start));
// mock lines at +15 s/+60 s of each file → chunk0: 15, 60; chunk1 (audio starts 110): 125, 170; chunk2 (230): 245, 290
check("cue times are absolute and owned by the right chunk", JSON.stringify(starts) === JSON.stringify([15, 60, 125, 170, 245, 290]), JSON.stringify(starts));
check("hallucination line filtered", !cues.some((c) => c.text.includes("ご視聴")));
check("captured audio cleared from IndexedDB", leftAudio === 0, `${leftAudio} clusters left`);

await context.close();
server.close();
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
