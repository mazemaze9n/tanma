// Direct audio download over YouTube's SABR protocol (via LuanRT's `googlevideo`), from the
// watching tab: no playback, no worker windows. It borrows the credentials the player itself
// uses. The MAIN-world tap hands over a snapshot of the player's latest SABR request: the streaming
// URL with its already-transformed `n`, its headers, and its protobuf body (client info, ustreamer
// config, proof-of-origin token). The snapshot also carries the player response's format list.
// The downloaded audio goes through the same StreamStore → IndexedDB path as captured audio, so
// everything downstream (chunking, transcription, cues) is shared.
//
// Fragile by nature: YouTube changes SABR and its token rules. Any failure here is reported, and
// the driver falls back to the 16× capture windows for whatever is still missing.

import { SabrStream } from "googlevideo/sabr-stream";
import { VideoPlaybackAbrRequest } from "googlevideo/protos";
import { buildSabrFormat, EnabledTrackTypes } from "googlevideo/utils";
import type { SabrFormat } from "googlevideo/shared-types";
import { newStats, StreamStore, WriteQueue, type TapStats } from "./tapReceiver";

interface SabrInfo {
  videoId: string | null;
  lengthSeconds: number;
  serverAbrStreamingUrl: string | null;
  ustreamerConfig: string | null;
  formats: Record<string, unknown>[];
  clientVersion: string | null;
  request: {
    url: string;
    body: ArrayBuffer;
    headers: Record<string, string>;
    credentials: RequestCredentials | null;
    mode: RequestMode | null;
    /** Video the player was on when it sent this request (the tap drops ad-time requests). */
    videoId: string | null;
    at: number;
  } | null;
  diag?: TeeDiag;
}

/** What the MAIN-world tee has seen on this page (see youtube-audio.ts). */
interface TeeDiag {
  fetchPost: number;
  fetchGet: number;
  xhrPost: number;
  xhrGet: number;
  adSkipped: number;
  unreadable: number;
  bodyTypes: Record<string, number>;
  recorded: number;
  noVideoId: number;
  lastSnapVideo: string | null;
  sampleGet: string | null;
  fetchReplaced: boolean;
}

/** One line explaining why no usable request was found. */
export function describeDiag(d: TeeDiag | undefined, videoId: string): string {
  if (!d) return "tap not loaded on this page (reload the tab)";
  const posts = d.fetchPost + d.xhrPost;
  const gets = d.fetchGet + d.xhrGet;
  const types = Object.entries(d.bodyTypes).map(([k, n]) => `${k}×${n}`).join(" ") || "-";
  const parts = [`media requests seen: fetch POST ${d.fetchPost}, fetch GET ${d.fetchGet}, XHR POST ${d.xhrPost}, XHR GET ${d.xhrGet}`];
  if (posts) parts.push(`bodies ${types}, recorded ${d.recorded}, during ads ${d.adSkipped}, unreadable ${d.unreadable}, no video id ${d.noVideoId}`);
  if (d.lastSnapVideo && d.lastSnapVideo !== videoId) parts.push(`last snapshot is for ${d.lastSnapVideo}`);
  if (!posts && !gets) parts.push(d.fetchReplaced ? "window.fetch was replaced after the tap (another script?)" : "player media traffic is not going through page fetch/XHR");
  else if (!posts) parts.push("this session streams with plain GET requests, not SABR");
  if (d.sampleGet) parts.push(`sample GET: ${d.sampleGet}`);
  return parts.join("; ");
}

export interface SabrResult {
  ok: boolean;
  /** Highest captured audio time, seconds. */
  reached: number;
  error?: string;
  bytes: number;
  ms: number;
}

/** Headers a page can't set on fetch (the browser drops or refuses them). */
const FORBIDDEN = /^(accept-encoding|content-length|host|origin|referer|cookie|connection|user-agent|sec-|proxy-)/i;

