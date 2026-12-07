// YouTube captions: talks to the MAIN-world inject (tnm-yt messages in, tnm-cmd commands out),
// auto-enables the target-language captions, and turns captured caption bodies into tracks.

import type { Settings, SubtitleTrack, YtCaptionTrack, YtMessage } from "../../common/types";
import { normalizeLang } from "../../lib/tokenizer";
import { normalizeCues, parseYoutubeTimedText } from "../../lib/parsers";
import { postYtCommand } from "./commands";

export interface YoutubeCaptionsHost {
  readonly settings: Settings;
  readonly targetTrack: SubtitleTrack | null;
  readonly secondaryTrack: SubtitleTrack | null;
  setMediaKey(key: string): void;
  setTargetTrack(track: SubtitleTrack | null): void;
  setSecondaryTrack(track: SubtitleTrack | null): void;
  /** Re-resolve the secondary (translation) line now that the track list is known. */
  updateSecondary(): void;
  /** True when the secondary line relies on YouTube's own auto-translate. */
  usesYoutubeTranslate(): boolean;
  toast(msg: string): void;
}

export class YoutubeCaptions {
  /** Caption tracks YouTube lists for the current video. */
  tracks: YtCaptionTrack[] = [];
  /** The current YouTube video id ("" off YouTube / before the first message). */
  videoId = "";
  /** Whether the loaded YouTube target track is auto-generated (asr); manual wins. */
  targetIsAsr = false;
  private captionHintTimer = 0;
  /**
   * Auto-enabling captions can miss the first time (player module not ready, or
   * YouTube doesn't fetch the track), so retry the enable a few times before
   * giving up — this is what otherwise needs a manual CC-button click.
   */
  private captionTries = 0;
  /** True once we've seen a target-language track in YouTube's list — so a genuine
   *  "couldn't load" is worth a toast, but a video that simply has no such captions stays quiet. */
  private sawTargetTrack = false;
  private nativeCaptionStyle: HTMLStyleElement | null = null;

  constructor(private host: YoutubeCaptionsHost) {}

  /** Ask the MAIN-world YouTube inject to re-post its buffered caption tracks + cue bodies. Covers
   *  captures made before this listener existed and cues YouTube serves from cache (no re-fetch). */
  requestReplay(): void {
    postYtCommand({ cmd: "replay" });
  }

  /** Ask the inject to fetch the target track's own caption baseUrl directly, instead of waiting for
   *  YouTube to request it (which never happens on some videos, e.g. asr-only). No-op without tracks. */
  private requestDirectFetch(): void {
    const target = normalizeLang(this.host.settings.targetLang);
    const cands = this.tracks.filter((t) => normalizeLang(t.lang) === target);
    const track = cands.find((t) => t.kind !== "asr") || cands[0];
    if (!track?.baseUrl) return;
    postYtCommand({ cmd: "fetchTrack", baseUrl: track.baseUrl, translateTo: this.translateTo() });
  }

  /**
   * Load YouTube's own captions again, e.g. after AI subtitles were turned off. Manual captions win
   * over auto-generated ones as usual. Returns false when the video is known to have no captions in
   * the target language (so there's nothing to come back to).
   */
  reload(): boolean {
    this.targetIsAsr = false;
    this.captionTries = 0;
    if (this.host.settings.enabled) {
      this.enableTargetCaptions();
      this.requestDirectFetch();
      this.requestReplay(); // bodies YouTube already fetched come back without a new request
      this.scheduleCaptionRetry();
    }
    const target = normalizeLang(this.host.settings.targetLang);
    return !this.tracks.length || this.tracks.some((t) => normalizeLang(t.lang) === target);
  }

  private enableTargetCaptions(): void {
    postYtCommand({ cmd: "enableCaptions", lang: this.host.settings.targetLang, translateTo: this.translateTo() });
  }

  /** window "message" handler — ignores everything that isn't from the inject. */
  onWindowMessage(e: MessageEvent): void {
    const data = e.data as YtMessage | null | undefined;
    if (!data || data.source !== "tnm-yt") return;
    console.info("[tnm] yt msg:", data.kind, data.kind === "captionData" ? `${data.lang}${data.asr ? "(asr)" : ""} ${String(data.body ?? "").length}b` : data.videoId ?? "");
    if (data.kind === "videoChanged") {
      if (data.videoId !== this.videoId) {
        this.videoId = data.videoId;
        this.host.setMediaKey(location.origin + "/watch?v=" + data.videoId);
        this.tracks = [];
        this.targetIsAsr = false;
        this.captionTries = 0;
        this.sawTargetTrack = false;
        clearTimeout(this.captionHintTimer);
        this.host.setTargetTrack(null);
        this.host.setSecondaryTrack(null);
        // Kick the enable now — don't wait for the track-list message, which sometimes lags or
        // never arrives (player not ready). The inject enables by lang (or clicks CC); the retry
        // loop keeps trying, and the "couldn't load" toast is suppressed until we confirm a track.
        if (this.host.settings.enabled) {
          this.enableTargetCaptions();
          this.scheduleCaptionRetry();
        }
      }
    } else if (data.kind === "tracks") {
      this.videoId = data.videoId;
      this.host.setMediaKey(location.origin + "/watch?v=" + data.videoId);
      this.tracks = data.tracks;
      const tracks = data.tracks as YtCaptionTrack[];
      const langs = tracks.map((t) => t.lang + (t.kind === "asr" ? "(asr)" : "")).join(", ");
      console.info("[tnm] YouTube caption tracks:", langs || "none");
      // The cues arrive via captionData (intercepted from YouTube's own request).
      // Auto-enable the target-language captions so that request fires — no manual
      // CC click needed. We still intercept + hide YouTube's native rendering.
      const haveTarget = tracks.some((t) => normalizeLang(t.lang) === normalizeLang(this.host.settings.targetLang));
      if (haveTarget) this.sawTargetTrack = true;
      if (haveTarget && !this.host.targetTrack && this.host.settings.enabled) {
        this.captionTries = 0;
        this.enableTargetCaptions();
        this.requestDirectFetch(); // don't wait for YouTube to fetch — grab the track's baseUrl now
        this.scheduleCaptionRetry();
      }
      // Now that we know the available tracks, resolve the secondary line (official vs MT) and
      // refresh the settings panel's grey-out state.
      this.host.updateSecondary();
    } else if (data.kind === "captionData") {
      this.loadCaptionData(data.lang, data.body, !!data.asr);
    }
  }

