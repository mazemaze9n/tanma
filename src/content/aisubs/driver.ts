// AI subtitles for the YouTube video in this tab. Runs in the watching tab's content script:
//   1. arm the MAIN-world tap here, so whatever the player buffers around the playhead is kept;
//   2. ask the background for 16× worker windows covering the rest of the range;
//   3. poll the shared IndexedDB; once a chunk's padded window is covered, decode it to 16 kHz
//      mono MP3 and have the background send it to the speech-to-text provider;
//   4. convert segments → cues for that chunk's owned window and hand the merged track out.
// Chunks are done playhead-first. Long videos are done one stretch (maxAheadMin) at a time: when
// the playhead nears the end of what's done, the next stretch is fetched. Results are cached per
// video id.

import type { Cue } from "../../common/types";
import { buildWebm } from "../../lib/webm";
import { clearVideo, getClusters, getInit, listClusters, purgeOld } from "../../lib/stt/grabStore";
import { missingRanges, needsExtend, stretchAt, planChunk, priorityOrder, slices, type ChunkPlan, type ClusterRef } from "../../lib/stt/plan";
import { mergeCues, segmentsToCues, type SttSegment } from "../../lib/stt/cues";
import { loadStt, sttNeedsKey, type SttSettings } from "../../lib/stt/settings";
import { bytesToBase64, decodeMono16k, encodeMp3 } from "./encode";
import { TapReceiver, youtubeVideoId } from "./tapReceiver";
import { sabrDownload } from "./sabrDownload";

const PAD_SEC = 10;
const TICK_MS = 1500;
const MAX_INFLIGHT = 2;
const CACHE_PREFIX = "tnm:aisubs:";

export interface AiSubsProgress {
  done: number;
  total: number;
  /** Seconds of the range with captured audio. */
  captured: number;
  rangeStart: number;
  rangeEnd: number;
}

export interface AiSubsCallbacks {
  onCues(cues: Cue[], progress: AiSubsProgress): void;
  onStatus(text: string, level: "info" | "error"): void;
  /** Called whenever a stretch finishes (the track so far), not only at the very end. */
  onFinished?(cues: Cue[]): void;
  /** working = fetching/transcribing; following = idle, waiting for the playhead to need more;
   *  done = the whole video is transcribed; stopped = gave up (error). */
  onState?(state: AiSubsState): void;
}

interface CacheEntry {
  model: string;
  lang: string;
  duration: number;
  chunkSec: number;
  chunks: Record<number, Omit<Cue, "id">[]>;
  complete: boolean;
  at: number;
}

type TranscribeReply =
  | { ok: true; segments: SttSegment[]; model: string; via?: "main" | "backup" }
  | { ok: false; error: string; status?: number; retryAfter?: number };

export type AiSubsState = "working" | "following" | "done" | "stopped";

export class AiSubsDriver {
  private stopped = false;
  private timer = 0;
  private tap: TapReceiver | null = null;
  private job: string | null = null;
  private inflight = new Set<number>();
  private attempts = new Map<number, number>();
  /** Chunks given up on this session: never cached, retried on the next start. */
  private failed = new Set<number>();
  private statusInflight = false;
  private pausedUntil = 0;
  private chunks: Record<number, Omit<Cue, "id">[]> = {};
  private s!: SttSettings;
  private videoId = "";
  private duration = 0;
  /** Chunks this session wants transcribed. Grows as the playhead moves (see needsExtend). */
  private wanted: number[] = [];
  private modelUsed = "";
  /** Which service answered last, to announce switches to/from the backup once. */
  private lastVia: "main" | "backup" = "main";
  /** Worker rounds started for the current stretch (first + re-fetches of holes). */
  private rounds = 0;
  /** No more workers: finish from this tab's own playback (bot check, or holes after retries). */
  private liveOnly = false;
  /** Everything wanted is done; waiting for the playhead to need more. */
  private idle = false;
  /** An audio acquisition (or the switch to idle) is in progress: don't extend meanwhile. */
  private busy = false;
  private abort = new AbortController();
  private onRuntime = (m: { type?: string; job?: string; reason?: string }) => {
    if (m?.type === "aiSubsJobEnded" && m.job === this.job) void this.onJobEnded(m.reason ?? "done");
  };

  constructor(
    private readonly lang: string,
    private readonly cb: AiSubsCallbacks,
  ) {}

