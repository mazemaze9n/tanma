// OpenAI-compatible speech-to-text client (Groq, OpenAI, OpenRouter, or a local server speaking the
// same API such as speaches / faster-whisper-server). Runs in the background service worker, so the
// request uses the extension's host permissions rather than the page's CORS rules.
//
// Order of attempts: main model → main fallback model → backup service. A rate-limited (429) or
// unavailable (5xx / network) attempt is put on a cooldown, so while e.g. Groq is limited, parts go
// straight to the backup instead of hitting Groq first every time.

import type { SttSegment } from "./cues";
import { isOpenRouter, sttNeedsKey, type SttService, type SttSettings } from "./settings";

export class SttError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Seconds to wait before retrying (429), if the server said. */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

export interface SttRequest {
  audio: Blob;
  filename: string;
  language: string;
  prompt?: string;
}

export interface SttResult {
  segments: SttSegment[];
  model: string;
  /** Which service answered ("main" or "backup"). */
  via: "main" | "backup";
  /** Seconds of audio the server reports (for quota display). */
  duration?: number;
}

/** Upload limit shared by Groq, OpenAI and OpenRouter (multipart); bigger files are refused before sending. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** Default pause for a rate-limited / unavailable attempt when the server gives no Retry-After. */
const COOLDOWN_429_SEC = 60;
const COOLDOWN_DOWN_SEC = 30;
/** A backup that errors (key, credits, route, bad reply…) is left alone this long; the main service is waited for. */
const COOLDOWN_BROKEN_SEC = 15 * 60;

/** attempt id → epoch ms it may be tried again. Service-worker memory; a restart just retries. */
const cooldowns = new Map<string, number>();

export function resetCooldowns(): void {
  cooldowns.clear();
}

function host(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.replace(/^api\./, "");
  } catch {
    return baseUrl;
  }
}

async function toBase64(blob: Blob): Promise<string> {
  const u8 = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000) as unknown as number[]);
  return btoa(s);
}

/**
 * One request. OpenRouter gets the JSON form: provider routing (`only`) is documented for JSON
 * bodies, not multipart. Everyone else gets the OpenAI multipart upload.
 */
async function once(req: SttRequest, svc: SttService, model: string, s: SttSettings): Promise<{ segments: SttSegment[]; duration?: number }> {
  if (req.audio.size > MAX_UPLOAD_BYTES) throw new SttError(`audio chunk is ${(req.audio.size / 1048576).toFixed(1)} MB (limit 25 MB)`, 413);
  const url = `${svc.baseUrl.replace(/\/+$/, "")}/audio/transcriptions`;
  const auth: Record<string, string> = svc.apiKey ? { Authorization: `Bearer ${svc.apiKey}` } : {};
  let init: RequestInit;
  if (isOpenRouter(svc.baseUrl)) {
    const only = s.openrouterOnly
      .split(",")
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    const body: Record<string, unknown> = {
      model,
      input_audio: { data: await toBase64(req.audio), format: (/\.(\w+)$/.exec(req.filename)?.[1] ?? "mp3").toLowerCase() },
      response_format: "verbose_json",
      timestamp_granularities: ["segment"],
      temperature: 0,
    };
    if (req.language) body.language = req.language;
    if (req.prompt) body.prompt = req.prompt;
    // Pinned: only these upstreams, in this order, never another one.
    if (only.length) body.provider = { only, order: only, allow_fallbacks: false };
    init = { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body) };
  } else {
    const form = new FormData();
    form.append("file", req.audio, req.filename);
    form.append("model", model);
    form.append("response_format", "verbose_json");
    form.append("timestamp_granularities[]", "segment");
    form.append("temperature", "0");
    if (req.language) form.append("language", req.language);
    if (req.prompt) form.append("prompt", req.prompt);
    init = { method: "POST", headers: auth, body: form };
  }
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (e) {
    throw new SttError(`couldn't reach ${host(svc.baseUrl)} (${(e as Error)?.message ?? e})`, 0);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const ra = Number(res.headers.get("retry-after"));
    let msg = parseError(body) || `${res.status} ${res.statusText}`;
    if (res.status === 404 && isOpenRouter(svc.baseUrl) && s.openrouterOnly.trim()) msg += ` (no allowed OpenRouter provider "${s.openrouterOnly}" can serve ${model})`;
    throw new SttError(msg, res.status, Number.isFinite(ra) && ra > 0 ? ra : undefined);
  }
  const json = (await res.json()) as { segments?: SttSegment[]; text?: string; duration?: number };
  // Text but no segments = the provider ignored verbose_json: there are no timings to make
  // subtitles from. Say so instead of silently producing an empty track. (Silence → no text.)
  if (!Array.isArray(json.segments) && String(json.text ?? "").trim()) {
    throw new SttError(`${model} returned text without timestamps (no verbose_json segments); pick a Whisper model`, 422);
  }
  const segments = Array.isArray(json.segments)
    ? json.segments.map((g) => ({
        start: Number(g.start) || 0,
        end: Number(g.end) || 0,
        text: String(g.text ?? ""),
        no_speech_prob: g.no_speech_prob,
        avg_logprob: g.avg_logprob,
        compression_ratio: g.compression_ratio,
      }))
    : [];
  return { segments, duration: json.duration };
}

