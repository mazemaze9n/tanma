// E2E for the Jiten sync: dashboard → paste key → Test key → Sync now → the local known-words
// store holds the pulled vocabulary. Needs a REAL key (reads process.env.JITEN_KEY — never hardcode
// one) and hits the live API; skips cleanly without it.
// Run: JITEN_KEY=ak_... node scripts/e2e-jiten.mjs
import { chromium } from "playwright";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const key = process.env.JITEN_KEY;
if (!key) {
  console.log("JITEN_KEY not set — skipping (set it to run against the live API).");
  process.exit(0);
}

let failures = 0;
const check = (n, ok, extra = "") => { console.log(`${ok ? "  ✅" : "  ❌"} ${n}${extra ? "  " + extra : ""}`); if (!ok) failures++; };

const context = await chromium.launchPersistentContext("", {
  headless: false,
  args: ["--headless=new", "--mute-audio", `--disable-extensions-except=${root}/dist`, `--load-extension=${root}/dist`, "--no-first-run", "--no-default-browser-check"],
});

try {
  const sw = context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker", { timeout: 8000 }));
  const extId = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/options.html#jiten`, { waitUntil: "load" });

  // Paste the key (the input debounces-save for 300 ms), then Test it. The dashboard builds its
// DOM from an async main(), so settle first — fill() racing the listener attach loses the input
// event (works in a real browser because the user types seconds later).
  await page.waitForTimeout(800);
  await page.fill("#jiten-key", key);
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(250);
    if (await page.evaluate(async () => !!((await chrome.storage.local.get("tnm:settings"))["tnm:settings"]?.jitenApiKey))) break;
  }
  check("key saved to settings", await page.evaluate(async () => !!((await chrome.storage.local.get("tnm:settings"))["tnm:settings"]?.jitenApiKey)));
  await page.click("#jiten-verify");
  await page.waitForFunction(() => /works|error/i.test(document.getElementById("jiten-msg")?.textContent ?? ""), null, { timeout: 10000 });
  check("Test key validates the real key", (await page.locator("#jiten-msg").textContent()).includes("works"), `(${await page.locator("#jiten-msg").textContent()})`);

  // Sync — real fetch, real parse, real import into tnm:known:ja.
  await page.click("#jiten-sync");
  await page.waitForFunction(() => /Last sync|error/i.test(document.getElementById("jiten-msg")?.textContent ?? ""), null, { timeout: 30000 });
  const statusText = await page.locator("#jiten-msg").textContent();
  check("Sync reports the import", /Last sync just now/.test(statusText), `(${statusText})`);

  // The store: the export's unique word count (first-wins dedup) must all be there.
  const stored = await page.evaluate(async () => (await chrome.storage.local.get("tnm:known:ja"))["tnm:known:ja"]);
  const statuses = Object.values(stored ?? {});
  const KNOWN = new Set(["UNKNOWN", "LEARNING", "KNOWN", "IGNORED"]);
  check("store is non-empty", statuses.length > 0, `(${statuses.length} words)`);
  check("only real KnownStatus values stored", statuses.every((v) => KNOWN.has(v)));
  const byStatus = {};
  for (const v of statuses) byStatus[v] = (byStatus[v] ?? 0) + 1;
  console.log("    store counts:", JSON.stringify(byStatus));

  // Overview counters reflect the import (targetLang defaults to ja).
  await page.click('.nav__link[data-tab="overview"]');
  await page.waitForFunction(() => {
    const n = document.getElementById("ov-known")?.textContent;
    return n && n !== "–" && n !== "0";
  }, null, { timeout: 5000 });
  check("Overview known-count updated", (await page.locator("#ov-known").textContent()) !== "0", `(${await page.locator("#ov-known").textContent()})`);

  // ---- word-set import ----
  // The real import crawls every subscribed set (~6k requests); the e2e restricts it to the
  // smallest one (particle-grammar, 398 forms / 4 pages) via the same port protocol.
  await page.click('.nav__link[data-tab="jiten"]');
  const setsResult = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const port = chrome.runtime.connect({ name: "jiten" });
        port.onMessage.addListener((m) => {
          if (m.ok || m.ok === false) {
            port.disconnect();
            resolve(m);
          }
        });
        port.postMessage({ action: "syncSets", slugs: ["particle-grammar"] });
      }),
  );
  check("word-set import succeeds", setsResult.ok, setsResult.error ? `(${setsResult.error})` : "");
  const meta = await page.evaluate(async () => (await chrome.storage.local.get("tnm:wordsets:ja"))["tnm:wordsets:ja"]);
  check("word-set index written", Array.isArray(meta?.sets) && meta.sets.some((s) => s.slug === "particle-grammar"), JSON.stringify(meta?.sets?.[0]));
  const doc = await page.evaluate(async () => (await chrome.storage.local.get("tnm:wordsets:ja:particle-grammar"))["tnm:wordsets:ja:particle-grammar"]);
  check("word-set doc holds the words as IGNORED", doc?.words?.["の"] === "IGNORED" && doc?.words?.["は"] === "IGNORED", `(${Object.keys(doc?.words ?? {}).length} words)`);
  check("word-set words are out of the tracked map", (await page.evaluate(async () => (await chrome.storage.local.get("tnm:known:ja"))["tnm:known:ja"]?.["の"])) === undefined);

  // Second run with no changes → every set skipped ("up to date", 0 words fetched).
  const again = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const port = chrome.runtime.connect({ name: "jiten" });
        port.onMessage.addListener((m) => {
          if (m.ok || m.ok === false) {
            port.disconnect();
            resolve(m);
          }
        });
        port.postMessage({ action: "syncSets", slugs: ["particle-grammar"] });
      }),
  );
  check("re-import skips unchanged sets", again.ok && again.total === 0, `(total=${again.total})`);

  await page.close();
} catch (e) {
  console.log("  ❌ fatal:", String(e?.stack || e).split("\n").slice(0, 3).join("\n"));
  failures++;
} finally {
  await context.close();
}
console.log(failures === 0 ? "\nJITEN SYNC: WORKING ✅" : `\n${failures} CHECK(S) FAILED ❌`);
process.exit(failures === 0 ? 0 : 1);