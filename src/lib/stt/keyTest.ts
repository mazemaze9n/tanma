// Checking a speech-to-text API key without sending audio (no quota used). Runs in the background
// service worker (extension host permissions); kept free of chrome.* so it can be unit-tested.

/** OpenRouter's model lists are public, so they can't vouch for a key: ask about the key itself
 *  (GET /key), and list the speech models from its transcription catalogue. */
export async function testOpenRouterKey(baseUrl: string, apiKey: string): Promise<{ ok: boolean; models?: string[]; credits?: string; error?: string }> {
  const base = baseUrl.replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/key`, { headers: { Authorization: `Bearer ${apiKey}` } });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const msg = /"message"\s*:\s*"([^"]+)"/.exec(body)?.[1] ?? body.slice(0, 160);
      return { ok: false, error: `HTTP ${res.status}${msg ? `: ${msg}` : ""}` };
    }
    const k = ((await res.json()) as { data?: { limit_remaining?: number | null; usage?: number } }).data ?? {};
    const credits =
      typeof k.limit_remaining === "number" ? `$${k.limit_remaining.toFixed(2)} left on this key` : typeof k.usage === "number" ? `$${k.usage.toFixed(2)} used so far` : "";
    const cat = await fetch(`${base}/audio/transcriptions/models`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const models = ((cat as { data?: { id?: string }[] } | null)?.data ?? []).map((m) => m.id ?? "").filter((id) => /whisper/i.test(id));
    return { ok: true, models, credits };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e) };
  }
}

/** Check a speech-to-text key by listing the provider's models (no audio sent, no quota used). */
export async function testKey(baseUrl: string, apiKey: string): Promise<{ ok: boolean; models?: string[]; credits?: string; error?: string }> {
  if (/openrouter\.ai/.test(baseUrl)) return testOpenRouterKey(baseUrl, apiKey);
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const msg = /"message"\s*:\s*"([^"]+)"/.exec(body)?.[1] ?? body.slice(0, 160);
      return { ok: false, error: `HTTP ${res.status}${msg ? `: ${msg}` : ""}` };
    }
    const j = (await res.json()) as { data?: { id?: string }[] };
    return { ok: true, models: (j.data ?? []).map((m) => m.id ?? "").filter(Boolean) };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e) };
  }
}
