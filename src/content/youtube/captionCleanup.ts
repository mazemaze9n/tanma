// LLM cleanup of YouTube auto (ASR) captions: rewrite the text, keep the timing.

import type { CleanSubsResponse, SubtitleTrack } from "../../common/types";
import { splitCleanedCues } from "../../lib/parsers";

export interface CaptionCleanupHost {
  readonly targetTrack: SubtitleTrack | null;
  readonly video: HTMLVideoElement | null;
  /** Whether the loaded YouTube target track is auto-generated. */
  readonly targetIsAsr: boolean;
  /** The show title to give the model (the top page's, when we're a player iframe). */
  readonly topPageTitle: string | undefined;
  setTargetTrack(track: SubtitleTrack): void;
  openBrowser(): void;
  setToolbarCleanActive(on: boolean): void;
  toast(msg: string): void;
}

export class CaptionCleanup {
  /** True while an LLM cleanup pass is running (button shows a spinner, second clicks ignored). */
  private cleaningSubs = false;

  constructor(private host: CaptionCleanupHost) {}

  /**
   * Rewrite the loaded ASR track's TEXT with the LLM (punctuation + sentence structure +
   * obvious-mishear fixes), keeping each cleaned line mapped back onto the ASR cue that
   * produced it — YouTube's per-word timings are good, so the timing is NOT touched.
   *
   * The track is sent to the model in numbered chunks; the model is asked to answer with the
   * same numbering. Robustness: if the line count still drifts (a model merging/splitting
   * lines), fall back to proportional distribution across the drifted span so timing never
   * desyncs from the text. The original track stays in the browser panel list — cleaning is
   * reversible by loading the plain captions again (or a file).
   */
  async run(): Promise<void> {
    if (this.cleaningSubs) return;
    const t = this.host.targetTrack;
    const v = this.host.video;
    if (!t || !v || this.cleaningSubs) return;
    if (!t.cleaned && !(t.source === "youtube" && this.host.targetIsAsr)) {
      this.host.toast("Cleanup works on YouTube auto captions.");
      return;
    }
    if (t.cues.length < 4) return;
    this.cleaningSubs = true;
    this.host.setToolbarCleanActive(true);
    this.host.toast(`Cleaning ${t.cues.length} lines with the LLM…`);
    const started = Date.now();
    try {
      const title = this.host.topPageTitle || document.title.replace(/\s*[-–]\s*YouTube\s*$/i, "").trim();
      // Numbered lines are the mapping mechanism: "n| text" in, "n| text" out. Chunks of 60
      // keep each request small (a 2h VOD ≈ 2.5k cues ≈ 40 requests) and one bad chunk can't
      // ruin the whole track.
      const CHUNK = 60;
      const lines: string[] = t.cues.map((c) => c.text.replace(/\s+/g, " ").trim());
      const cleaned: (string | null)[] = new Array(t.cues.length).fill(null);
      for (let i = 0; i < lines.length; i += CHUNK) {
        const lo = i;
        const hi = Math.min(lines.length, i + CHUNK);
        const numbered = lines.slice(lo, hi).map((txt, k) => `${lo + k + 1}| ${txt}`).join("\n");
        const res = (await chrome.runtime.sendMessage({
          type: "cleanSubs",
          text: numbered,
          lang: t.lang,
          title,
        })) as CleanSubsResponse;
        if (!res?.ok) throw new Error(res?.error || "LLM request failed");
        // Parse "n| text" back out; tolerate "N." / bare-N prefixes and blank lines.
        for (const raw of res.text.split("\n")) {
          const line = raw.trim();
          if (!line) continue;
          const m = /^(\d{1,4})\s*[|.)\-:]\s*(.*)$/.exec(line);
          if (!m) continue; // commentary/stray line — ignore
          const n = parseInt(m[1], 10);
          if (n < lo + 1 || n > hi) continue; // out of this chunk's range
          cleaned[n - 1] = m[2].trim();
        }
        // Any cue the model dropped keeps its original text (never lose a line).
        for (let k = lo; k < hi; k++) if (cleaned[k] === null) cleaned[k] = lines[k];
        this.host.toast(`Cleaning… ${Math.min(hi, lines.length)}/${lines.length}`);
      }
      // Build the cleaned track: same cue count, same timings, text swapped.
      const cues = t.cues.map((c, i) => ({ ...c, text: cleaned[i] ?? c.text }));
      // The LLM may have merged two fragments into one sentence ("…。" ending mid-cue): split
      // any cue that now contains complete sentences, sharing timing proportionally.
      const split = splitCleanedCues(cues);
      this.host.setTargetTrack({
        id: t.id.replace(/^yt:/, "yt-clean:"),
        label: `YouTube · ${t.lang} (auto, cleaned)`,
        lang: t.lang,
        role: "target",
        source: "youtube",
        cleaned: true,
        cues: split,
      });
      this.host.openBrowser();
      this.host.toast(`Cleaned ${split.length} lines in ${Math.round((Date.now() - started) / 1000)}s`);
      console.info(`[tnm] cleaned ${t.cues.length} cues → ${split.length} cues via LLM`);
    } catch (e) {
      this.host.toast(`Cleanup failed: ${String((e as Error)?.message ?? e).slice(0, 80)}`);
    } finally {
      this.cleaningSubs = false;
      this.host.setToolbarCleanActive(false);
    }
  }
}