  get id(): string {
    return this.videoId;
  }

  async start(): Promise<void> {
    const vid = youtubeVideoId();
    const v = this.videoEl();
    if (!vid || !v) return this.fail("AI subtitles: open a YouTube video first.");
    this.videoId = vid;
    this.duration = await waitDuration(v);
    if (this.stopped) return;
    if (!this.duration) return this.fail("AI subtitles: couldn't read the video's duration.");
    this.s = await loadStt();
    if (!this.s.apiKey && sttNeedsKey(this.s.baseUrl)) {
      return this.fail("AI subtitles: add your speech-to-text API key in the dashboard first.");
    }

    // Cached (possibly partial) result for this video.
    const cached = await this.loadCache();
    if (this.stopped) return;
    if (cached) this.chunks = cached.chunks;
    if (Object.keys(this.chunks).length) this.emit();

    void purgeOld();
    chrome.runtime.onMessage.addListener(this.onRuntime);
    this.timer = window.setInterval(() => void this.tick(), TICK_MS);
    this.extend(v.currentTime || 0, true);
    void this.tick();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    this.disarmTap();
    this.abort.abort();
    chrome.runtime.onMessage.removeListener(this.onRuntime);
    if (this.job) chrome.runtime.sendMessage({ type: "aiSubsCancel", job: this.job }).catch(() => {});
    this.job = null;
  }

  private videoEl(): HTMLVideoElement | null {
    return document.querySelector<HTMLVideoElement>("#movie_player video, video");
  }

  private stretchOpts() {
    return { chunkSec: this.s.chunkSec, duration: this.duration, maxAheadSec: this.s.maxAheadMin * 60 };
  }

  private pending(): number[] {
    return this.wanted.filter((k) => !this.chunks[k] && !this.failed.has(k));
  }

  private wholeVideoWanted(): boolean {
    return this.wanted.length >= Math.ceil(this.duration / this.s.chunkSec);
  }

  /** Want the stretch at `t`, and start fetching its audio if anything there is still missing. */
  private extend(t: number, first = false): void {
    for (const k of stretchAt(t, this.stretchOpts())) if (!this.wanted.includes(k)) this.wanted.push(k);
    this.wanted.sort((a, b) => a - b);
    if (!this.pending().length) {
      if (first) {
        this.cb.onStatus("AI subtitles loaded from cache.", "info");
        void this.goIdle();
      }
      return;
    }
    this.idle = false;
    this.rounds = 0;
    this.armTap();
    this.cb.onState?.("working");
    this.cb.onStatus(first ? "AI subtitles: fetching audio…" : `AI subtitles: fetching ${fmtTime(this.hull()[0])}–${fmtTime(this.hull()[1])}…`, "info");
    this.busy = true;
    void this.acquire(t).finally(() => (this.busy = false));
  }

  private armTap(): void {
    if (this.tap) return;
    this.tap = new TapReceiver(this.videoId);
    window.postMessage({ source: "tnm-cmd", cmd: "audioTap", on: true }, "*");
  }

  private disarmTap(): void {
    if (!this.tap) return;
    window.postMessage({ source: "tnm-cmd", cmd: "audioTap", on: false }, "*");
    this.tap.dispose();
    this.tap = null;
  }

  /** [first second, last second] spanned by the wanted chunks. */
  private hull(): [number, number] {
    if (!this.wanted.length) return [0, 0];
    const cs = this.s.chunkSec;
    return [this.wanted[0] * cs, Math.min(this.duration, (this.wanted[this.wanted.length - 1] + 1) * cs)];
  }

  private planOpts() {
    const [a, b] = this.hull();
    return { chunkSec: this.s.chunkSec, padSec: PAD_SEC, duration: this.duration, rangeStart: a, rangeEnd: b };
  }

