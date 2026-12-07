// The secondary (translation) line: decides where it comes from — an official track, YouTube's
// own auto-translate, or our machine translation — and runs the machine-translation cache.

import type { Cue, Settings, SubtitleTrack, TranslateResponse, YtCaptionTrack } from "../../common/types";
import { normalizeLang } from "../../lib/tokenizer";
import { postYtCommand } from "../youtube/commands";

/** Where the secondary line comes from for the current media + settings. */
export type SecondaryMode = "official" | "yt-translate" | "mt" | "off";

export interface SecondaryLineHost {
  readonly settings: Settings;
  /** YouTube's caption tracks for the current video (empty off YouTube). */
  readonly ytTracks: YtCaptionTrack[];
  /** The current YouTube video id ("" off YouTube). */
  readonly ytVideoId: string;
  readonly secondaryTrack: SubtitleTrack | null;
  readonly targetCues: Cue[];
  /** Index of the current (or last) target cue. */
  readonly targetHint: number;
  setSecondaryTrack(track: SubtitleTrack | null): void;
  /** Blank the overlay's secondary line. */
  clearOverlaySecondary(): void;
  /** Tell the settings panel which languages have an official translation track. */
  setAvailableSecondary(langs: string[]): void;
}

export class SecondaryLine {
  /** True when our own machine translation drives the secondary line (no track-based translation). */
  mtOn = false;
  /** Target-line text → its machine translation, filled lazily as you watch. */
  private mtCache = new Map<string, string>();
  private mtPending = new Set<string>();

  constructor(private host: SecondaryLineHost) {}

  /** Languages with a real/official translation track for the current media (so "Show
   *  translation when available" can use them, and the settings panel can grey out the rest). */
  officialLangs(): Set<string> {
    const target = normalizeLang(this.host.settings.targetLang);
    const langs = new Set<string>();
    for (const t of this.host.ytTracks) {
      if (t.kind === "asr") continue; // auto-transcription, not an official translation
      const l = normalizeLang(t.lang);
      if (l && l !== target) langs.add(l);
    }
    // An imported / embedded native track counts as official.
    const secondaryTrack = this.host.secondaryTrack;
    if (secondaryTrack && secondaryTrack.source !== "mt") {
      const l = normalizeLang(secondaryTrack.lang);
      if (l && l !== target) langs.add(l);
    }
    return langs;
  }

  /** Where the secondary (translation) line comes from for the current media + settings. */
  mode(): SecondaryMode {
    const settings = this.host.settings;
    const native = normalizeLang(settings.nativeLang);
    if (!native || native === normalizeLang(settings.targetLang)) return "off";
    if (settings.showSecondary && this.officialLangs().has(native)) return "official";
    if (settings.showMachineTranslation) {
      // YouTube's own auto-translate is free + instant and is Google MT, so use it on YouTube
      // when the provider is Google; everywhere else (and for DeepL) use our own translator.
      return this.host.ytVideoId && settings.mtProvider === "google" ? "yt-translate" : "mt";
    }
    return "off";
  }

  /** Decide + drive the secondary line. Called when settings, tracks, or the video change. */
  update(): void {
    this.host.setAvailableSecondary([...this.officialLangs()]);
    const mode = this.mode();
    this.mtOn = mode === "mt";
    if (mode === "off") {
      if (this.host.secondaryTrack) this.host.setSecondaryTrack(null);
      this.host.clearOverlaySecondary();
      return;
    }
    if (mode === "mt") {
      if (this.host.secondaryTrack) this.host.setSecondaryTrack(null); // our MT drives syncSecondary instead
      this.prime();
      return;
    }
    if (!this.host.ytVideoId) return; // non-YouTube "official": the loaded track is already the secondary
    const settings = this.host.settings;
    const native = normalizeLang(settings.nativeLang);
    const secondaryTrack = this.host.secondaryTrack;
    if (mode === "yt-translate") {
      if (secondaryTrack?.source === "youtube" && normalizeLang(secondaryTrack.lang) === native) return;
      if (secondaryTrack && normalizeLang(secondaryTrack.lang) !== native) this.host.setSecondaryTrack(null);
      postYtCommand({ cmd: "enableCaptions", lang: settings.targetLang, translateTo: settings.nativeLang });
    } else if (mode === "official") {
      if (secondaryTrack && normalizeLang(secondaryTrack.lang) === native) return; // already loaded
      postYtCommand({ cmd: "enableCaptions", lang: settings.nativeLang, translateTo: "" });
    }
  }

  /** Changing the language/target invalidates cached machine translations. */
  clearCache(): void {
    this.mtCache.clear();
  }

  /** Kick off machine translation of the current target line + a few upcoming ones. */
  private prime(): void {
    const cues = this.host.targetCues;
    if (!cues.length) return;
    const start = Math.max(0, this.host.targetHint);
    this.request(cues.slice(start, start + 4).map((c) => c.text));
  }

  /** Translate the given target lines via the background (cached + deduped); fill mtCache. */
  request(texts: string[]): void {
    const need = texts.map((t) => t.trim()).filter((t) => t && !this.mtCache.has(t) && !this.mtPending.has(t));
    if (!need.length) return;
    for (const t of need) this.mtPending.add(t);
    chrome.runtime
      .sendMessage({ type: "translate", texts: need, from: this.host.settings.targetLang, to: this.host.settings.nativeLang })
      .then((res: TranslateResponse) => {
        if (res?.ok) need.forEach((t, i) => this.mtCache.set(t, res.texts[i] ?? ""));
      })
      .catch(() => {})
      .finally(() => need.forEach((t) => this.mtPending.delete(t)));
  }

  /** The cached machine translation of a target line ("" until it arrives). */
  translationOf(text: string): string {
    return this.mtCache.get(text.trim()) ?? "";
  }
}