export function requestSabrInfo(timeoutMs = 3000): Promise<SabrInfo | null> {
  const reqId = Math.random().toString(36).slice(2);
  return new Promise((resolve) => {
    const onMsg = (e: MessageEvent) => {
      const d = e.data as { source?: string; kind?: string; reqId?: string; info?: SabrInfo | null } | null;
      if (e.source !== window || d?.source !== "tnm-audio" || d.kind !== "sabrInfo" || d.reqId !== reqId) return;
      window.removeEventListener("message", onMsg);
      clearTimeout(t);
      resolve(d.info ?? null);
    };
    const t = setTimeout(() => {
      window.removeEventListener("message", onMsg);
      resolve(null);
    }, timeoutMs);
    window.addEventListener("message", onMsg);
    window.postMessage({ source: "tnm-cmd", cmd: "sabrInfo", reqId }, "*");
  });
}

/** Read a stream to its end, discarding everything (errors included). */
export async function drain(s: ReadableStream<unknown>): Promise<void> {
  const r = s.getReader();
  try {
    for (;;) if ((await r.read()).done) return;
  } catch {
    /* stream errored or aborted: nothing to keep anyway */
  }
}

function u8ToBase64(u8: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000) as unknown as number[]);
  return btoa(s);
}

/** Lowest-bitrate audio-only WebM/Opus track in the original language: plenty for speech-to-text. */
export function pickAudioFormat(formats: SabrFormat[]): SabrFormat | undefined {
  const audio = formats.filter((f) => f.hasAudio && !f.hasVideo && /webm/i.test(f.mimeType ?? "") && !f.isDrc);
  const original = audio.filter((f) => f.isOriginal || (!f.isDubbed && !f.isAutoDubbed && !f.isDescriptive));
  const pool = original.length ? original : audio;
  return [...pool].sort((a, b) => a.bitrate - b.bitrate)[0];
}

/**
 * Download [start, end) seconds of `videoId`'s audio into the shared store.
 * Resolves when the range is covered, the stream ends, it stalls, or it fails.
 */
