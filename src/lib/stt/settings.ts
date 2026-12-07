// AI-subtitle (speech-to-text) settings. Kept under their own storage key so the feature
// doesn't widen the main Settings type. Bring-your-own-key: nothing is bundled.

export interface SttSettings {
  /** OpenAI-compatible base URL, e.g. Groq's https://api.groq.com/openai/v1 */
  baseUrl: string;
  apiKey: string;
  /** Primary model; on a 429 the fallback is tried before waiting. */
  model: string;
  fallbackModel: string;
  /** Optional style prompt (Whisper "prompt"); a punctuated sample nudges 。、 into the output. */
  prompt: string;
  /** Length of one transcription request's owned window, seconds. */
  chunkSec: number;
  /** Try downloading YouTube audio directly over SABR before opening 16× capture windows. */
  directDownload: boolean;
  /** Parallel 16× worker windows used to pre-fetch a YouTube video's audio. */
  workers: number;
  /** Only grab this many minutes ahead of the playhead on long videos (quota guard). */
  maxAheadMin: number;
  /** A second service used while the main one (and its fallback model) is rate-limited. */
  backup: SttService & { enabled: boolean };
  /** OpenRouter only: the upstream providers allowed to serve a request, comma-separated
   *  (e.g. "deepinfra"); no fallback to others. Empty = OpenRouter's default routing. */
  openrouterOnly: string;
  /** Every service's API key, by dashboard service id (groq / openai / openrouter / custom), so
   *  switching service brings back that service's key. `apiKey` / `backup.apiKey` hold the keys in
   *  use; this is only the dashboard's memory. */
  keys: Record<string, string>;
}

/** One speech-to-text service: where to send audio, with which key and model. */
export interface SttService {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export const OPENROUTER_URL = "https://openrouter.ai/api/v1";

export function isOpenRouter(baseUrl: string): boolean {
  return /(^|\/\/)([\w-]+\.)*openrouter\.ai(\/|$)/.test(baseUrl);
}

export const STT_KEY = "tnm:stt";

/** Hosted providers that refuse requests without a key (a local server may not need one). */
export function sttNeedsKey(baseUrl: string): boolean {
  return /api\.groq\.com|api\.openai\.com|openrouter\.ai/.test(baseUrl);
}

export const DEFAULT_STT: SttSettings = {
  baseUrl: "https://api.groq.com/openai/v1",
  apiKey: "",
  model: "whisper-large-v3",
  fallbackModel: "whisper-large-v3-turbo",
  prompt: "こんにちは。今日は、いい天気ですね。",
  chunkSec: 300,
  directDownload: true,
  workers: 3,
  maxAheadMin: 60,
  backup: { enabled: false, baseUrl: OPENROUTER_URL, apiKey: "", model: "openai/whisper-large-v3" },
  openrouterOnly: "deepinfra",
  keys: {},
};

export async function loadStt(): Promise<SttSettings> {
  const got = (await chrome.storage.local.get(STT_KEY))[STT_KEY] as Partial<SttSettings> | undefined;
  return { ...DEFAULT_STT, ...(got ?? {}), backup: { ...DEFAULT_STT.backup, ...(got?.backup ?? {}) }, keys: { ...(got?.keys ?? {}) } };
}

/** Saves run one at a time: each is read-merge-write, so two overlapping saves (e.g. two dashboard
 *  fields edited within the debounce window) would otherwise drop one of the edits. */
let saveChain: Promise<unknown> = Promise.resolve();

export type SttPatch = Omit<Partial<SttSettings>, "backup"> & { backup?: Partial<SttSettings["backup"]> };
// (`keys` in a patch is merged entry by entry, like `backup`.)

export function saveStt(patch: SttPatch): Promise<SttSettings> {
  const run = saveChain.then(async () => {
    const cur = await loadStt();
    const next: SttSettings = { ...cur, ...patch, backup: { ...cur.backup, ...(patch.backup ?? {}) }, keys: { ...cur.keys, ...(patch.keys ?? {}) } };
    await chrome.storage.local.set({ [STT_KEY]: next });
    return next;
  });
  saveChain = run.catch(() => {});
  return run;
}
