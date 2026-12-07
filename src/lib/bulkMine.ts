// Bulk mining: turn a whole episode's cues into a ranked, filterable candidate list.
//
// The existing mining queue (QueuedMine) is PULL — you find a word while watching, tag it, and
// it's mined later. This module is the other direction: it reads every cue up front, proposes
// the words worth learning in frequency order, and you prune the list in the curator panel.
//
// Deliberately pure and chrome-free so it unit-tests in node (scripts/test-bulkmine.mjs).
// Tokenizing, dictionary frequency and the Anki round-trip all happen in the caller.

import type { Cue, Token } from "../common/types";

/** A cue plus the tokens the caller already produced for it (same pipeline the overlay uses). */
export interface TokenizedCue {
  cue: Cue;
  tokens: Token[];
}

/** One word proposed for mining, aggregated across every occurrence in the track. */
export interface Candidate {
  /** Base form — the candidate's identity and the card's Expression. */
  dict: string;
  /** Surface + reading from the occurrence chosen as the example. */
  surface: string;
  reading: string;
  pos: string;
  /** Occurrences across the whole track. */
  count: number;
  /** The occurrence picked as the card's example sentence. */
  cueId: number;
  sentence: string;
  /** Index of the word inside that cue's token list (bolding + compound candidates). */
  index: number;
  /** Where the word FIRST appears. Separate from the example, which is chosen for readability
   *  and so jumps around — "order in the episode" has to mean first appearance to be useful. */
  firstCueId: number;
  firstIndex: number;
  /** Unknown words in the example cue, this one included. 1 means i+1. */
  unknowns: number;
  /** Best (lowest) frequency rank across enabled dictionaries; Infinity when unranked. */
  freq: number;
  /** What to show for that rank, e.g. "1,234". Empty when unranked. */
  freqDisplay: string;
}

/** Grammar, not vocabulary — excluded by default, since a deck of は and です helps nobody. */
const GRAMMAR_POS = new Set(["particle", "auxiliary", "symbol", "filler", "other"]);

/** Kana, kanji or the iteration mark. A candidate needs at least one — this drops bare latin,
 *  digits and punctuation that survive `isWord` on mixed-script lines. */
const HAS_JA = /[ぁ-んァ-ヶー一-龯㐀-䶿々]/;

export function isMineable(t: Token, excludeGrammar: boolean): boolean {
  if (!t.isWord || !t.dict) return false;
  if (!HAS_JA.test(t.surface)) return false;
  if (excludeGrammar && GRAMMAR_POS.has(t.pos)) return false;
  return true;
}

/**
 * How good a cue is as the example sentence for a word. Lower wins.
 *
 * Fewest unknown words dominates: an i+1 line is the one you can actually read, and it's what
 * makes the card worth reviewing. Length only breaks ties — a two-word fragment gives no context
 * and a 60-character monologue buries the target, so we aim for a middling line.
 */
const IDEAL_LEN = 28;
export function exampleScore(unknowns: number, textLen: number): number {
  return unknowns * 1000 + Math.abs(textLen - IDEAL_LEN);
}

export interface CollectOpts {
  /** True for words the user already knows (KNOWN/IGNORED) — drives the i+1 count. */
  isKnown: (dict: string) => boolean;
  /** Drop particles/auxiliaries/symbols. Default true. */
  excludeGrammar?: boolean;
}

/**
 * Aggregate every mineable token across the track into one candidate per base form.
 *
 * Unknown-counting is done per cue BEFORE choosing examples, because "is this line i+1" is a
 * property of the line, not of the word — the same word can be i+1 in one cue and hopeless in
 * the next, and we want to offer you the good one.
 */