  private async spawnWorkers(playhead: number, ranges?: { start: number; end: number }[]): Promise<void> {
    if (this.liveOnly || this.stopped) return;
    this.rounds++;
    let parts: { start: number; end: number }[];
    if (ranges) {
      // Re-fetch holes: one worker per hole (long holes split), capped at the worker count.
      parts = ranges.flatMap((r) => slices(r.start, r.end, Math.max(1, this.s.workers), 120)).slice(0, Math.max(1, this.s.workers) * 2);
    } else {
      // Grab only what's still missing, playhead-side first.
      const pend = this.pending();
      if (!pend.length) return;
      const from = Math.max(0, Math.min(...pend) * this.s.chunkSec - PAD_SEC);
      const to = Math.min(this.duration, (Math.max(...pend) + 1) * this.s.chunkSec + PAD_SEC);
      parts = slices(from, to, Math.max(1, this.s.workers), 120);
    }
    parts.sort((a, b) => dist(a, playhead) - dist(b, playhead));
    const res = (await chrome.runtime
      .sendMessage({
        type: "aiSubsSpawn",
        videoId: this.videoId,
        slices: parts,
        screen: { left: (screen as Screen & { availLeft?: number }).availLeft ?? 0, top: (screen as Screen & { availTop?: number }).availTop ?? 0, width: screen.availWidth, height: screen.availHeight },
      })
      .catch((e) => ({ ok: false, error: String(e) }))) as { ok: boolean; job?: string; error?: string };
    if (this.stopped) {
      if (res?.ok && res.job) chrome.runtime.sendMessage({ type: "aiSubsCancel", job: res.job }).catch(() => {});
      return;
    }
    if (res?.ok && res.job) {
      this.job = res.job;
      return;
    }
    this.liveOnly = true;
    this.cb.onStatus(`AI subtitles: couldn't open capture windows (${res?.error ?? "unknown"}); using this tab only.`, "error");
  }

  /**
   * Get the audio for the pending chunks: direct SABR download first (seconds, no windows),
   * playhead side first; then 16× capture windows for whatever it couldn't fetch.
   */
  private async acquire(playhead: number): Promise<void> {
    if (this.s.directDownload) {
      const cs = this.s.chunkSec;
      // Two passes: from the playhead's chunk onwards, then the part before it.
      const cur = Math.floor(playhead / cs);
      const passes = [this.pending().filter((k) => k >= cur), this.pending().filter((k) => k < cur)].filter((p) => p.length);
      for (const ks of passes) {
        if (this.stopped) return;
        const range = {
          start: Math.max(0, Math.min(...ks) * cs - PAD_SEC),
          end: Math.min(this.duration, (Math.max(...ks) + 1) * cs + PAD_SEC),
        };
        const r = await sabrDownload(this.videoId, range, { signal: this.abort.signal });
        console.info(`[tnm-aisubs] direct download ${range.start}-${range.end}s: ${r.ok ? "ok" : `failed (${r.error})`}, reached ${r.reached.toFixed(0)}s, ${(r.bytes / 1048576).toFixed(1)} MB in ${(r.ms / 1000).toFixed(1)} s`);
        if (!r.ok) {
          if (!this.stopped) this.cb.onStatus(`AI subtitles: direct download didn't work (${r.error}); using capture windows instead…`, "info");
          break;
        }
      }
      if (this.stopped) return;
      // Anything still missing? Let the windows fetch exactly that.
      const raw = await listClusters(this.videoId).catch(() => []);
      const refs = raw.map((c) => ({ start: c.startMs / 1000, end: c.endMs / 1000, initKey: c.initKey }));
      const holes = missingRanges(this.pending(), refs, { chunkSec: this.s.chunkSec, padSec: PAD_SEC, duration: this.duration });
      if (!holes.length) return;
      await this.spawnWorkers(playhead, holes);
      return;
    }
    await this.spawnWorkers(playhead);
  }

  /** All capture windows are gone. Re-fetch holes, or fall back to this tab's playback. */
  private async onJobEnded(reason: string): Promise<void> {
    this.job = null;
    if (this.stopped) return;
    const pending = this.pending();
    if (!pending.length) return;
    if (reason === "botcheck") {
      this.liveOnly = true;
      this.cb.onStatus("AI subtitles: YouTube showed a bot check to the capture windows, so they were closed. Subtitles will keep coming as you watch (audio from this tab only). The check usually clears in a while.", "error");
      return;
    }
    const raw = await listClusters(this.videoId).catch(() => []);
    const refs = raw.map((c) => ({ start: c.startMs / 1000, end: c.endMs / 1000, initKey: c.initKey }));
    const holes = missingRanges(pending, refs, { chunkSec: this.s.chunkSec, padSec: PAD_SEC, duration: this.duration });
    if (!holes.length) return; // everything's captured; tick() will transcribe it
    if (this.rounds < 3) {
      this.cb.onStatus(`AI subtitles: re-fetching ${holes.length} missing part(s)…`, "info");
      await this.spawnWorkers(this.videoEl()?.currentTime ?? 0, holes);
      return;
    }
    this.liveOnly = true;
    this.cb.onStatus("AI subtitles: some parts couldn't be pre-fetched; they'll be filled in as you watch.", "info");
  }

