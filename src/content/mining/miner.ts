// Builds one Anki card from a looked-up word: dictionary fields, word audio, the line's
// screenshot / clip / sentence audio, pitch, the optional AI translation, then AnkiConnect.

import type { AiTranslateResponse, AnkiMineResponse, Cue, Settings, SubtitleTrack, Token } from "../../common/types";
import { buildLapisFields } from "../../lib/anki/fields";
import type { MinedStore } from "../../lib/storage";
import { normalizeLang } from "../../lib/tokenizer";
import { pitchFields } from "../../lib/pitch";
import { yomitanGlossary } from "../ui/structured";
import { fetchLookup, fetchWordAudioDataUrl } from "../lookup/api";
import { captureScreenshot, framePresented, recordFromHere, seekTo, waitForVisible, type CueMedia } from "./capture";

/** Inline cap so mined Picture media isn't huge on the card (works on any deck). */
const MEDIA_STYLE = "max-width:480px;max-height:360px;height:auto";

/** Per-card options. Batch (queue / curated) mining sets these; a live ＋ mine passes none. */
export interface MineOptions {
  /** Pin the reading captured when the word was queued (instead of the live popup's). */
  reading?: string;
  /** Suppress per-card toasts and the popup's ＋→✓ flip. */
  quiet?: boolean;
  /** The timing offset to place the line with (defaults to the current offset). */
  offset?: number;
  /** Skip the picture / clip / sentence audio (all captured in real time). */
  noMedia?: boolean;
}

/** What the miner reads from the app. Getters, so it always sees the current values. */
export interface MinerHost {
  readonly settings: Settings;
  readonly video: HTMLVideoElement | null;
  readonly targetTrack: SubtitleTrack | null;
  /** Our overlay's host element (hidden while a screenshot is taken). */
  readonly overlayHost: HTMLElement;
  readonly mined: MinedStore;
  /** Stable media identity — part of the per-cue media cache key. */
  persistKey(): string;
  toast(msg: string): void;
  /** The reading currently shown in the look-up popup ("" if none). */
  popupReading(): string;
  /** Flip the open look-up popup's ＋ to ✓. */
  markPopupMined(): void;
}

export class Miner {
  private mining = false;
  /** Captured media for one subtitle line, reused when several words are mined from the SAME
   *  cue (queue batch / curated list): the screenshot, clip and sentence audio are per-line, so
   *  re-recording them per word would just replay the line N times. Invalidate on a new track,
   *  a new media key or a changed offset — the capture depends on all three. */
  private cueMediaCache: ({ key: string } & CueMedia) | null = null;

  constructor(private host: MinerHost) {}

  /** Drop the per-cue media cache (new track / new media). */
  resetMediaCache(): void {
    this.cueMediaCache = null;
  }

  /** Dialogue around the mined line for the translator prompt: `trContextBefore` lines before and
   *  `trContextAfter` after, with the mined line marked. We hold the WHOLE track, so unlike a text
   *  hooker we can look forward too — Japanese often resolves dropped subjects in the next line. */
  private mineContext(cue: Cue | null): string {
    const cues = this.host.targetTrack?.cues ?? [];
    if (!cue || !cues.length) return "";
    let i = cues.findIndex((c) => c.id === cue.id);
    if (i < 0) i = cues.findIndex((c) => c.start === cue.start && c.text === cue.text);
    if (i < 0) return "";
    const before = Math.max(0, Math.trunc(this.host.settings.trContextBefore));
    const after = Math.max(0, Math.trunc(this.host.settings.trContextAfter));
    const lines: string[] = [];
    for (let k = Math.max(0, i - before); k <= Math.min(cues.length - 1, i + after); k++) {
      lines.push((k === i ? "→ " : "  ") + cues[k].text);
    }
    return lines.join("\n");
  }

  private mineMiscInfo(): string {
    const t = this.host.video?.currentTime ?? 0;
    const m = Math.floor(t / 60);
    const s = Math.floor(t % 60).toString().padStart(2, "0");
    return `${document.title} · ${m}:${s} · ${location.href}`;
  }

