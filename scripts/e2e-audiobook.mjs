// Verifies audiobook support in the TANMA! Player: a real ffmpeg-generated .m4b loads as media,
// DECODES and plays (AAC through the <video> element), and its chapters — read straight out of
// the container — appear in the bottom-bar picker, follow playback, and seek when selected.
// Run: node scripts/e2e-audiobook.mjs
import { chromium } from "playwright";
import { writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = resolve(root, "dist");
const m4b = resolve(root, "test", "sample-audiobook.m4b"); // 6s sine tone, 3 chapters (0s / 2s / 4s)

let failures = 0;
const check = (n, ok, extra = "") => { console.log(`${ok ? "  ✅" : "  ❌"} ${n}${extra ? "  " + extra : ""}`); if (!ok) failures++; };

const context = await chromium.launchPersistentContext("", {
  headless: false,
  args: ["--headless=new", "--mute-audio", "--autoplay-policy=no-user-gesture-required", `--disable-extensions-except=${distDir}`, `--load-extension=${distDir}`, "--no-first-run", "--no-default-browser-check"],
});

try {
  const sw = context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker", { timeout: 8000 }));
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/player.html`, { waitUntil: "load" });

  // Drop the .m4b on the media input → recognized as media, loaded, and playing.
  await page.locator("#video-input").setInputFiles(m4b);
  await page.waitForFunction(() => !!document.getElementById("tnm-player")?.src, null, { timeout: 5000 });
  check(".m4b accepted as media (object URL set)", await page.evaluate(() => document.getElementById("tnm-player").src.startsWith("blob:")));
  check("chooser hides once media loads", !(await page.locator("#drop").isVisible()));

  const advanced = await page
    .waitForFunction(() => document.getElementById("tnm-player").currentTime > 0.5, null, { timeout: 8000 })
    .then(() => true)
    .catch(() => false);
  check("audio decodes and playback advances", advanced, `(t=${await page.evaluate(() => document.getElementById("tnm-player").currentTime.toFixed(2))})`);

  // The content overlay attaches to the audio-only <video> too (same mining pipeline).
  await page.waitForSelector("#tnm-root", { state: "attached", timeout: 8000 });
  check("overlay attaches to the audiobook player", (await page.locator("#tnm-root").count()) === 1);

  // Chapters extracted from the container → picker appears in the bottom bar.
  await page.locator("#chapter-selector.-show").waitFor({ timeout: 8000 });
  const opts = await page.locator("#chapters option").allTextContents();
  check("chapter picker appears with one option per chapter", opts.length === 3, `(${opts.length})`);
  check("titles include the UTF-8 Japanese one", opts.some((o) => o.includes("第二章 Second")), `(${opts.join(" | ")})`);
  check("options carry their start time", opts.some((o) => o.includes("0:04")), `(${opts.join(" | ")})`);

  // The picker follows playback: jump to 4.2s → chapter 3 becomes active.
  await page.evaluate(() => { document.getElementById("tnm-player").currentTime = 4.2; });
  const followed = await page
    .waitForFunction(() => document.getElementById("chapters").value === "2", null, { timeout: 4000 })
    .then(() => true)
    .catch(() => false);
  check("picker follows playback (4.2s → chapter 3)", followed, `(value=${await page.locator("#chapters").inputValue().catch(() => "?")})`);

  // Selecting a chapter seeks to its start.
  await page.selectOption("#chapters", "1");
  const seeked = await page
    .waitForFunction(() => Math.abs(document.getElementById("tnm-player").currentTime - 2) < 0.3, null, { timeout: 4000 })
    .then(() => true)
    .catch(() => false);
  check("selecting chapter 2 seeks to its start (≈2s)", seeked, `(t=${await page.evaluate(() => document.getElementById("tnm-player").currentTime.toFixed(2))})`);

  // Cover art: the file embeds a PNG cover; an audio-only <video> paints no frame, so the art
  // layer must take over (and decode the image).
  const coverShown = await page
    .waitForFunction(() => document.getElementById("cover-art")?.classList.contains("-show") && !!document.getElementById("cover-art-img")?.src, null, { timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  check("cover-art layer shown for audio-only media", coverShown);
  check("cover image decoded", await page.evaluate(() => (document.getElementById("cover-art-img")?.naturalWidth ?? 0) > 0));
  await page.screenshot({ path: resolve(root, "test", "e2e-audiobook.png") });
  console.log("    screenshot: test/e2e-audiobook.png");

  // A real VIDEO file must NOT show the layer (its frames paint opaquely; art would bleed through).
  await page.locator("#video-input").setInputFiles(resolve(root, "test", "test.webm"));
  await page.waitForFunction(() => document.getElementById("tnm-player")?.videoWidth > 0, null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(500); // any late cover extraction from the m4b would land by now
  check("cover-art hidden for real video", !(await page.locator("#cover-art").evaluate((n) => n.classList.contains("-show"))));

  await page.close();

  // Audible .aax/.aaxc are DRM-encrypted MP4s — the player names the real problem instead of
  // a cryptic codec error.
  const aaxPath = join(await mkdtemp(join(tmpdir(), "tnm-aax-")), "book.aax");
  await writeFile(aaxPath, "not really an audible file, just exercising the extension check");
  const page2 = await context.newPage();
  await page2.goto(`chrome-extension://${extId}/player.html`, { waitUntil: "load" });
  await page2.locator("#video-input").setInputFiles(aaxPath);
  const drmMsg = await page2
    .waitForFunction(() => (document.getElementById("player-status")?.textContent || "").includes("DRM-encrypted"), null, { timeout: 4000 })
    .then(() => true)
    .catch(() => false);
  check(".aax gets the DRM explanation, not a codec error", drmMsg, `(status="${await page2.locator("#player-status").textContent().catch(() => "?")}")`);
  await page2.close();
} catch (e) {
  console.log("  ❌ fatal:", String(e?.stack || e).split("\n").slice(0, 3).join("\n"));
  failures++;
} finally {
  await context.close();
}
console.log(failures === 0 ? "\nAUDIOBOOK (.m4b): WORKING ✅" : `\n${failures} CHECK(S) FAILED ❌`);
process.exit(failures === 0 ? 0 : 1);
