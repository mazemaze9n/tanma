// Jiten's export-words TXT format: one word per line under plain-text section headers.
// Pure parsing — no chrome, no fetch — so the unit tests can bundle it standalone.
import type { KnownStatus } from "../common/types";

// Sections map onto the local statuses (the local IGNORED status renders and counts like KNOWN
// but is stored apart, so a blacklist round-trips): mastered/mature = KNOWN, young = LEARNING,
// blacklisted = IGNORED. NEW cards (never studied) are deliberately not exported.
const SECTION_STATUS: Record<string, KnownStatus> = {
  MASTERED: "KNOWN",
  MATURE: "KNOWN",
  YOUNG: "LEARNING",
  BLACKLISTED: "IGNORED",
};

/** Parse the export into word → status. Unknown section headers are skipped. A word can appear
 *  twice (same text, several card forms — verified: 27 dup lines in a real 3.5k export, all
 *  same-section) — first-wins so a later section never demotes an earlier, more-advanced one. */
export function parseExportWords(text: string): Map<string, KnownStatus> {
  const out = new Map<string, KnownStatus>();
  let cur: KnownStatus | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^===\s*(.+?)\s*===$/.exec(line);
    if (m) {
      cur = SECTION_STATUS[m[1].toUpperCase()] ?? null;
      continue;
    }
    if (cur && !out.has(line)) out.set(line, cur);
  }
  return out;
}