export function collectCandidates(cues: TokenizedCue[], opts: CollectOpts): Candidate[] {
  const excludeGrammar = opts.excludeGrammar !== false;
  const by = new Map<string, Candidate>();
  const best = new Map<string, number>(); // dict -> winning example score

  for (const { cue, tokens } of cues) {
    // Unknown words in this line, counted over DISTINCT base forms: a word repeated twice in one
    // cue is still one thing you don't know, so counting occurrences would wrongly disqualify it.
    const unknownHere = new Set<string>();
    for (const t of tokens) {
      if (isMineable(t, excludeGrammar) && !opts.isKnown(t.dict)) unknownHere.add(t.dict);
    }
    const text = cue.text.replace(/\s+/g, " ").trim();

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (!isMineable(t, excludeGrammar)) continue;
      const known = opts.isKnown(t.dict);

      const existing = by.get(t.dict);
      if (existing) existing.count++;

      // A known word still counts toward the totals above but is never its own candidate.
      if (known) continue;

      const score = exampleScore(unknownHere.size, text.length);
      if (existing) {
        if (score >= (best.get(t.dict) ?? Infinity)) continue;
        best.set(t.dict, score);
        existing.surface = t.surface;
        existing.reading = t.reading;
        existing.cueId = cue.id;
        existing.sentence = text;
        existing.index = i;
        existing.unknowns = unknownHere.size;
        continue;
      }
      best.set(t.dict, score);
      by.set(t.dict, {
        dict: t.dict,
        surface: t.surface,
        reading: t.reading,
        pos: t.pos,
        count: 1,
        cueId: cue.id,
        sentence: text,
        index: i,
        firstCueId: cue.id,
        firstIndex: i,
        unknowns: unknownHere.size,
        freq: Infinity,
        freqDisplay: "",
      });
    }
  }
  return [...by.values()];
}

/** Fold a batch frequency lookup into the candidates (best/lowest rank per word). */
export function attachFrequencies(
  cands: Candidate[],
  freqs: Map<string, { value: number; display: string }>,
): void {
  for (const c of cands) {
    const f = freqs.get(c.dict);
    if (!f) continue;
    c.freq = f.value;
    c.freqDisplay = f.display;
  }
}

export interface FilterOpts {
  /** Words already mined to Anki (MinedStore) — hidden unless you ask for them. */
  isMined: (dict: string) => boolean;
  hideMined: boolean;
  /** Only lines where this is the single unknown word. */
  iPlus1Only: boolean;
  /** Drop words occurring fewer than this many times in the episode. */
  minCount: number;
  /** Drop words ranked worse than this. 0 = no cap. Unranked words survive (see below). */
  maxRank: number;
  /** Substring match against the word, its reading or its sentence. */
  search: string;
}

export function filterCandidates(cands: Candidate[], o: FilterOpts): Candidate[] {
  const q = o.search.trim().toLowerCase();
  return cands.filter((c) => {
    if (o.hideMined && o.isMined(c.dict)) return false;
    if (o.iPlus1Only && c.unknowns !== 1) return false;
    if (c.count < o.minCount) return false;
    // An unranked word (Infinity) is one the frequency list has never seen — usually a name or
    // something genuinely rare. Cutting it with the rank slider would silently hide exactly the
    // words a per-episode deck exists to catch, so the cap only applies to words that HAVE a rank.
    if (o.maxRank > 0 && c.freq !== Infinity && c.freq > o.maxRank) return false;
    if (q && !`${c.dict} ${c.reading} ${c.sentence}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

export type SortKey = "freq" | "count" | "order";

/** Sort in place and return the same array. `order` is the order the words appear in the episode. */
export function sortCandidates(cands: Candidate[], key: SortKey): Candidate[] {
  const byFreq = (a: Candidate, b: Candidate) => a.freq - b.freq || b.count - a.count;
  if (key === "freq") return cands.sort(byFreq);
  if (key === "count") return cands.sort((a, b) => b.count - a.count || a.freq - b.freq);
  return cands.sort((a, b) => a.firstCueId - b.firstCueId || a.firstIndex - b.firstIndex);
}

/** Wrap the mined word in <b> for the card's Sentence field, matching the single-word path. */
export function boldedSentence(tokens: Token[], index: number): string {
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const s = tokens[i].surface;
    out += i === index ? `<b>${s}</b>` : s;
  }
  return out.replace(/\s+/g, " ").trim();
}
