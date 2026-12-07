// Media-capture primitives for mining: seek-and-wait, frame-presented checks, screenshots and
// real-time recording from the page's <video>. Stateless — every function takes the element it
// works on, so a future capture source (e.g. a rolling audio buffer) can sit beside these.

import type { AnkiScreenshotResponse } from "../../common/types";
import { audioBlobToMp3Base64 } from "../mp3";

/** One encoded media blob: base64 data (no data: prefix) plus the file extension to store it as. */
export interface EncodedMedia {
  base64: string;
  ext: string;
}

/** What `recordFromHere` produced: a video-only clip and/or an audio-only clip. */
export interface RecordedLine {
  video: EncodedMedia | null;
  audio: EncodedMedia | null;
}

/** Media captured for one subtitle line — the screenshot (base64 jpeg), the animated clip and
 *  the sentence audio. Per-line, so it is shared by every card mined from the same cue. */
export interface CueMedia {
  still: string | null;
  clip: EncodedMedia | null;
  audio: EncodedMedia | null;
}

/** Resolve once the tab is visible (rendering) again, or after `maxMs`. Batch mining uses this
 *  before a screenshot/clip, since a cross-origin frame can't be captured from a hidden tab. */
export function waitForVisible(maxMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (!document.hidden) return resolve();
    const t0 = performance.now();
    const done = () => {
      if (document.hidden && performance.now() - t0 < maxMs) return;
      document.removeEventListener("visibilitychange", done);
      clearInterval(iv);
      resolve();
    };
    const iv = window.setInterval(done, 400);
    document.addEventListener("visibilitychange", done);
  });
}

/** Hide our overlay (`hostEl`), capture the video frame via the background, then restore. */
export async function captureScreenshot(v: HTMLVideoElement | null, hostEl: HTMLElement): Promise<string | null> {
  if (!v) return null;
  const r = v.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  const prev = hostEl.style.visibility;
  hostEl.style.visibility = "hidden";
  try {
    await new Promise((res) => setTimeout(res, 50)); // let the hide paint before capture
    const res = (await chrome.runtime.sendMessage({
      type: "ankiScreenshot",
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      dpr: window.devicePixelRatio || 1,
    })) as AnkiScreenshotResponse;
    return res?.ok ? res.dataBase64 : null;
  } finally {
    hostEl.style.visibility = prev;
  }
}

/** Set currentTime and resolve once the seek lands ('seeked'), with a fallback. */
export function seekTo(v: HTMLVideoElement, time: number): Promise<void> {
  return new Promise((resolve) => {
    if (!isFinite(time) || Math.abs(v.currentTime - time) < 0.05) return resolve();
    let done = false;
    const fin = () => {
      if (done) return;
      done = true;
      v.removeEventListener("seeked", fin);
      resolve();
    };
    v.addEventListener("seeked", fin);
    try {
      v.currentTime = time;
    } catch {
      fin();
      return;
    }
    setTimeout(fin, 1500); // fallback if 'seeked' never fires
  });
}

/**
 * Wait until the video actually PRESENTS a frame at `time`. 'seeked' alone isn't enough: it can
 * resolve while the compositor (and so captureStream / a screenshot) still holds the previous
 * scene — queue-mined clips opened with ~a second of wherever the player had been before the
 * seek landed. rVFC reports the presented frame's mediaTime; accept only the neighbourhood of
 * the target, re-arming on frames from anywhere else. Returns false if it never got there.
 */
export async function framePresented(v: HTMLVideoElement, time: number, maxMs = 3000): Promise<boolean> {
  const anyV = v as HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: (now: number, meta: { mediaTime: number }) => void) => number;
    cancelVideoFrameCallback?: (handle: number) => void;
  };
  if (!anyV.requestVideoFrameCallback) return true; // no rVFC — 'seeked' is the best we have
  // Paused elements present no frames on their own, and seekTo short-circuits when the
  // currentTime is already right — nudge so there IS a new frame to wait for.
  if (v.paused && Math.abs(v.currentTime - time) < 0.05) {
    try { v.currentTime = time + 0.001; } catch { /* detached */ }
  }
  return new Promise((resolve) => {
    let done = false;
    let handle = 0;
    const fin = (ok: boolean) => {
      if (done) return;
      done = true;
      try { anyV.cancelVideoFrameCallback?.(handle); } catch { /* already fired */ }
      resolve(ok);
    };
    const timer = window.setTimeout(() => fin(false), maxMs);
    const tick = (_now: number, meta: { mediaTime: number }) => {
      if (meta.mediaTime >= time - 0.1 && meta.mediaTime <= time + 1.5) {
        window.clearTimeout(timer);
        fin(true);
        return;
      }
      handle = anyV.requestVideoFrameCallback!(tick);
    };
    handle = anyV.requestVideoFrameCallback(tick);
  });
}

