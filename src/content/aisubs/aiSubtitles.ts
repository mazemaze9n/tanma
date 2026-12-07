// AI subtitles in the overlay: the toolbar button turns them on and off for the YouTube video in
// this tab. On: an AiSubsDriver's cues become the target track (source "ai"), so they display, look
// up and mine like any other subtitles; the track persists like an imported file and YouTube's own
// captions never replace it (see YoutubeCaptions.loadCaptionData). Off: the driver stops, the saved
// track is dropped and YouTube's captions (manual, else auto) come back. The transcript stays cached
// per video, so turning it on again is instant.

import type { Cue, Settings, SubtitleTrack } from "../../common/types";
import { loadStt, sttNeedsKey } from "../../lib/stt/settings";
import type { AiSubsDriver, AiSubsProgress, AiSubsState } from "./driver";
import { youtubeVideoId } from "./tapReceiver";

export type AiButtonState = "off" | "working" | "following" | "on";

export interface AiSubtitlesHost {
  readonly settings: Settings;
  readonly targetTrack: SubtitleTrack | null;
  setTargetTrack(track: SubtitleTrack): void;
  /** Drop the AI track (and its saved copy) and go back to YouTube's own captions. Returns false
   *  when the video has no YouTube captions in the target language. */
  useYoutubeCaptions(): boolean;
  /** Toolbar button look: idle, busy (spinner), or following the playhead (lit). */
  setToolbarAiState(state: AiButtonState, tip: string): void;
  toast(msg: string): void;
}

const IDLE_TIP = "AI subtitles: transcribe this video's audio (speech-to-text)";
const ON_TIP = "AI subtitles on (click to switch back to YouTube's captions)";

export function isYoutubeWatch(): boolean {
  return /(^|\.)youtube\.com$/.test(location.hostname) && !!youtubeVideoId();
}

export class AiSubtitles {
  private driver: AiSubsDriver | null = null;
  private videoId = "";
  private lang = "";
  /** Signature of the cues last pushed, so unchanged progress ticks don't reset the track. */
  private sig = "";
  private starting = false;

  constructor(private host: AiSubtitlesHost) {}

  get running(): boolean {
    return !!this.driver || this.starting;
  }

  /** Whether the overlay is showing AI subtitles right now. */
  private get showing(): boolean {
    return this.host.targetTrack?.source === "ai";
  }

  /** Toolbar click: AI subtitles on, or off (back to YouTube's captions). */
  toggle(): void {
    if (this.running || this.showing) this.turnOff();
    else void this.start();
  }

  /** Stop transcribing and hand the overlay back to YouTube's captions. */
  turnOff(): void {
    this.stop();
    if (!this.showing) return;
    const has = this.host.useYoutubeCaptions();
    this.host.toast(
      has
        ? "AI subtitles off: back to YouTube's captions. (The transcript stays cached; click again to bring it back.)"
        : "AI subtitles off. This video has no YouTube captions in your target language.",
    );
  }

  async start(): Promise<void> {
    if (this.running) return;
    if (!isYoutubeWatch()) {
      this.host.toast("AI subtitles work on YouTube videos.");
      return;
    }
    this.starting = true;
    try {
      const s = await loadStt();
      if (!s.apiKey && sttNeedsKey(s.baseUrl)) {
        this.host.toast("AI subtitles need a speech-to-text API key: opening the dashboard…");
        chrome.runtime.sendMessage({ type: "aiSubsOpenSettings" }).catch(() => {});
        return;
      }
      const { AiSubsDriver } = await import("./driver");
      this.videoId = youtubeVideoId() ?? "";
      this.lang = this.host.settings.targetLang || "ja";
      this.sig = "";
      const driver: AiSubsDriver = new AiSubsDriver(this.lang, {
        onCues: (cues, progress) => this.driver === driver && this.onCues(cues, progress),
        onStatus: (text, level) => this.driver === driver && this.onStatus(text, level),
        onFinished: (cues) => this.driver === driver && this.onCues(cues, null),
        onState: (state) => this.driver === driver && this.onState(state),
      });
      this.driver = driver;
      this.host.setToolbarAiState("working", "AI subtitles: starting… (click to turn off)");
      void driver.start();
    } finally {
      this.starting = false;
    }
  }

  stop(): void {
    const d = this.driver;
    this.driver = null;
    d?.stop();
    this.idleButton();
  }

  private idleButton(): void {
    this.host.setToolbarAiState(this.showing ? "on" : "off", this.showing ? ON_TIP : IDLE_TIP);
  }

  /** The video changed (SPA navigation): the session belonged to the old one. */
  onMediaChanged(): void {
    if (this.driver && this.driver.id !== youtubeVideoId()) this.stop();
  }

  /** Another track took over the overlay (the user imported a file, picked Jimaku…): stop. */
  onTargetTrackChanged(track: SubtitleTrack | null): void {
    // Idle: the button shows whether AI subtitles are what's on screen (e.g. restored on reload).
    if (!this.running) this.host.setToolbarAiState(track?.source === "ai" ? "on" : "off", track?.source === "ai" ? ON_TIP : IDLE_TIP);
    if (!this.driver || !track) return;
    if (track.source === "ai" || track.source === "youtube" || track.source === "mt") return;
    this.stop();
  }

  private trackId(): string {
    return `ai:${this.lang}:${this.videoId}`;
  }

  private onCues(cues: Cue[], progress: AiSubsProgress | null): void {
    if (progress) this.host.setToolbarAiState(this.stateNow(), this.tip(progress));
    if (!cues.length) return;
    const last = cues[cues.length - 1];
    const sig = `${cues.length}:${last.end.toFixed(2)}:${cues[0].text}:${last.text}`;
    const cur = this.host.targetTrack;
    if (sig === this.sig && cur?.id === this.trackId()) return;
    this.sig = sig;
    this.host.setTargetTrack({
      id: this.trackId(),
      label: `AI · ${this.lang}`,
      lang: this.lang,
      role: "target",
      source: "ai",
      cues: cues.map((c, i) => ({ ...c, id: i })),
    });
  }

  private lastState: AiSubsState = "working";
  private stateNow(): AiButtonState {
    return this.lastState === "following" ? "following" : "working";
  }

  private tip(p: AiSubsProgress): string {
    const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
    return this.lastState === "following"
      ? `AI subtitles ready up to ${fmt(p.rangeEnd)}; more follows as you watch (click to turn off)`
      : `AI subtitles: ${p.done}/${p.total} parts (${pct}%) for ${fmt(p.rangeStart)}–${fmt(p.rangeEnd)} (click to turn off)`;
  }

  private onStatus(text: string, level: "info" | "error"): void {
    console[level === "error" ? "warn" : "info"]("[tnm-aisubs]", text);
    // The direct-download failure carries a long diagnosis: keep that in the console only.
    const short = /direct download didn't work/.test(text) ? "AI subtitles: direct download didn't work; using capture windows instead…" : text;
    this.host.toast(short.length > 180 ? short.slice(0, 177) + "…" : short);
  }

  private onState(state: AiSubsState): void {
    this.lastState = state;
    if (state === "working") this.host.setToolbarAiState("working", "AI subtitles: working… (click to turn off)");
    else if (state === "following") this.host.setToolbarAiState("following", "AI subtitles: following the video (click to turn off)");
    else {
      // done or stopped: the session is over, the track stays (button lit while it's on screen).
      this.driver = null;
      this.idleButton();
    }
  }
}

export { IDLE_TIP as AI_IDLE_TIP };

function fmt(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