  /** Gather word + sentence + definition + screenshot + word/sentence audio → AnkiConnect.
   *  Returns whether the card landed (ok or duplicate). `opts` drives batch queue mining:
   *  reading pins the reading captured when queued; quiet suppresses the per-card toasts/popup flip. */
  async mineCard(
    token: Token,
    sentence: string,
    cue: Cue | null,
    candidates: string[] = [],
    opts: MineOptions = {},
  ): Promise<boolean> {
    if (this.mining) return false;
    if (!this.host.settings.ankiDeck || !this.host.settings.ankiModel) {
      this.host.toast("Set your Anki deck & note type in the extension options first.");
      return false;
    }
    this.mining = true;
    if (!opts.quiet) this.host.toast("Mining…");
    try {
      const media: { filename: string; dataBase64: string }[] = [];
      const stamp = Date.now();

      // definition / glossary / frequency from the offline lookup. Render the
      // structured glossary to HTML (the same formatted list the popup shows) —
      // flattening it to text produced the run-on "jumble". MainDefinition = the
      // top dictionary's glossary; Glossary = every dictionary's, with headings.
      const result = await fetchLookup(token, this.host.settings.targetLang, candidates).catch(() => null);
      const sections = result?.sections ?? [];
      // A matched multi-word expression (歳食う) becomes the card's word.
      const dict = result?.matchedTerm || token.dict;
      // The lemma reading from the dictionary (おもう), NOT the conjugated surface reading
      // the token carries (おもいます) — used for ExpressionReading + word audio.
      // Honour a reading the user manually switched to in the popup; else the looked-up lemma reading.
      // For a batch (quiet) mine the popup is closed/elsewhere — use the reading captured when the
      // word was queued, not whatever the live popup shows.
      const liveReading = opts.quiet ? "" : this.host.popupReading();
      const lemmaReading = opts.reading || liveReading || result?.reading || token.reading;
      // Emit Yomitan's exact glossary structure (yomitan-glossary > ol >
      // li[data-dictionary]) so the lapis template's JS can separate dictionaries,
      // de-duplicate the primary from the glossary, and parse pitch.
      // MainDefinition = ONE dictionary (chosen, else auto-prefer Jitendex/JMdict,
      // else first); Glossary = ALL dictionaries (lapis hides the primary's dict).
      const pick = this.host.settings.ankiMainDict;
      const mainSection =
        (pick && sections.find((s) => s.dictTitle === pick)) ||
        sections.find((s) => /jmdict|jitendex/i.test(s.dictTitle)) ||
        sections[0];
      const definition = mainSection ? yomitanGlossary([mainSection]) : "";
      const glossary = yomitanGlossary(sections);
      const f0 = result?.frequencies?.[0];
      const frequency = f0 ? `${f0.dict.split(/[\s(]/)[0]}: ${f0.display}` : "";
      const freqSort = f0 ? String(f0.value) : "";

      // word audio (JapanesePod101, JA only)
      let wordAudioFilename: string | undefined;
      if (this.host.settings.ankiCaptureWordAudio && normalizeLang(this.host.settings.targetLang) === "ja") {
        const dataUrl = await fetchWordAudioDataUrl(dict, lemmaReading, this.host.settings.targetLang).catch(() => null);
        const b64 = dataUrl?.split(",")[1];
        if (b64) {
          wordAudioFilename = `tnm_w_${stamp}.mp3`;
          media.push({ filename: wordAudioFilename, dataBase64: b64 });
        }
      }

      // Media (Picture + SentenceAudio). Position the video AT the mined line
      // first — when mining from the browser the player can be elsewhere, so we
      // seek (and wait for it to land) before grabbing the frame AND the audio,
      // then restore the original position/play-state.
      let pictureHtml: string | undefined;
      let sentenceAudioFilename: string | undefined;
      const v = this.host.video;
      const animated = this.host.settings.ankiCaptureImage && this.host.settings.ankiAnimatedImage;
      // Bulk mining can opt out of the picture/clip/sentence-audio entirely: all three are
      // captured in REAL TIME from the <video>, so a 40-card run would otherwise cost 40 lines
      // of forced playback. Word audio is a plain fetch, so it stays on.
      const wantClip = !opts.noMedia && this.host.settings.ankiCaptureImage && animated;
      const wantStill = !opts.noMedia && this.host.settings.ankiCaptureImage && !animated;
      const wantSentenceAudio = !opts.noMedia && this.host.settings.ankiCaptureSentenceAudio;
      // Queued items carry the offset from when they were queued (opts.offset); a live ＋ mine uses
      // the current offset. So re-aligning drifting subs later won't shift already-queued lines.
      const offset = opts.offset ?? this.host.settings.subOffset;
      const cueStart = cue && v ? Math.max(0, cue.start + offset) : 0;
      const cueEnd = cue && v ? cue.end + offset : 0;
      const atCue = !!(cue && v && v.currentTime >= cueStart - 0.1 && v.currentTime < cueEnd);
      const needRecord = wantClip || wantSentenceAudio;
      const willSeek = !!(v && cue && (needRecord || (wantStill && !atCue)));
      const origTime = v?.currentTime ?? 0;
      const origPaused = v?.paused ?? true;
      // Batch mining runs muted and may be backgrounded, but a cross-origin screenshot/clip can
      // only be captured while the tab is actually rendering — wait for it to be visible again.
      if (opts.quiet && (wantStill || wantClip) && document.hidden) await waitForVisible(120_000);
      // Several words mined from the SAME line share one capture: the still/clip/sentence-audio
      // are per-line, so replay the scene once and reuse it for every card from that cue.
      // Keyed on line id + offset (the capture depends on where the line sits); cleared when the
      // track or media changes. Word audio is per-word and stays outside this.
      const cacheKey = `${this.host.persistKey()}|${this.host.targetTrack?.id ?? "-"}|${cue?.id ?? "-"}|${offset}`;
      const cacheHit = this.cueMediaCache?.key === cacheKey ? this.cueMediaCache : null;
      this.cueMediaCache = null; // invalid unless the capture below re-fills it
      // True when the cache already covers everything this card wants — no capture, so no
      // seek (and no restore in the finally): the player never has to move at all.
      const fullHit =
        !!cacheHit && (!wantStill || !!cacheHit.still) && (!wantClip || !!cacheHit.clip) && (!wantSentenceAudio || !!cacheHit.audio);
      try {
        if (cacheHit) {
          if (wantStill && cacheHit.still) {
            const fn = `tnm_i_${stamp}.jpg`;
            media.push({ filename: fn, dataBase64: cacheHit.still });
            pictureHtml = `<img src="${fn}" style="${MEDIA_STYLE}">`;
          }
          if (wantClip && cacheHit.clip) {
            const fn = `tnm_clip_${stamp}.${cacheHit.clip.ext}`;
            media.push({ filename: fn, dataBase64: cacheHit.clip.base64 });
            pictureHtml = `<video src="${fn}" autoplay loop muted playsinline style="${MEDIA_STYLE}"></video>`;
          }
          if (wantSentenceAudio && cacheHit.audio) {
            const fn = `tnm_s_${stamp}.${cacheHit.audio.ext}`;
            media.push({ filename: fn, dataBase64: cacheHit.audio.base64 });
            sentenceAudioFilename = fn;
          }
        }
        // Whatever the cache didn't cover still needs a real capture (with its seek/restore).
        if (v && cue && (!cacheHit || (wantStill && !cacheHit.still) || (wantClip && !cacheHit.clip) || (wantSentenceAudio && !cacheHit.audio))) {
          if (wantStill && !cacheHit?.still) {
            if (!atCue) {
              v.pause();
              await seekTo(v, cueStart); // move to the mined line's frame
              await framePresented(v, cueStart); // …and is actually PRESENTING it, not the old scene
            }
            const b64 = await captureScreenshot(this.host.video, this.host.overlayHost).catch(() => null);
            if (b64) {
              const fn = `tnm_i_${stamp}.jpg`;
              media.push({ filename: fn, dataBase64: b64 });
              pictureHtml = `<img src="${fn}" style="${MEDIA_STYLE}">`;
            }
          }
          if (needRecord && ((wantClip && !cacheHit?.clip) || (wantSentenceAudio && !cacheHit?.audio))) {
            this.host.toast("Recording line…");
            v.pause();
            await seekTo(v, cueStart); // start of the mined line
            await framePresented(v, cueStart); // the seeked event can beat the presented frame — record the line, not the previous scene
            const durMs = Math.min(12000, Math.max(300, (cue.end - cue.start) * 1000));
            const { video, audio } = await recordFromHere(v, durMs, { video: wantClip && !cacheHit?.clip, audio: wantSentenceAudio && !cacheHit?.audio }).catch(() => ({ video: null, audio: null }));
            if (wantClip && video) {
              // The Picture is the recorded loop as a webm <video>. This plays on desktop AND on
              // iOS/AnkiMobile (modern WebKit decodes VP9/webm), and for the <img>-only Kiku note type a
              // companion Kiku plugin renders it — so no lossy WebP re-encode is needed. (History has the
              // WebP converter, src/content/webp.ts, if a plugin-free img fallback is ever wanted.)
              const fn = `tnm_clip_${stamp}.${video.ext}`;
              media.push({ filename: fn, dataBase64: video.base64 });
              pictureHtml = `<video src="${fn}" autoplay loop muted playsinline style="${MEDIA_STYLE}"></video>`;
            }
            if (wantSentenceAudio && audio) {
              const fn = `tnm_s_${stamp}.${audio.ext}`;
              media.push({ filename: fn, dataBase64: audio.base64 });
              sentenceAudioFilename = fn;
            }
          }
        }
      } finally {
        if (v && willSeek && !fullHit) {
          await seekTo(v, origTime).catch(() => {});
          if (origPaused) v.pause();
          else v.play().catch(() => {});
        }
      }
      // Keep what this capture produced for the next card from the same line: a full cache
      // (every wanted kind got media) survives; a partial one is dropped so the next card from
      // the same cue retries the missing piece rather than mining with a gap.
      if (cue && v) {
        const has = (prefix: string) => media.find((m) => m.filename.startsWith(prefix));
        const still = has(`tnm_i_${stamp}.`);
        const clip = has(`tnm_clip_${stamp}.`);
        const audio = has(`tnm_s_${stamp}.`);
        const stillOk = !wantStill || still;
        const clipOk = !wantClip || clip;
        const audioOk = !wantSentenceAudio || audio;
        if (stillOk && clipOk && audioOk) {
          this.cueMediaCache = {
            key: cacheKey,
            still: still ? still.dataBase64 : null,
            clip: clip ? { base64: clip.dataBase64, ext: clip.filename.split(".").pop() || "webm" } : null,
            audio: audio ? { base64: audio.dataBase64, ext: audio.filename.split(".").pop() || "mp3" } : null,
          };
        }
      }

      // Pitch accent for the card (lapis' PitchPosition/PitchCategories fields).
      const pitchEntry = result?.pitches?.find((pe) => pe.reading === lemmaReading) ?? result?.pitches?.[0];
      const pitch = pitchEntry ? pitchFields(pitchEntry.positions, pitchEntry.reading) : { position: "", categories: "" };

      const fields = buildLapisFields({
        word: dict,
        reading: lemmaReading,
        surface: token.surface,
        sentence,
        definition,
        glossary,
        frequency,
        freqSort,
        pitchPosition: pitch.position,
        pitchCategories: pitch.categories,
        misc: this.mineMiscInfo(),
        wordAudioFilename,
        sentenceAudioFilename,
        pictureHtml,
      });

      // Mined-line translation (Kiku's SentenceTranslation, or whichever field is configured).
      // fields.Sentence already carries <b> around the surface, so the model can carry it across.
      if (this.host.settings.trEnabled && this.host.settings.trField) {
        const tr = (await chrome.runtime
          .sendMessage({
            type: "aiTranslate",
            sentence: fields.Sentence ?? "",
            word: dict,
            title: document.title || "",
            context: this.mineContext(cue),
          })
          .catch(() => null)) as AiTranslateResponse | null;
        if (tr?.ok && tr.text) fields[this.host.settings.trField] = tr.text;
        else if (tr && !tr.ok && !opts.quiet) this.host.toast("Translation: " + tr.error);
      }

      const res = (await chrome.runtime.sendMessage({
        type: "ankiMine",
        card: { deck: this.host.settings.ankiDeck, model: this.host.settings.ankiModel, fields, media, tags: ["tnm"] },
      })) as AnkiMineResponse;

      if (res?.ok || res?.error === "duplicate") {
        // Track it locally either way (a duplicate means it's already in the deck).
        this.host.mined.add(dict, sentence);
        if (!opts.quiet) {
          this.host.markPopupMined(); // flip the popup's ＋ to ✓
          this.host.toast(res?.ok ? "✓ Added to Anki" : "Already in Anki (duplicate)");
        }
        return true;
      }
      if (!opts.quiet) this.host.toast("Anki: " + (res?.error ?? "failed"));
      return false;
    } catch (e) {
      if (!opts.quiet) this.host.toast("Mining failed: " + String((e as Error)?.message ?? e));
      return false;
    } finally {
      this.mining = false;
    }
  }
}