/**
 * Record from the video's CURRENT position (the caller has already seeked there)
 * for `durMs`, capturing the player's stream — the line plays ALOUD (capturing a
 * muted element yields silence, so this is unavoidable; most players do the
 * same). Runs up to two recorders: a VIDEO-only clip (Picture) and an AUDIO-only
 * clip (SentenceAudio) — kept separate so Anki's [sound:] never replays the video.
 * The caller restores the position/play-state afterwards.
 */
export async function recordFromHere(v: HTMLVideoElement, durMs: number, opts: { video: boolean; audio: boolean }): Promise<RecordedLine> {
  const none = { video: null, audio: null };
  const vv = v as HTMLVideoElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream };
  const grab = vv.captureStream?.bind(vv) ?? vv.mozCaptureStream?.bind(vv);
  if (!grab) return none;
  let stream: MediaStream;
  try {
    stream = grab();
  } catch {
    return none;
  }
  const supported = (m: string) => {
    try {
      return MediaRecorder.isTypeSupported(m);
    } catch {
      return false;
    }
  };
  type Kind = "video" | "audio";
  const recs: { kind: Kind; rec: MediaRecorder; chunks: Blob[]; mime: string }[] = [];
  const make = (kind: Kind, tracks: MediaStreamTrack[], candidates: string[]) => {
    if (!tracks.length) return;
    const mime = candidates.find(supported);
    if (!mime) return;
    // Cap bitrate to keep clips small (they only display at ~480px): ~1 Mbps
    // video, ~64 kbps Opus speech. We can't downscale the video's resolution —
    // drawing the cross-origin frame to a canvas taints it — so bitrate is the lever.
    const recOpts: MediaRecorderOptions = { mimeType: mime };
    if (kind === "audio") recOpts.audioBitsPerSecond = 64_000;
    else recOpts.videoBitsPerSecond = 1_000_000;
    try {
      const rec = new MediaRecorder(new MediaStream(tracks), recOpts);
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      recs.push({ kind, rec, chunks, mime });
    } catch {
      /* unsupported */
    }
  };
  // The Picture clip is webm/vp9 — reliable from captureStream. (mp4/H.264 would play
  // on iOS but Chrome records it EMPTY from captureStream here, so we don't use it; the
  // clip is desktop-only, the still-image Picture covers mobile.)
  if (opts.video) make("video", stream.getVideoTracks?.() ?? [], ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]);
  if (opts.audio) make("audio", stream.getAudioTracks?.() ?? [], ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"]);
  if (!recs.length) return none;

  const stops = recs.map((r) => new Promise<Blob | null>((res) => (r.rec.onstop = () => res(r.chunks.length ? new Blob(r.chunks, { type: r.mime }) : null))));
  const rate = v.playbackRate || 1;
  try {
    await v.play().catch(() => {});
    recs.forEach((r) => r.rec.start());
    await new Promise((r) => setTimeout(r, durMs / rate + 120));
    recs.forEach((r) => { try { r.rec.stop(); } catch { /* ignore */ } });
  } catch {
    recs.forEach((r) => { try { r.rec.stop(); } catch { /* ignore */ } });
  }
  const blobs = await Promise.all(stops);
  const out: RecordedLine = { video: null, audio: null };
  for (let i = 0; i < recs.length; i++) {
    const blob = blobs[i];
    if (!blob || !blob.size) continue;
    if (recs[i].kind === "video") {
      out.video = { base64: await blobToDataBase64(blob), ext: "webm" };
    } else {
      // Transcode opus/webm → MP3 so it plays on iOS / AnkiMobile; fall back to the
      // original container (desktop-only) if decoding fails.
      const mp3 = await audioBlobToMp3Base64(blob).catch(() => null);
      out.audio = mp3 ? { base64: mp3, ext: "mp3" } : { base64: await blobToDataBase64(blob), ext: "webm" };
    }
  }
  return out;
}

/** Blob → base64 (no data: prefix) via FileReader. Splits on "base64," (not the
 *  first comma) because video MIME types contain a comma, e.g. codecs=vp9,opus. */
export function blobToDataBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result);
      const i = s.indexOf("base64,");
      resolve(i >= 0 ? s.slice(i + 7) : "");
    };
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
