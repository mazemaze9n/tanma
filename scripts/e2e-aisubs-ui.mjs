// End-to-end test of the AI-subtitles UI wiring, with NO real YouTube traffic: every
// www.youtube.com request is answered from local files (Playwright routing), so the extension sees
// a YouTube watch page while nothing leaves this machine. Speech-to-text is a local mock.
// Covers: toolbar button only on YouTube videos; no key → dashboard opens on the AI tab; a cached
// transcript loads as the overlay track; YouTube auto captions don't replace it; it survives a
// reload; the dashboard tab saves settings and tests a key.
// (Audio download + transcription are covered by scripts/e2e-aisubs.mjs against real YouTube.)
// Run: node scripts/e2e-aisubs-ui.mjs
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = resolve(root, "dist");
const testDir = resolve(root, "test");
const VID = "TESTVIDEO01";
const WATCH = `https://www.youtube.com/watch?v=${VID}`;
const AI_TEXT = "エーアイの字幕です";
const json3 = await readFile(resolve(testDir, "fake-timedtext.json3"), "utf8");

let failures = 0;
const check = (n, ok, extra = "") => { console.log(`${ok ? "  ✅" : "  ❌"} ${n}${extra ? `  (${extra})` : ""}`); if (!ok) failures++; };

// Local server: the test page/video, plus a mock OpenAI-compatible /v1/models for the key test.
const server = await new Promise((res) => {
  const s = createServer(async (req, res2) => {
    const path = (req.url || "/").split("?")[0];
    if (path === "/v1/models") {
      const ok = req.headers.authorization === "Bearer good-key";
      res2.writeHead(ok ? 200 : 401, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res2.end(JSON.stringify(ok ? { data: [{ id: "whisper-large-v3" }, { id: "llama-3.3-70b" }] } : { error: { message: "Invalid API Key" } }));
      return;
    }
    try {
      const name = decodeURIComponent(path).replace(/^\/+/, "") || "auto.html";
      const buf = await readFile(resolve(testDir, name));
      res2.writeHead(200, { "content-type": name.endsWith(".html") ? "text/html" : extname(name) === ".webm" ? "video/webm" : "application/octet-stream" });
      res2.end(buf);
    } catch {
      res2.writeHead(404).end("nf");
    }
  });
  s.listen(0, "127.0.0.1", () => res(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

const context = await chromium.launchPersistentContext("", {
  headless: false,
  args: ["--headless=new", "--mute-audio", "--autoplay-policy=no-user-gesture-required", `--disable-extensions-except=${distDir}`, `--load-extension=${distDir}`, "--no-first-run", "--no-default-browser-check"],
});

// Fake YouTube: the watch page is our test page; its video comes from the local server. Anything
// else on Google/YouTube hosts is refused, so no real request can slip out.
const page0 = await readFile(resolve(testDir, "auto.html"), "utf8");
await context.route(/^https:\/\/([a-z0-9-]+\.)*(youtube\.com|googlevideo\.com|ytimg\.com|google\.com|gstatic\.com)\//, async (route) => {
  const u = new URL(route.request().url());
  if (u.hostname === "www.youtube.com" && u.pathname === "/watch") {
    return route.fulfill({ status: 200, contentType: "text/html", body: page0 });
  }
  // Same-origin video (an http:// one would be blocked as mixed content on this https page).
  if (u.hostname === "www.youtube.com" && u.pathname === "/test.webm") {
    return route.fulfill({ status: 200, contentType: "video/webm", body: await readFile(resolve(testDir, "test.webm")) });
  }
  return route.fulfill({ status: 404, body: "" });
});

const sw = context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker", { timeout: 10000 }));
const extId = new URL(sw.url()).host;
const store = (obj) => sw.evaluate((o) => chrome.storage.local.set(o), obj);
const read = (k) => sw.evaluate(async (key) => (await chrome.storage.local.get(key))[key], k);

const aiBtn = (page) => page.locator(".TnmBar__ai");
const aiBtnShown = (page) => aiBtn(page).evaluate((b) => getComputedStyle(b).display !== "none").catch(() => false);
const clickAi = (page) => aiBtn(page).evaluate((b) => b.click());
const overlayText = (page) => page.locator(".TnmSubs__targetSubs__line").first().textContent({ timeout: 1000 }).catch(() => "");

try {
  // ------------------------------------------------------------ not YouTube → no button
  const other = await context.newPage();
  await other.goto(`${base}/auto.html`, { waitUntil: "load" });
  await other.locator(".TnmBar").waitFor({ state: "attached", timeout: 10000 });
  await other.waitForTimeout(500);
  check("AI button hidden off YouTube", !(await aiBtnShown(other)));
  await other.close();

  // ------------------------------------------------------------ YouTube watch page
  const page = await context.newPage();
  const logs = [];
  page.on("console", (m) => /\[tnm/.test(m.text()) && logs.push(m.text().slice(0, 160)));
  await page.goto(WATCH, { waitUntil: "load" });
  await page.locator(".TnmBar").waitFor({ state: "attached", timeout: 10000 });
  await page.waitForFunction(() => Number.isFinite(document.querySelector("video")?.duration), null, { timeout: 15000 }).catch(async (e) => {
    console.log("    debug:", JSON.stringify(await page.evaluate(() => { const v = document.querySelector("video"); return { url: location.href, html: document.documentElement.outerHTML.slice(0, 300), src: v?.currentSrc, err: v?.error?.message ?? v?.error?.code, rs: v?.readyState, ns: v?.networkState }; })));
    throw e;
  });
  check("AI button shown on a YouTube video", await aiBtnShown(page));

  // No key (Groq default) → toast + the dashboard opens on the AI subtitles tab.
  const opened = context.waitForEvent("page", { timeout: 8000 }).catch(() => null);
  await clickAi(page);
  const dash = await opened;
  check("no API key → dashboard opens on the AI subtitles tab", !!dash && dash.url().endsWith("options.html#aisubs"), dash?.url() ?? "no tab");
  const toast = await page.locator(".tnm-toast, .Toast, [class*=toast]").first().textContent({ timeout: 3000 }).catch(() => "");
  check("…with a toast saying why", /API key/i.test(toast ?? ""), toast ?? "");
  await dash?.close();

  // A finished transcript cached for this video → one click loads it as the overlay track.
  await store({
    "tnm:stt": { apiKey: "test-key", baseUrl: `${base}/v1` },
    [`tnm:aisubs:${VID}`]: { model: "whisper-large-v3", lang: "ja", duration: 600, chunkSec: 300, complete: true, at: Date.now(), chunks: { 0: [{ start: 0, end: 299, text: AI_TEXT }], 1: [{ start: 300, end: 599, text: AI_TEXT }] } },
  });
  await clickAi(page);
  await page.waitForFunction((t) => {
    const host = document.querySelector("#tnm-root");
    const line = host?.shadowRoot?.querySelector(".TnmSubs__targetSubs__line") ?? document.querySelector(".TnmSubs__targetSubs__line");
    return line?.textContent?.includes(t);
  }, AI_TEXT.slice(0, 3), { timeout: 15000 }).catch(() => {});
  const line1 = await overlayText(page);
  check("cached AI transcript shows in the overlay", (line1 ?? "").includes("字幕"), JSON.stringify(line1));
  await page.waitForTimeout(1000);
  const cls = await aiBtn(page).getAttribute("class");
  check("button stays lit (AI on) once the whole video is done", /-active/.test(cls ?? "") && !/-spinning/.test(cls ?? ""), cls ?? "");

  // YouTube's own auto captions arriving later must not replace the AI track.
  await page.evaluate(({ vid, body }) => window.postMessage({ source: "tnm-yt", kind: "captionData", videoId: vid, lang: "ja", asr: true, body }, "*"), { vid: VID, body: json3 });
  await page.waitForTimeout(1500);
  const line2 = await overlayText(page);
  check("YouTube auto captions don't replace AI subtitles", (line2 ?? "").includes("字幕"), JSON.stringify(line2));

  // Quality change: YouTube swaps the <video>'s source (new blob: URL) for the same video. The
  // subtitles must stay (they used to be dropped as "new media").
  await page.evaluate(() => { const v = document.querySelector("video"); v.src = "/test.webm?quality=hd720"; v.play().catch(() => {}); });
  await page.waitForFunction(() => document.querySelector("video")?.currentSrc.includes("quality=hd720"), null, { timeout: 5000 });
  await page.waitForTimeout(1500);
  const lineQ = await overlayText(page);
  check("subtitles survive a quality change (video source swap)", (lineQ ?? "").includes("字幕"), JSON.stringify(lineQ));

  // Reload: the AI track is restored with no click.
  await page.reload({ waitUntil: "load" });
  await page.locator(".TnmBar").waitFor({ state: "attached", timeout: 10000 });
  let line3 = "";
  for (let i = 0; i < 20 && !line3.includes("字幕"); i++) {
    await page.waitForTimeout(500);
    line3 = (await overlayText(page)) ?? "";
  }
  check("AI subtitles restored after a reload", line3.includes("字幕"), JSON.stringify(line3));
  check("…and the button shows them as on", /-active/.test((await aiBtn(page).getAttribute("class")) ?? ""));

  // Turning AI subtitles off hands the overlay back to YouTube's own captions.
  await page.evaluate(() => {
    window.__cmds = [];
    window.addEventListener("message", (e) => e.data?.source === "tnm-cmd" && window.__cmds.push(e.data.cmd));
  });
  await clickAi(page);
  await page.waitForTimeout(600);
  const cmds = await page.evaluate(() => window.__cmds);
  check("turning AI off asks YouTube's captions to load again", cmds.includes("enableCaptions") && cmds.includes("replay"), JSON.stringify(cmds));
  const offToast = await page.locator(".tnm-toast, .Toast, [class*=toast]").first().textContent({ timeout: 3000 }).catch(() => "");
  check("…with a toast saying so", /back to YouTube/.test(offToast ?? ""), offToast ?? "");
  check("…and the AI line is gone, button off", !((await overlayText(page)) ?? "").includes("字幕") && !/-active/.test((await aiBtn(page).getAttribute("class")) ?? ""));
  await page.evaluate(({ vid, body }) => window.postMessage({ source: "tnm-yt", kind: "captionData", videoId: vid, lang: "ja", asr: true, body }, "*"), { vid: VID, body: json3 });
  await page.waitForTimeout(300);
  // (The fake route serves the video without range support, so it can't seek: play it from the
  // start instead; the first caption runs 1–5 s.)
  await page.evaluate(() => { const v = document.querySelector("video"); v.load(); v.play().catch(() => {}); });
  let lineY = "";
  for (let i = 0; i < 20 && !lineY.includes("日本語"); i++) {
    await page.waitForTimeout(300);
    lineY = (await overlayText(page)) ?? "";
  }
  check("YouTube's (auto) captions show again", lineY.includes("日本語"), JSON.stringify(lineY));
  if (!lineY.includes("日本語")) console.log("    debug:", JSON.stringify(logs.slice(-8)));
  await page.reload({ waitUntil: "load" });
  await page.locator(".TnmBar").waitFor({ state: "attached", timeout: 10000 });
  await page.waitForTimeout(3000);
  check("after a reload the AI track doesn't come back", !((await overlayText(page)) ?? "").includes("字幕") && !/-active/.test((await aiBtn(page).getAttribute("class")) ?? ""));
  await clickAi(page);
  let lineBack = "";
  for (let i = 0; i < 20 && !lineBack.includes("字幕"); i++) {
    await page.waitForTimeout(300);
    lineBack = (await overlayText(page)) ?? "";
  }
  check("turning it on again brings the cached transcript back instantly", lineBack.includes("字幕"), JSON.stringify(lineBack));
  await page.screenshot({ path: resolve(testDir, "e2e-aisubs-ui.png") });

  // ------------------------------------------------------------ dashboard tab
  const opt = await context.newPage();
  await opt.goto(`chrome-extension://${extId}/options.html#aisubs`, { waitUntil: "load" });
  await opt.locator('[data-panel="aisubs"]').waitFor({ state: "visible", timeout: 8000 });
  await opt.waitForFunction(() => document.querySelector("#ai-cache-count")?.textContent !== "–", null, { timeout: 8000 });
  check("dashboard: AI subtitles tab shows", true);
  check("dashboard: key field shows the saved key", (await opt.locator("#ai-key").inputValue()) === "test-key");
  await opt.selectOption("#ai-provider", "openai");
  await opt.waitForTimeout(500);
  const s1 = await read("tnm:stt");
  check("dashboard: switching to OpenAI sets its URL and whisper-1", s1?.baseUrl === "https://api.openai.com/v1" && s1?.model === "whisper-1", JSON.stringify({ u: s1?.baseUrl, m: s1?.model }));
  // (The page's fixture uses the local mock server, i.e. the "custom" service.)
  check("dashboard: the previous service's key isn't carried over to OpenAI (kept under its own service)",
    (await opt.locator("#ai-key").inputValue()) === "" && s1?.apiKey === "" && s1?.keys?.custom === "test-key", JSON.stringify({ k: s1?.apiKey, keys: s1?.keys }));
  check("dashboard: model is a dropdown; OpenAI's fallback is None",
    (await opt.locator("#ai-model").evaluate((el) => el.tagName)) === "SELECT" && (await opt.locator("#ai-model").inputValue()) === "whisper-1" && (await opt.locator("#ai-fallback").inputValue()) === "");
  // Backup service: off by default; turning it on offers OpenRouter pinned to DeepInfra.
  check("dashboard: backup off by default, its fields hidden", !(await opt.locator("#ai-bk-enabled").isChecked()) && !(await opt.locator("#ai-bk-config").isVisible()));
  await opt.locator("#ai-bk-enabled").evaluate((el) => el.click());
  await opt.waitForTimeout(400);
  check("dashboard: enabling backup shows OpenRouter + the providers row with deepinfra",
    (await opt.locator("#ai-bk-config").isVisible()) && (await opt.locator("#ai-bk-provider").inputValue()) === "openrouter" && (await opt.locator("#ai-or-row").isVisible()) && (await opt.locator("#ai-or-only").inputValue()) === "deepinfra");
  await opt.fill("#ai-bk-key", "or-key");
  await opt.fill("#ai-or-only", "deepinfra, together");
  await opt.waitForTimeout(700);
  const sBk = await read("tnm:stt");
  check("dashboard: backup saved (enabled, OpenRouter, key, model) without touching the main service",
    sBk?.backup?.enabled === true && sBk?.backup?.baseUrl === "https://openrouter.ai/api/v1" && sBk?.backup?.apiKey === "or-key" && sBk?.backup?.model === "openai/whisper-large-v3" && sBk?.apiKey === "" && sBk?.keys?.openrouter === "or-key" && sBk?.openrouterOnly === "deepinfra, together",
    JSON.stringify({ b: sBk?.backup, main: sBk?.apiKey, or: sBk?.openrouterOnly }));
  await opt.locator("#ai-bk-enabled").evaluate((el) => el.click());
  await opt.waitForTimeout(400);
  check("dashboard: providers row hides when nothing uses OpenRouter", !(await opt.locator("#ai-or-row").isVisible()) && (await read("tnm:stt"))?.backup?.enabled === false);
  await opt.selectOption("#ai-provider", "openrouter");
  await opt.waitForTimeout(500);
  const sOr = await read("tnm:stt");
  check("dashboard: OpenRouter preset sets its URL and Whisper models", sOr?.baseUrl === "https://openrouter.ai/api/v1" && sOr?.model === "openai/whisper-large-v3" && sOr?.fallbackModel === "openai/whisper-large-v3-turbo", JSON.stringify({ u: sOr?.baseUrl, m: sOr?.model, f: sOr?.fallbackModel }));
  check("dashboard: switching main to OpenRouter brings back the OpenRouter key", (await opt.locator("#ai-key").inputValue()) === "or-key" && sOr?.apiKey === "or-key", JSON.stringify({ k: sOr?.apiKey }));
  check("dashboard: OpenRouter model dropdowns list its Whisper models",
    JSON.stringify(await opt.locator("#ai-model option").evaluateAll((os) => os.map((o) => o.value))) === JSON.stringify(["openai/whisper-large-v3", "openai/whisper-large-v3-turbo", "__other"]) &&
      (await opt.locator("#ai-fallback").inputValue()) === "openai/whisper-large-v3-turbo");
  await opt.selectOption("#ai-fallback", "__other");
  check("dashboard: \"Other…\" shows a text box", await opt.locator("#ai-fallback-other").isVisible());
  await opt.fill("#ai-fallback-other", "my/whisper");
  await opt.waitForTimeout(600);
  check("dashboard: a typed model id is saved", (await read("tnm:stt"))?.fallbackModel === "my/whisper");
  check("dashboard: OpenRouter note says it's paid", /Paid/.test((await opt.locator("#ai-provider-note").textContent()) ?? ""));
  await opt.reload({ waitUntil: "load" });
  await opt.waitForFunction(() => document.querySelector("#ai-cache-count")?.textContent !== "–", null, { timeout: 8000 });
  check("dashboard: OpenRouter stays selected after reopening, with the typed model in the list",
    (await opt.locator("#ai-provider").inputValue()) === "openrouter" && (await opt.locator("#ai-fallback").inputValue()) === "my/whisper" && !(await opt.locator("#ai-fallback-other").isVisible()));
  await opt.selectOption("#ai-provider", "custom");
  await opt.fill("#ai-url", `${base}/v1`);
  await opt.fill("#ai-key", "bad-key");
  await opt.waitForTimeout(600);
  await opt.click("#ai-test");
  await opt.waitForFunction(() => /✓|✗/.test(document.querySelector("#ai-status")?.textContent ?? ""), null, { timeout: 8000 }).catch(() => {});
  const bad = await opt.locator("#ai-status").textContent();
  check("dashboard: a bad key is reported", /✗.*401/.test(bad ?? ""), bad ?? "");
  await opt.fill("#ai-key", "good-key");
  await opt.waitForTimeout(600);
  await opt.click("#ai-test");
  await opt.waitForFunction(() => /✓/.test(document.querySelector("#ai-status")?.textContent ?? ""), null, { timeout: 8000 }).catch(() => {});
  const good = await opt.locator("#ai-status").textContent();
  check("dashboard: a good key works and lists speech models only", /✓/.test(good ?? "") && /whisper-large-v3/.test(good ?? "") && !/llama/.test(good ?? ""), good ?? "");
  const s2 = await read("tnm:stt");
  check("dashboard: key and URL saved as typed", s2?.apiKey === "good-key" && s2?.baseUrl === `${base}/v1`);
  check("dashboard: models found by Test join the dropdown", (await opt.locator("#ai-model option").evaluateAll((os) => os.map((o) => o.value))).includes("whisper-large-v3"));
  await opt.selectOption("#ai-provider", "groq");
  await opt.waitForTimeout(500);
  const sG = await read("tnm:stt");
  check("dashboard: Groq (no key yet) shows an empty key", (await opt.locator("#ai-key").inputValue()) === "" && sG?.apiKey === "", JSON.stringify({ k: sG?.apiKey }));
  await opt.selectOption("#ai-provider", "openrouter");
  await opt.waitForTimeout(500);
  check("dashboard: back to OpenRouter brings its key back", (await opt.locator("#ai-key").inputValue()) === "or-key" && (await read("tnm:stt"))?.apiKey === "or-key");
  await opt.selectOption("#ai-provider", "custom");
  await opt.waitForTimeout(500);
  const sC = await read("tnm:stt");
  check("dashboard: back to the custom server brings its key back", (await opt.locator("#ai-key").inputValue()) === "good-key" && sC?.apiKey === "good-key", JSON.stringify({ k: sC?.apiKey, keys: sC?.keys }));
  // A Groq key left in place after switching to OpenRouter (the state before per-service keys).
  { const { keys: _k, ...rest } = await read("tnm:stt"); await store({ "tnm:stt": { ...rest, baseUrl: "https://openrouter.ai/api/v1", apiKey: "gsk_leftover" } }); }
  await opt.reload({ waitUntil: "load" });
  await opt.waitForFunction(() => document.querySelector("#ai-cache-count")?.textContent !== "–", null, { timeout: 8000 });
  await opt.waitForTimeout(500);
  const sM = await read("tnm:stt");
  // (The backup still holds an OpenRouter key, so that one takes the Groq key's place.)
  check("dashboard: a leftover Groq key is filed under Groq; OpenRouter gets the OpenRouter key",
    (await opt.locator("#ai-key").inputValue()) === "or-key" && sM?.apiKey === "or-key" && sM?.keys?.groq === "gsk_leftover", JSON.stringify({ k: sM?.apiKey, keys: sM?.keys }));
  await opt.selectOption("#ai-provider", "groq");
  await opt.waitForTimeout(500);
  check("dashboard: …and shows up when Groq is picked", (await opt.locator("#ai-key").inputValue()) === "gsk_leftover" && (await read("tnm:stt"))?.apiKey === "gsk_leftover");
  await opt.fill("#ai-ahead", "30");
  await opt.waitForTimeout(600);
  check("dashboard: minutes-ahead saved", (await read("tnm:stt"))?.maxAheadMin === 30);
  await opt.selectOption("#ai-provider", "openrouter");
  await opt.locator("#ai-bk-enabled").evaluate((el) => el.click());
  await opt.waitForTimeout(400);
  await opt.setViewportSize({ width: 1100, height: 1500 });
  await opt.locator('[data-panel="aisubs"]').screenshot({ path: resolve(testDir, "e2e-aisubs-dashboard.png") });
  check("dashboard: cache count shows the cached video", /1 video cached/.test((await opt.locator("#ai-cache-count").textContent()) ?? ""));
} catch (e) {
  console.log("  ❌ fatal:", String(e?.message || e));
  failures++;
} finally {
  await context.close();
  server.close();
}

console.log(failures === 0 ? "\nAI SUBTITLES UI: WORKING ✅" : `\n${failures} CHECK(S) FAILED ❌`);
process.exit(failures === 0 ? 0 : 1);