  /** Ask the background whether the capture job is still running (also keeps it awake). */
  private async pollJob(): Promise<void> {
    const job = this.job;
    if (!job || this.statusInflight) return;
    this.statusInflight = true;
    try {
      const r = (await chrome.runtime.sendMessage({ type: "aiSubsJobStatus", job }).catch(() => null)) as { alive: boolean; reason?: string } | null;
      if (r && !r.alive && this.job === job) await this.onJobEnded(r.reason ?? "lost");
    } finally {
      this.statusInflight = false;
    }
  }

  private async tick(): Promise<void> {
    if (this.stopped || Date.now() < this.pausedUntil) return;
    const playhead = this.videoEl()?.currentTime ?? 0;
    if (!this.busy && needsExtend(playhead, this.wanted, this.stretchOpts())) this.extend(playhead);
    if (this.idle) return; // following the playhead; nothing to transcribe right now
    const raw = await listClusters(this.videoId).catch(() => []);
    if (this.stopped) return;
    const refs: ClusterRef[] = raw.map((c) => ({ start: c.startMs / 1000, end: c.endMs / 1000, initKey: c.initKey }));
    void this.pollJob();
    const pending = this.pending().filter((k) => !this.inflight.has(k));
    for (const k of priorityOrder(pending, playhead, this.s.chunkSec)) {
      if (this.inflight.size >= MAX_INFLIGHT) break;
      const plan = planChunk(k, refs, this.planOpts());
      if (plan) void this.process(plan);
    }
    this.emitProgress(refs);
    if (!this.pending().length && !this.inflight.size && !this.busy) await this.goIdle();
  }

  private async process(plan: ChunkPlan): Promise<void> {
    const k = plan.index;
    this.inflight.add(k);
    try {
      const stored = await getClusters(this.videoId, plan.clusters.map((c) => Math.round(c.start * 1000)));
      if (stored.length !== plan.clusters.length) throw new Error("audio chunk vanished from storage");
      const init = await getInit(this.videoId, stored[0].initKey);
      if (!init) throw new Error("missing audio init segment");
      const file = buildWebm(init.bytes, stored.map((c) => c.bytes));
      const pcm = await decodeMono16k(file);
      const mp3 = encodeMp3(pcm);
      if (this.stopped) return;
      const reply = (await chrome.runtime.sendMessage({
        type: "aiSubsTranscribe",
        audio: bytesToBase64(mp3),
        mime: "audio/mpeg",
        filename: `${this.videoId}-${k}.mp3`,
        language: this.lang,
      })) as TranscribeReply;
      if (this.stopped) return;
      if (!reply?.ok) {
        const r = reply as Extract<TranscribeReply, { ok: false }>;
        if (r?.status === 429) {
          const wait = (r.retryAfter ?? 20) * 1000;
          this.pausedUntil = Date.now() + wait;
          this.cb.onStatus(`AI subtitles: speech-to-text is busy, retrying in ${Math.round(wait / 1000)} s…${r.error ? ` (${r.error})` : ""}`, "info");
          return;
        }
        if (r?.status === 422) {
          this.fail(`AI subtitles: ${r.error}.`);
          return;
        }
        if (r?.status === 402) {
          this.fail(`AI subtitles: the provider says the account is out of credits (${r.error}).`);
          return;
        }
        if (r?.status === 401 || r?.status === 403) {
          this.fail(`AI subtitles: the provider rejected the API key (${r.error}).`);
          return;
        }
        throw new Error(r?.error ?? "transcription failed");
      }
      this.modelUsed = reply.model;
      if (reply.via && reply.via !== this.lastVia) {
        if (reply.via === "backup") this.cb.onStatus(`AI subtitles: main service is rate-limited; using the backup service (${reply.model}).`, "info");
        else if (this.lastVia === "backup") this.cb.onStatus("AI subtitles: back on the main service.", "info");
        this.lastVia = reply.via;
      }
      this.chunks[k] = segmentsToCues(reply.segments, { offset: plan.audioStart, keepStart: plan.ownStart, keepEnd: plan.ownEnd, maxChars: this.lang === "ja" || this.lang === "zh" ? 40 : 80 });
      this.emit();
      void this.saveCache(false);
    } catch (e) {
      const n = (this.attempts.get(k) ?? 0) + 1;
      this.attempts.set(k, n);
      console.warn(`[tnm-aisubs] chunk ${k} failed (try ${n}):`, e);
      if (n >= 3) {
        this.failed.add(k); // give up for this session (not cached, so the next start retries it)
        this.cb.onStatus(`AI subtitles: chunk ${k + 1} failed (${(e as Error).message}).`, "error");
      }
    } finally {
      this.inflight.delete(k);
    }
  }

