// Bulk mining ("curator"): rank the whole track's unknown words, let the user approve a list,
// then mine it card by card.

import type { BulkFreqResponse, Cue, Settings, SubtitleTrack, Token } from "../../common/types";
import type { KnownWordsStore, MinedStore } from "../../lib/storage";
import { normalizeLang, tokenize } from "../../lib/tokenizer";
import { buildCandidates } from "../../lib/compound";
import { unknownPairs, recordExists, mergeKnownCompounds } from "../../lib/mergeTokens";
import { unknownForms, unknownRunForms, recordForms, splitKnownTokens, mergeKnownRuns } from "../../lib/splitTokens";
import { collectCandidates, attachFrequencies, boldedSentence, type Candidate, type TokenizedCue } from "../../lib/bulkMine";
import { CuratorPanel } from "../ui/CuratorPanel";
import { hasTerms, resolveForms } from "../lookup/api";
import type { MineOptions } from "./miner";

export interface CuratorHost {
  readonly settings: Settings;
  readonly known: KnownWordsStore;
  readonly mined: MinedStore;
  readonly video: HTMLVideoElement | null;
  readonly targetTrack: SubtitleTrack | null;
  toast(msg: string): void;
  seek(t: number): void;
  mineCard(token: Token, sentence: string, cue: Cue | null, candidates: string[], opts: MineOptions): Promise<boolean>;
  /** Close the look-up popup (it would fight the batch's seeks). */
  hidePopup(): void;
  setToolbarCuratorActive(on: boolean): void;
}

export class Curator {
  readonly panel: CuratorPanel;
  /** Tokens for the cue each curator candidate was drawn from, so mining reuses the exact
   *  segmentation the curator showed (keyed by candidate word). */
  private tokensByWord = new Map<string, Token[]>();
  private mining = false;
  private abort = false;

  constructor(private host: CuratorHost) {
    this.panel = new CuratorPanel({
      mine: (picked, withMedia) => this.mineCurated(picked, withMedia),
      cancel: () => { this.abort = true; },
      preview: (c) => this.previewCandidate(c),
      isMined: (dict) => this.host.mined.hasWord(dict),
      onClose: () => this.host.setToolbarCuratorActive(false),
    });
  }

  toggle(): void {
    if (this.panel.isOpen()) {
      this.panel.close();
      return;
    }
    this.panel.open();
    this.host.setToolbarCuratorActive(true);
    this.buildList().catch((e) =>
      this.panel.setBusy(false, "Couldn't build the list: " + String((e as Error)?.message ?? e)),
    );
  }

  /**
   * Tokenize the WHOLE track and rank what's left once known and mined words are out.
   *
   * renderTargetLine resolves its dictionary passes one line at a time, which is right for one
   * cue and hopeless for a thousand. Every pass splits into "collect unknown forms" and "apply",
   * so batching them costs the episode three background round-trips instead of three per line —
   * and because they're the same passes, the curator segments exactly like the subtitle line.
   */
  private async buildList(): Promise<void> {
    const cues = this.host.targetTrack?.cues ?? [];
    if (!cues.length) {
      this.panel.setCandidates([]);
      return;
    }
    this.panel.setBusy(false, `Reading ${cues.length} lines…`);
    const lines: TokenizedCue[] = cues.map((cue) => ({ cue, tokens: tokenize(cue.text, this.host.settings.targetLang) }));

    if (normalizeLang(this.host.settings.targetLang) === "ja") {
      const across = (fn: (t: Token[]) => string[]) => [...new Set(lines.flatMap((l) => fn(l.tokens)))];

      const splits = across(unknownForms);
      if (splits.length) recordForms(splits, await resolveForms(splits));
      for (const l of lines) l.tokens = splitKnownTokens(l.tokens).tokens;

      const runs = across(unknownRunForms);
      if (runs.length) recordForms(runs, await resolveForms(runs));
      for (const l of lines) l.tokens = mergeKnownRuns(l.tokens).tokens;

      if (this.host.settings.compoundLookup) {
        const pairs = across(unknownPairs);
        if (pairs.length) recordExists(pairs, await hasTerms(pairs));
        for (const l of lines) l.tokens = mergeKnownCompounds(l.tokens).tokens;
      }
    }

    const cands = collectCandidates(lines, {
      isKnown: (d) => {
        const st = this.host.known.get(d);
        return st === "KNOWN" || st === "IGNORED";
      },
    });

    // Keep the segmentation each candidate came from: mining rebuilds the card from these exact
    // tokens, so the bolding and compound candidates match the row you approved.
    this.tokensByWord.clear();
    const byCue = new Map(lines.map((l) => [l.cue.id, l.tokens]));
    for (const c of cands) this.tokensByWord.set(c.dict, byCue.get(c.cueId) ?? []);

    this.panel.setBusy(false, `Ranking ${cands.length} words…`);
    const freq = (await chrome.runtime
      .sendMessage({ type: "bulkFreq", terms: cands.map((c) => c.dict) })
      .catch(() => null)) as BulkFreqResponse | null;
    if (freq?.ok) {
      attachFrequencies(cands, new Map(freq.freqs.map((f) => [f.term, { value: f.value, display: f.display }])));
    }
    this.panel.setCandidates(cands);
  }