function parseError(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string };
    return typeof j.error === "string" ? j.error : j.error?.message ?? "";
  } catch {
    return body.slice(0, 200);
  }
}

interface Attempt {
  id: string;
  svc: SttService;
  model: string;
  via: "main" | "backup";
}

function attempts(s: SttSettings): Attempt[] {
  const main: SttService = { baseUrl: s.baseUrl, apiKey: s.apiKey, model: s.model };
  const out: Attempt[] = [{ id: `main|${s.baseUrl}|${s.model}`, svc: main, model: s.model, via: "main" }];
  if (s.fallbackModel && s.fallbackModel !== s.model) out.push({ id: `main|${s.baseUrl}|${s.fallbackModel}`, svc: main, model: s.fallbackModel, via: "main" });
  const b = s.backup;
  if (b?.enabled && b.baseUrl && b.model && (b.apiKey || !sttNeedsKey(b.baseUrl))) {
    out.push({ id: `backup|${b.baseUrl}|${b.model}`, svc: b, model: b.model, via: "backup" });
  }
  return out;
}

/**
 * Transcribe one chunk, walking main model → fallback model → backup service past rate limits.
 * Throws SttError(429, retryAfter) only when every option is cooling down, so the caller waits.
 */
export async function transcribe(req: SttRequest, s: SttSettings): Promise<SttResult> {
  const list = attempts(s);
  const notes: string[] = [];
  for (const a of list) {
    if ((cooldowns.get(a.id) ?? 0) > Date.now()) continue;
    try {
      const r = await once(req, a.svc, a.model, s);
      cooldowns.delete(a.id);
      return { ...r, model: a.model, via: a.via };
    } catch (e) {
      if (!(e instanceof SttError)) throw e;
      const label = a.via === "backup" ? `backup (${host(a.svc.baseUrl)})` : a.model;
      if (e.status === 429) {
        cooldowns.set(a.id, Date.now() + (e.retryAfter ?? COOLDOWN_429_SEC) * 1000);
        notes.push(`${label} rate-limited`);
        continue;
      }
      if (e.status === 0 || e.status >= 500) {
        cooldowns.set(a.id, Date.now() + COOLDOWN_DOWN_SEC * 1000);
        notes.push(`${label} unavailable`);
        continue;
      }
      // The backup is only a stand-in: whatever ITS problem is (key, credits, route, a reply
      // without timestamps…), don't fail the whole run over it. Park it and wait for the main
      // service instead; the reason goes into the status message.
      if (a.via === "backup") {
        cooldowns.set(a.id, Date.now() + COOLDOWN_BROKEN_SEC * 1000);
        notes.push(`${label}: ${e.message}`);
        continue;
      }
      throw e;
    }
  }
  // Everything is cooling down: wait for whichever frees up first.
  const now = Date.now();
  const next = Math.min(...list.map((a) => cooldowns.get(a.id) ?? now));
  const wait = Math.max(5, Math.ceil((next - now) / 1000));
  throw new SttError(notes.length ? notes.join("; ") : "all speech-to-text services are rate-limited", 429, wait);
}