  /** Everything wanted so far is done: save, drop the captured audio, and either stop (whole
   *  video done) or keep following the playhead for the next stretch. */
  private async goIdle(): Promise<void> {
    if (this.stopped || this.idle) return;
    this.idle = true;
    this.busy = true;
    try {
      const whole = this.wholeVideoWanted() && !this.failed.size;
      await this.saveCache(whole);
      this.disarmTap();
      if (this.job) {
        chrome.runtime.sendMessage({ type: "aiSubsCancel", job: this.job }).catch(() => {});
        this.job = null;
      }
      await clearVideo(this.videoId).catch(() => {});
      if (this.stopped) return;
      const failedNote = this.failed.size ? ` ${this.failed.size} part(s) failed: start again to retry them.` : "";
      if (this.wholeVideoWanted()) {
        this.cb.onStatus(`AI subtitles ready.${failedNote}`, this.failed.size ? "error" : "info");
        this.cb.onFinished?.(this.track());
        this.stop();
        this.cb.onState?.("done");
      } else {
        this.cb.onStatus(`AI subtitles ready up to ${fmtTime(this.hull()[1])}; more will follow as you watch.${failedNote}`, this.failed.size ? "error" : "info");
        this.cb.onFinished?.(this.track());
        this.cb.onState?.("following");
      }
    } finally {
      this.busy = false;
    }
  }

  private track(): Cue[] {
    return mergeCues(Object.values(this.chunks));
  }

  private emit(): void {
    this.cb.onCues(this.track(), this.progress(null));
  }

  private emitProgress(refs: ClusterRef[]): void {
    this.cb.onCues(this.track(), this.progress(refs));
  }

  private progress(refs: ClusterRef[] | null): AiSubsProgress {
    const [a, b] = this.s ? this.hull() : [0, 0];
    let captured = 0;
    if (refs) {
      let cur = -1;
      for (const c of [...refs].sort((x, y) => x.start - y.start)) {
        const s = Math.max(c.start, cur, a);
        const e = Math.min(c.end, b);
        if (e > s) captured += e - s;
        cur = Math.max(cur, c.end);
      }
    }
    return {
      done: this.wanted.filter((k) => this.chunks[k] || this.failed.has(k)).length,
      total: this.wanted.length,
      captured,
      rangeStart: a,
      rangeEnd: b,
    };
  }

  private fail(msg: string): void {
    this.cb.onStatus(msg, "error");
    this.stop();
    this.cb.onState?.("stopped");
  }

  private cacheKey(): string {
    return `${CACHE_PREFIX}${this.videoId}`;
  }

  private async loadCache(): Promise<CacheEntry | null> {
    const got = (await chrome.storage.local.get(this.cacheKey()))[this.cacheKey()] as CacheEntry | undefined;
    if (!got || got.lang !== this.lang || got.chunkSec !== this.s.chunkSec) return null;
    return got;
  }

  private async saveCache(complete: boolean): Promise<void> {
    const entry: CacheEntry = {
      model: this.modelUsed || this.s.model,
      lang: this.lang,
      duration: this.duration,
      chunkSec: this.s.chunkSec,
      chunks: this.chunks,
      complete,
      at: Date.now(),
    };
    await chrome.storage.local.set({ [this.cacheKey()]: entry });
  }
}

function fmtTime(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function dist(s: { start: number; end: number }, t: number): number {
  return t >= s.start && t < s.end ? 0 : Math.min(Math.abs(s.start - t), Math.abs(s.end - t));
}

async function waitDuration(v: HTMLVideoElement): Promise<number> {
  for (let i = 0; i < 40; i++) {
    if (Number.isFinite(v.duration) && v.duration > 0) return v.duration;
    await new Promise((r) => setTimeout(r, 250));
  }
  return 0;
}