  /**
   * A new subtitle track invalidates every candidate: they carry cue ids and token indices into
   * the OLD track, so mining them afterwards would build cards from the wrong lines. Rebuild if
   * the panel is on screen, otherwise just drop them. A run in flight is left alone — it's
   * already reading from the list it started with, and cancelling mid-card would be worse.
   */
  invalidate(): void {
    if (this.mining) return;
    this.tokensByWord.clear();
    this.panel.setCandidates([]);
    if (this.panel.isOpen()) {
      this.buildList().catch(() => this.panel.setCandidates([]));
    }
  }

  /** Jump the video to a candidate's example line so you can hear it before deciding. */
  private previewCandidate(c: Candidate): void {
    const cue = this.host.targetTrack?.cues.find((x) => x.id === c.cueId);
    if (!cue) return;
    this.host.seek(cue.start + this.host.settings.subOffset);
    this.host.video?.play().catch(() => {});
  }

  /**
   * Mine an approved list. Each card takes the same path as a queued one (so Kiku dedupe, the
   * translation pass and field mapping behave identically), but media is opt-in: it's captured
   * in real time, so a run WITH clips costs one line of playback per card while a text-only run
   * is limited only by AnkiConnect.
   */
  private async mineCurated(picked: Candidate[], withMedia: boolean): Promise<void> {
    if (this.mining) return;
    if (!this.host.settings.ankiDeck || !this.host.settings.ankiModel) {
      this.host.toast("Set your Anki deck & note type in the extension options first.");
      return;
    }
    if (withMedia && !this.host.video) {
      this.host.toast("Open the video first, or mine without media.");
      return;
    }
    this.mining = true;
    this.abort = false;
    this.host.hidePopup();
    const wasPaused = this.host.video?.paused ?? true;
    if (withMedia) await chrome.runtime.sendMessage({ type: "muteTab", on: true }).catch(() => {});

    const added: string[] = [];
    let failed = 0;
    try {
      for (let i = 0; i < picked.length; i++) {
        if (this.abort) break;
        const c = picked[i];
        const tail = withMedia ? " (muted — you can look away)" : "";
        this.panel.setBusy(true, `Mining ${i + 1}/${picked.length}: ${c.dict}…${tail}`);
        const ok = await this.mineCandidate(c, withMedia).catch(() => false);
        if (ok) added.push(c.dict);
        else failed++;
      }
    } finally {
      if (withMedia) {
        await chrome.runtime.sendMessage({ type: "muteTab", on: false }).catch(() => {});
        if (!wasPaused) this.host.video?.play().catch(() => {});
      }
      this.mining = false;
      this.panel.removeMined(added);
      this.panel.setBusy(false);
    }
    const stopped = this.abort ? " — stopped" : "";
    this.host.toast(
      failed
        ? `Bulk mine: ${added.length} added, ${failed} failed${stopped}`
        : `Bulk mine complete — ${added.length} added ✓${stopped}`,
    );
  }

  /** One curated card, rebuilt from the segmentation the curator showed. */
  private mineCandidate(c: Candidate, withMedia: boolean): Promise<boolean> {
    const tokens = this.tokensByWord.get(c.dict) ?? [];
    const token = tokens[c.index];
    if (!token) return Promise.resolve(false);
    const cue = this.host.targetTrack?.cues.find((x) => x.id === c.cueId) ?? null;
    return this.host.mineCard(token, boldedSentence(tokens, c.index), cue, buildCandidates(tokens, c.index), {
      reading: token.reading,
      quiet: true,
      noMedia: !withMedia,
    });
  }
}
