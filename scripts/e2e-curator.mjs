// Verifies the BULK MINING curator (no Anki needed): the toolbar funnel opens it, the whole
// track is turned into candidate rows, filters narrow the list, and selection drives the footer.
// Mining itself needs AnkiConnect, so this stops at the button being armed.
// Run: node scripts/e2e-curator.mjs
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = resolve(root, "dist");
const testDir = resolve(root, "test");
const TYPES = { ".html": "text/html", ".webm": "video/webm", ".srt": "text/plain; charset=utf-8" };

const server = await new Promise((res) => {
  const s = createServer(async (req, res2) => {
    try {
      const name = decodeURIComponent((req.url || "/").split("?")[0]).replace(/^\/+/, "") || "auto.html";
      const buf = await readFile(resolve(testDir, name));
      res2.writeHead(200, { "content-type": TYPES[extname(name)] || "application/octet-stream" });
      res2.end(buf);
    } catch { res2.writeHead(404); res2.end("nf"); }
  });
  s.listen(0, "127.0.0.1", () => res(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

let failures = 0;
const check = (n, ok) => { console.log(`${ok ? "  ✅" : "  ❌"} ${n}`); if (!ok) failures++; };

const context = await chromium.launchPersistentContext("", {
  headless: false,
  args: ["--headless=new", "--mute-audio", "--autoplay-policy=no-user-gesture-required", `--disable-extensions-except=${distDir}`, `--load-extension=${distDir}`, "--no-first-run", "--no-default-browser-check"],
});

try {
  const sw = context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker", { timeout: 8000 }).catch(() => null));
  check("extension loaded", !!sw);

  await sw.evaluate(async () => {
    const got = await chrome.storage.local.get("tnm:settings");
    await chrome.storage.local.set({ "tnm:settings": { ...(got["tnm:settings"] ?? {}), ankiEnabled: true, ankiDeck: "Mining", ankiModel: "lapis-simplified" } });
  });

  const page = await context.newPage();
  await page.goto(`${base}/auto.html`, { waitUntil: "load" });
  await page.waitForSelector("#tnm-root", { state: "attached", timeout: 10000 });

  // Load the whole sample track — the curator reads every cue, not just the active one.
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 10000 }),
    page.locator('[data-tip*="Import"]').click(),
  ]);
  await chooser.setFiles(resolve(testDir, "sample.ja.srt"));
  await page.locator(".tnm-token.-tnm-word").first().waitFor({ timeout: 20000 });

  // Open via the toolbar funnel.
  await page.locator(".TnmBar__curator").click();
  await page.locator(".tnm-curator").waitFor({ state: "visible", timeout: 6000 });
  check("funnel opens the curator", await page.locator(".tnm-curator").isVisible());

  await page.locator(".tnm-curator__row").first().waitFor({ timeout: 15000 });
  const rows = await page.locator(".tnm-curator__row").count();
  check(`candidates extracted from the whole track (${rows})`, rows > 3);

  // Every row must carry a word and its example line, else the card would be built from nothing.
  const first = page.locator(".tnm-curator__row").first();
  check("row shows the base form", ((await first.locator(".tnm-curator__lemma").textContent()) || "").trim().length > 0);
  check("row shows an example sentence", ((await first.locator(".tnm-curator__sentence").textContent()) || "").trim().length > 0);

  // Grammar is excluded: a deck of は/です helps nobody.
  const lemmas = await page.locator(".tnm-curator__lemma").allTextContents();
  check("particles are not offered as candidates", !lemmas.includes("は") && !lemmas.includes("が"));

  // Selection drives the footer count and arms the mine button.
  check("mine button starts disabled", await page.locator(".tnm-curator__foot .tnm-btn.-primary").isDisabled());
  await first.click();
  await page.waitForTimeout(120);
  check("clicking a row selects it", ((await page.locator(".tnm-curator__count").textContent()) || "").startsWith("1 selected"));
  check("mine button arms once something is picked", !(await page.locator(".tnm-curator__foot .tnm-btn.-primary").isDisabled()));

  await page.locator(".tnm-curator__foot .tnm-btn.-ghost").first().click(); // Select all
  await page.waitForTimeout(120);
  check("select all picks every shown row", ((await page.locator(".tnm-curator__count").textContent()) || "") === `${rows} selected`);

  // Search narrows the list; clearing it restores everything.
  const needle = ((await first.locator(".tnm-curator__lemma").textContent()) || "").trim();
  await page.locator(".tnm-curator .tnm-jimaku__search").fill(needle);
  await page.waitForTimeout(150);
  const narrowed = await page.locator(".tnm-curator__row").count();
  check(`search narrows the list (${rows} → ${narrowed})`, narrowed > 0 && narrowed < rows);
  await page.locator(".tnm-curator .tnm-jimaku__search").fill("");
  await page.waitForTimeout(150);
  check("clearing the search restores the list", (await page.locator(".tnm-curator__row").count()) === rows);

  // i+1 is a real filter, not decoration: it may empty the list, but it must never grow it.
  await page.locator(".tnm-curator__check", { hasText: "i+1 only" }).locator("input").check();
  await page.waitForTimeout(150);
  check("i+1 filter never widens the list", (await page.locator(".tnm-curator__row").count()) <= rows);
  await page.locator(".tnm-curator__check", { hasText: "i+1 only" }).locator("input").uncheck();
  await page.waitForTimeout(150);

  // Close via the × (deliberately NOT on outside-click: a modal holding selections shouldn't
  // vanish on a stray click).
  await page.locator(".tnm-curator .tnm-jimaku__head .tnm-btn").click();
  await page.waitForTimeout(150);
  check("× closes the curator", !(await page.locator(".tnm-curator").isVisible()));

  await page.locator(".TnmBar__curator").click();
  await page.locator(".tnm-curator").waitFor({ state: "visible", timeout: 6000 });
  check("reopening works", await page.locator(".tnm-curator").isVisible());

  // Loading a DIFFERENT track while the panel is open must rebuild it. Candidates carry cue ids
  // and token indices into the old track, so mining a stale list would make cards from the
  // wrong lines entirely.
  const before = await page.locator(".tnm-curator__lemma").allTextContents();
  const [chooser2] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 10000 }),
    // The open modal covers the toolbar, so a real click would land on the panel — dispatch
    // straight at the button instead.
    page.locator('[data-tip*="Import"]').dispatchEvent("click"),
  ]);
  await chooser2.setFiles(resolve(testDir, "sample2.ja.srt"));
  await page.waitForTimeout(3000);
  const after = await page.locator(".tnm-curator__lemma").allTextContents();
  check("a new track rebuilds the candidate list", after.length > 0 && after.join() !== before.join());
  check("…with words from the new track", after.some((w) => "鍵部屋彼女公園提案賛成辞書本屋会議延期".includes(w)));
  check("…and none left over from the old one", !after.includes("字幕") && !after.includes("天気"));

  await page.screenshot({ path: resolve(testDir, "e2e-curator.png") });
  await page.close();
} catch (e) {
  console.log("  ❌ fatal:", String(e?.message || e));
  failures++;
} finally {
  await context.close();
  server.close();
}
console.log(failures === 0 ? "\nBULK MINING CURATOR: WORKING ✅" : `\n${failures} CHECK(S) FAILED ❌`);
process.exit(failures === 0 ? 0 : 1);
