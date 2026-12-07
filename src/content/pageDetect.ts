// Page-identity scraping for subtitle auto-detection: AniList / MAL ids from the page's links
// or URL, and a cleaned-up page title as the fallback.

/** First id captured by `re` from any anchor href on the page (AniList/MAL link). */
export function matchIdFromLinks(re: RegExp): number | undefined {
  for (const a of document.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const m = a.getAttribute("href")?.match(re);
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** Sites like miruro embed the AniList id in the watch URL (`/watch/<id>/<slug>`). Take the
 *  first standalone 1–6 digit path segment as a candidate (validated against AniList later,
 *  so a non-AniList number just resolves to nothing). Used when no DOM AniList link exists. */
export function anilistIdFromUrl(href: string): number | undefined {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return undefined;
  }
  for (const seg of u.pathname.split("/")) {
    if (/^\d{1,6}$/.test(seg)) return Number(seg);
  }
  return undefined;
}

/** A title fallback for sites with no AniList/MAL link — og:title, then a cleaned <title>. */
export function detectPageTitle(): string | undefined {
  const og = document.querySelector<HTMLMetaElement>('meta[property="og:title"], meta[name="og:title"]')?.content?.trim();
  let t = og || document.title || "";
  t = t.replace(/^\s*(watch|stream)\s+(online\s+)?/i, ""); // "Watch X" / "Stream X" → "X"
  // Strip trailing site/episode noise: " - Episode 12", " | Site", " - Watch online".
  t = t.replace(/\s*[-|–·:]\s*(episode\s*\d+|ep\.?\s*\d+|watch.*|sub.*|dub.*|stream.*|english.*)$/i, "").trim();
  t = t.replace(/\s*[-|–·:]\s*[^-|–·:]{1,30}$/i, (m) => (/\d/.test(m) ? "" : m)).trim(); // drop a trailing " - 12"
  t = t.replace(/[.\s]+$/, "").trim(); // trailing period(s)/space from "...Detective."
  return t.length >= 2 ? t : undefined;
}