  /**
   * Load caption data captured from YouTube's own request (the reliable path —
   * see the inject). Routes to target or secondary track by language.
   */
  private loadCaptionData(lang: string, body: string, asr = false): void {
    const cues = normalizeCues(parseYoutubeTimedText(body, lang));
    if (!cues.length) return;
    const l = normalizeLang(lang);
    const settings = this.host.settings;
    const targetTrack = this.host.targetTrack;
    if (l === normalizeLang(settings.targetLang)) {
      // Don't let an auto-generated track clobber a human-made one already loaded —
      // nor an LLM-CLEANED one (buffer replays re-deliver the raw ASR body forever;
      // the cleaned track is paid-for user work and stays until replaced on purpose).
      if (targetTrack?.cleaned && asr) return;
      // Nor AI subtitles: the user asked for them on purpose (and they cost transcription quota).
      if (targetTrack?.source === "ai") return;
      if (targetTrack && !this.targetIsAsr && asr) return;
      const id = "yt:" + lang + ":" + this.videoId;
      // Buffer replay re-delivers the same body repeatedly — skip if it's already the loaded track.
      if (targetTrack?.id === id && targetTrack.cues.length === cues.length && this.targetIsAsr === asr) return;
      const wasEmpty = !targetTrack;
      clearTimeout(this.captionHintTimer);
      this.targetIsAsr = asr;
      this.host.setTargetTrack({
        id,
        label: `YouTube · ${lang}${asr ? " (auto)" : ""}`,
        lang,
        role: "target",
        source: "youtube",
        cues,
      });
      console.info(`[tnm] loaded ${cues.length} YouTube captions (${lang}${asr ? ", asr" : ""})`);
      if (wasEmpty) this.host.toast(`Loaded ${cues.length} YouTube subtitles (${lang})`);
    } else if (l === normalizeLang(settings.nativeLang) && l !== normalizeLang(settings.targetLang)) {
      const secId = "yt-sec:" + lang + ":" + this.videoId;
      const secondaryTrack = this.host.secondaryTrack;
      if (secondaryTrack?.id === secId && secondaryTrack.cues.length === cues.length) return; // replay dedup
      this.host.setSecondaryTrack({
        id: secId,
        label: `Translation · ${lang}`,
        lang,
        role: "secondary",
        source: "youtube",
        cues,
      });
      console.info(`[tnm] loaded ${cues.length} translation captions (${lang})`);
    }
  }

  /** The language for YouTube to auto-translate the target track into (empty = none). Only when
   *  we're relying on YouTube's own machine translation (secondary mode "yt-translate"). */
  translateTo(): string {
    return this.host.usesYoutubeTranslate() ? this.host.settings.nativeLang : "";
  }

  private scheduleCaptionRetry(): void {
    clearTimeout(this.captionHintTimer);
    this.captionHintTimer = window.setTimeout(() => {
      if (this.host.targetTrack || !this.host.settings.enabled) return; // captions arrived (or disabled)
      // ~30s window (12 × 2.5s): YouTube's player module / caption fetch can be slow, and the
      // track-list message can lag, so keep re-asking (the inject enables by lang or clicks CC).
      if (this.captionTries++ < 12) {
        this.enableTargetCaptions();
        this.requestDirectFetch(); // and try fetching the track's baseUrl directly each round
        this.scheduleCaptionRetry();
      } else if (this.sawTargetTrack) {
        this.host.toast("Couldn't auto-load captions — try YouTube's CC button or import a file.");
      }
    }, 2500);
  }

  /** When we show our own overlay from a YouTube track, hide YouTube's native captions so they
   *  don't double up (we still rely on its fetch for the data). No-op off youtube.com. */
  hideNativeCaptions(hide: boolean): void {
    if (!/youtube\.com$/.test(location.hostname) && !location.hostname.endsWith(".youtube.com")) return;
    if (hide && !this.nativeCaptionStyle) {
      const style = document.createElement("style");
      style.id = "tnm-hide-native-captions";
      style.textContent = ".ytp-caption-window-container, .caption-window { display: none !important; }";
      document.head.append(style);
      this.nativeCaptionStyle = style;
    } else if (!hide && this.nativeCaptionStyle) {
      this.nativeCaptionStyle.remove();
      this.nativeCaptionStyle = null;
    }
  }
}