export async function sabrDownload(
  videoId: string,
  range: { start: number; end: number },
  opts: { signal?: AbortSignal; stallMs?: number; onProgress?: (stats: TapStats) => void } = {},
): Promise<SabrResult> {
  const t0 = Date.now();
  const stats = newStats();
  const result = (ok: boolean, error?: string, bytes = 0): SabrResult => ({ ok, error, reached: stats.maxEnd, bytes, ms: Date.now() - t0 });

  const info = await requestSabrInfo();
  if (!info || !info.formats.length) return result(false, `player info unavailable (${describeDiag(info?.diag, videoId)})`);
  if (info.videoId && info.videoId !== videoId) return result(false, "player is on a different video");
  if (!info.request) return result(false, `no SABR request for this video (${describeDiag(info.diag, videoId)})`);
  if (info.request.videoId !== videoId) return result(false, "the player's SABR request is for a different video");

  let body: ReturnType<typeof VideoPlaybackAbrRequest.decode>;
  try {
    body = VideoPlaybackAbrRequest.decode(new Uint8Array(info.request.body));
  } catch (e) {
    return result(false, `couldn't read the player's SABR request (${(e as Error).message})`);
  }
  const poToken = body.streamerContext?.poToken;
  const clientInfo = body.streamerContext?.clientInfo ?? { clientName: 1, clientVersion: info.clientVersion ?? undefined };
  const ustreamer = body.videoPlaybackUstreamerConfig?.length ? u8ToBase64(body.videoPlaybackUstreamerConfig) : info.ustreamerConfig;
  if (!ustreamer) return result(false, "no ustreamer config");

  let formats: SabrFormat[];
  try {
    formats = info.formats.map((f) => buildSabrFormat(f as never));
  } catch (e) {
    return result(false, `couldn't read formats (${(e as Error).message})`);
  }
  const audioFormat = pickAudioFormat(formats);
  if (!audioFormat) return result(false, "no WebM/Opus audio format offered");

  // Reuse the player's own request headers (minus ones a page can't set) so the CORS shape matches.
  const playerHeaders = Object.fromEntries(Object.entries(info.request.headers).filter(([k]) => !FORBIDDEN.test(k)));
  // Mirror the player's credentials/mode too; keep BOTH abort signals (ours, and the library's own,
  // which it uses for stream.abort() and its request timeout).
  const { credentials, mode } = info.request;
  const fetchFunction: typeof fetch = (input, init) => {
    const headers = Object.keys(playerHeaders).length ? playerHeaders : (init?.headers as Record<string, string>);
    const signals = [opts.signal, init?.signal ?? undefined].filter((x): x is AbortSignal => !!x);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    return fetch(input, {
      ...init,
      headers,
      ...(credentials ? { credentials } : {}),
      ...(mode ? { mode } : {}),
      signal,
    });
  };

  const stream = new SabrStream({
    videoId,
    fetchFunction,
    serverAbrStreamingUrl: info.request.url,
    videoPlaybackUstreamerConfig: ustreamer,
    clientInfo,
    poToken: poToken?.length ? u8ToBase64(poToken) : undefined,
    formats,
    callbacks: {
      // The player keeps minting fresh tokens; hand over whatever it used most recently.
      onMintPoToken: async () => {
        const fresh = await requestSabrInfo();
        const same = fresh?.request?.videoId === videoId ? fresh.request : null;
        const b = same ? VideoPlaybackAbrRequest.decode(new Uint8Array(same.body)) : null;
        const tok = b?.streamerContext?.poToken ?? poToken;
        if (!tok) throw new Error("no proof-of-origin token available");
        return tok;
      },
      onReloadPlayerResponse: async () => {
        const fresh = await requestSabrInfo();
        if (!fresh?.request || fresh.request.videoId !== videoId) throw new Error("player has no fresh SABR request for this video");
        const b = VideoPlaybackAbrRequest.decode(new Uint8Array(fresh.request.body));
        const cfg = b.videoPlaybackUstreamerConfig?.length ? u8ToBase64(b.videoPlaybackUstreamerConfig) : fresh.ustreamerConfig;
        return { serverAbrStreamingUrl: fresh.request.url, videoPlaybackUstreamerConfig: cfg ?? ustreamer };
      },
    },
  });

  const queue = new WriteQueue();
  const store = new StreamStore(videoId, stats, queue, range);
  let bytes = 0;
  let lastProgress = Date.now();
  const stallMs = opts.stallMs ?? 25_000;
  let streamError: string | null = null;
  stream.on("error", (e) => (streamError = e?.message ?? String(e)));

  let audioStream: ReadableStream<ArrayBufferView>;
  try {
    const started = stream.start({
      audioFormat,
      enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY,
      startTimeMs: Math.max(0, Math.floor(range.start * 1000)),
      isPostLiveDvr: false,
      maxRetries: 3,
      stallDetectionMs: stallMs,
    });
    audioStream = started.audioStream;
    // Do NOT cancel the unused video stream: in googlevideo, cancelling either track stream aborts the
    // whole SabrStream ("Stream aborted"). Drain it instead, so it never holds back the audio.
    void drain(started.videoStream);
  } catch (e) {
    return result(false, `SABR start failed (${(e as Error).message})`);
  }

  const reader = audioStream.getReader();
  const watchdog = setInterval(() => {
    if (Date.now() - lastProgress > stallMs) void reader.cancel("stalled").catch(() => {});
  }, 1000);
  try {
    for (;;) {
      if (opts.signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      const u8 = value instanceof Uint8Array ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      bytes += u8.byteLength;
      lastProgress = Date.now();
      store.push(u8);
      opts.onProgress?.(stats);
      if (stats.maxEnd >= range.end + 1) break;
    }
  } catch (e) {
    streamError ??= (e as Error).message;
  } finally {
    clearInterval(watchdog);
    void stream.abort().catch(() => {});
    await queue.flush();
  }
  const covered = stats.maxEnd >= Math.min(range.end, (info.lengthSeconds || Infinity)) - 1;
  if (covered) return result(true, undefined, bytes);
  if (Date.now() - lastProgress > stallMs) return result(false, "SABR stream stalled", bytes);
  return result(false, streamError ?? (bytes ? "stream ended early" : "no audio received"), bytes);
}
