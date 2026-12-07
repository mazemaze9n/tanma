// Dashboard tab: AI subtitles (speech-to-text) settings. Stored under their own key (tnm:stt,
// lib/stt/settings.ts), saved as you type, read by the content script on each start.

import { DEFAULT_STT, isOpenRouter, loadStt, saveStt, type SttPatch } from "../../lib/stt/settings";

const GROQ_URL = "https://api.groq.com/openai/v1";
const OPENAI_URL = "https://api.openai.com/v1";
const OPENROUTER_URL = "https://openrouter.ai/api/v1";

const PRESETS: Record<string, { url: string; model: string; fallback: string }> = {
  groq: { url: GROQ_URL, model: "whisper-large-v3", fallback: "whisper-large-v3-turbo" },
  // gpt-4o(-mini)-transcribe don't return segment timestamps; whisper-1 does.
  openai: { url: OPENAI_URL, model: "whisper-1", fallback: "" },
  // Paid only (no :free Whisper). OpenRouter picks the upstream (DeepInfra / Together / Groq).
  openrouter: { url: OPENROUTER_URL, model: "openai/whisper-large-v3", fallback: "openai/whisper-large-v3-turbo" },
};

const PRESET_MODELS: Record<string, string[]> = {
  groq: ["whisper-large-v3", "whisper-large-v3-turbo"],
  openai: ["whisper-1"],
  openrouter: ["openai/whisper-large-v3", "openai/whisper-large-v3-turbo"],
};

const PROVIDER_NOTES: Record<string, string> = {
  groq: "Free tier with hourly and daily audio limits. When one is hit, the fallback model is tried, then the backup service (below) if you set one; otherwise it waits.",
  openai: "Paid per minute of audio.",
  openrouter: "Paid, no free tier for Whisper: about $0.03 per hour of audio on DeepInfra (up to $0.11 on others; OpenRouter adds no markup). Needs credits on your OpenRouter account.",
  custom: "Any server that speaks OpenAI's /audio/transcriptions with verbose_json segments (e.g. a local faster-whisper server).",
};

/** A model dropdown, with "Other…" revealing a text box for any model id. */
const picker = (id: string) => `<span class="ai-pick"><select id="${id}"></select><input id="${id}-other" type="text" placeholder="model id" hidden /></span>`;
const OTHER = "__other";

/** What each service's keys start with, to explain a 401 caused by pasting the wrong service's key. */
const KEY_SHAPES: { prov: string; name: string; test: (k: string) => boolean }[] = [
  { prov: "openrouter", name: "an OpenRouter key", test: (k) => k.startsWith("sk-or-") },
  { prov: "groq", name: "a Groq key", test: (k) => k.startsWith("gsk_") },
  { prov: "openai", name: "an OpenAI key", test: (k) => k.startsWith("sk-") && !k.startsWith("sk-or-") },
];

function keyMismatch(prov: string, key: string): string {
  const shape = KEY_SHAPES.find((x) => x.test(key));
  return shape && shape.prov !== prov && prov !== "custom" ? ` This looks like ${shape.name}.` : "";
}

const small = (t: string) => `<br><small style="color:#9a9bab;font-weight:400">${t}</small>`;

export const AISUBS_NAV = `<button class="nav__link" data-tab="aisubs"><span class="ic">🎙️</span> AI subtitles</button>`;

export const AISUBS_PANEL = `
      <section class="panel" data-panel="aisubs" hidden>
        <style>
          [data-panel="aisubs"] input[type="text"], [data-panel="aisubs"] input[type="password"], [data-panel="aisubs"] input[type="number"] {
            font:inherit; background:#2a2b33; color:#f3f3f7; border:1px solid rgba(255,255,255,.12); border-radius:8px; padding:7px 10px; min-width:0; }
          [data-panel="aisubs"] #ai-url, [data-panel="aisubs"] #ai-bk-url, [data-panel="aisubs"] #ai-or-only { min-width:260px; }
          .ai-pick { display:flex; flex-direction:column; gap:6px; align-items:flex-end; }
          .ai-pick input { min-width:260px; }
        </style>
        <h1>AI subtitles</h1>
        <p class="sub">Subtitles made from a YouTube video's audio with speech-to-text: for videos with no
          captions, or auto captions too rough to learn from.</p>
        <div class="card">
          <h2>How it works</h2>
          <p class="note">On a YouTube video, click the <b>🎙 speech-bubble button</b> in the TANMA! toolbar.
            The audio is fetched (usually in seconds), cut into 5-minute parts and sent to your speech-to-text
            provider; subtitles appear part by part, starting where you are. On long videos it works one
            stretch ahead of you and fetches the next as you watch. Results are cached per video.</p>
          <p class="note">Bring your own key. <b>Groq</b> has a free tier that runs Whisper large-v3; get a key at
            <a href="https://console.groq.com/keys" target="_blank">console.groq.com/keys</a>. The video's audio
            is sent to the provider you choose here.</p>
        </div>
        <div class="card">
          <h2>Provider</h2>
          <div class="row"><span>Service</span>
            <select id="ai-provider">
              <option value="groq">Groq (free tier)</option>
              <option value="openai">OpenAI</option>
              <option value="openrouter">OpenRouter</option>
              <option value="custom">Other OpenAI-compatible server</option>
            </select></div>
          <p class="note" id="ai-provider-note"></p>
          <div class="row" id="ai-url-row"><span>API URL${small("Base URL; requests go to …/audio/transcriptions")}</span>
            <input id="ai-url" type="text" placeholder="${GROQ_URL}" /></div>
          <div class="row"><span>API key${small("Optional for a local server")}</span>
            <span style="display:flex;gap:6px;align-items:center;flex:1;max-width:60%">
              <input id="ai-key" type="password" placeholder="paste your API key" style="flex:1" />
              <button id="ai-test" class="btn-ghost">Test</button>
            </span></div>
          <div class="row"><span>Model</span>${picker("ai-model")}</div>
          <div class="row"><span>Fallback model${small("Tried when the main model is rate-limited (429)")}</span>${picker("ai-fallback")}</div>
          <span id="ai-status" class="status"></span>
        </div>
        <div class="card">
          <h2>Backup service</h2>
          <p class="note">Used only while the main service and its fallback model are rate-limited, so a long
            video keeps going instead of waiting. When the main service is free again, it's used again.</p>
          <label class="row"><span>Use a backup service</span>
            <span class="switch"><input id="ai-bk-enabled" type="checkbox"/><span class="tk"></span><span class="th"></span></span></label>
          <div id="ai-bk-config">
            <div class="row"><span>Service</span>
              <select id="ai-bk-provider">
                <option value="openrouter">OpenRouter</option>
                <option value="groq">Groq</option>
                <option value="openai">OpenAI</option>
                <option value="custom">Other OpenAI-compatible server</option>
              </select></div>
            <p class="note" id="ai-bk-note"></p>
            <div class="row" id="ai-bk-url-row"><span>API URL</span><input id="ai-bk-url" type="text" placeholder="${OPENROUTER_URL}" /></div>
            <div class="row"><span>API key</span>
              <span style="display:flex;gap:6px;align-items:center;flex:1;max-width:60%">
                <input id="ai-bk-key" type="password" placeholder="paste the backup service's API key" style="flex:1" />
                <button id="ai-bk-test" class="btn-ghost">Test</button>
              </span></div>
            <div class="row"><span>Model</span>${picker("ai-bk-model")}</div>
            <span id="ai-bk-status" class="status"></span>
          </div>
          <div class="row" id="ai-or-row"><span>OpenRouter providers${small("Only these OpenRouter upstreams may run the request, never another one (comma-separated). DeepInfra is the cheapest for Whisper. Empty = OpenRouter picks.")}</span>
            <input id="ai-or-only" type="text" placeholder="deepinfra" /></div>
        </div>
        <div class="card">
          <h2>Transcription</h2>
          <div class="row" style="align-items:flex-start"><span>Style prompt${small("A short sample in the target language. Punctuated text nudges Whisper to punctuate (。、). Empty = none.")}</span>
            <textarea id="ai-prompt" rows="3"
              style="flex:1;max-width:60%;background:#15161a;color:#f3f3f7;border:1px solid rgba(255,255,255,.12);border-radius:8px;padding:8px;font:13px/1.5 system-ui;resize:vertical"></textarea></div>
          <div class="row"><span>Minutes ahead${small("Long videos are done this far ahead of where you are, then the next stretch as you watch. Lower = less quota used on parts you skip.")}</span>
            <input id="ai-ahead" type="number" min="5" max="600" step="5" /></div>
        </div>
        <div class="card">
          <h2>Getting the audio</h2>
          <label class="row"><span>Direct download${small("Fetch the audio straight from YouTube (fast, no extra windows). Turn off only if it keeps failing.")}</span>
            <span class="switch"><input id="ai-direct" type="checkbox"/><span class="tk"></span><span class="th"></span></span></label>
          <div class="row"><span>Capture windows${small("Fallback: small muted windows that play the video at 16× to capture its audio")}</span>
            <input id="ai-workers" type="number" min="1" max="4" /></div>
        </div>
        <div class="card">
          <h2>Cache</h2>
          <p class="note">Finished AI subtitles are kept per video, so opening the video again loads them instantly.</p>
          <div class="row"><span id="ai-cache-count">–</span>
            <button id="ai-cache-clear" class="btn-ghost">Clear cached AI subtitles</button></div>
        </div>
      </section>`;

export async function setupAiSubs(root: HTMLElement): Promise<void> {
  const $ = <T extends HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
  const provider = $<HTMLSelectElement>("#ai-provider");
  const providerNote = $<HTMLParagraphElement>("#ai-provider-note");
  const urlRow = $<HTMLDivElement>("#ai-url-row");
  const url = $<HTMLInputElement>("#ai-url");
  const key = $<HTMLInputElement>("#ai-key");
  const test = $<HTMLButtonElement>("#ai-test");
  const status = $<HTMLSpanElement>("#ai-status");
  const prompt = $<HTMLTextAreaElement>("#ai-prompt");
  const ahead = $<HTMLInputElement>("#ai-ahead");
  const direct = $<HTMLInputElement>("#ai-direct");
  const workers = $<HTMLInputElement>("#ai-workers");
  const cacheCount = $<HTMLSpanElement>("#ai-cache-count");
  const cacheClear = $<HTMLButtonElement>("#ai-cache-clear");
  const bkEnabled = $<HTMLInputElement>("#ai-bk-enabled");
  const bkConfig = $<HTMLDivElement>("#ai-bk-config");
  const bkProvider = $<HTMLSelectElement>("#ai-bk-provider");
  const bkNote = $<HTMLParagraphElement>("#ai-bk-note");
  const bkUrlRow = $<HTMLDivElement>("#ai-bk-url-row");
  const bkUrl = $<HTMLInputElement>("#ai-bk-url");
  const bkKey = $<HTMLInputElement>("#ai-bk-key");
  const bkTest = $<HTMLButtonElement>("#ai-bk-test");
  const bkStatus = $<HTMLSpanElement>("#ai-bk-status");
  const orRow = $<HTMLDivElement>("#ai-or-row");
  const orOnly = $<HTMLInputElement>("#ai-or-only");

  const s = await loadStt();
  const providerOf = (u: string) => Object.keys(PRESETS).find((k) => PRESETS[k].url === u) ?? "custom";
  provider.value = providerOf(s.baseUrl);
  url.value = s.baseUrl;
  key.value = s.apiKey;
  prompt.value = s.prompt;
  ahead.value = String(s.maxAheadMin);
  direct.checked = s.directDownload;
  workers.value = String(s.workers);
  bkEnabled.checked = s.backup.enabled;
  bkProvider.value = providerOf(s.backup.baseUrl);
  bkUrl.value = s.backup.baseUrl;
  bkKey.value = s.backup.apiKey;
  orOnly.value = s.openrouterOnly;

  const save = (patch: SttPatch) => saveStt(patch).catch(() => {});

  // Each service keeps its own key: switching service brings back that service's key instead of
  // carrying the previous one over. Main and backup share the store (same service → same key).
  const keys: Record<string, string> = { ...s.keys };
  // First run with per-service keys: file the key in use under the service it belongs to. A key
  // that is recognisably another service's (e.g. a Groq key left over after switching to
  // OpenRouter) goes under that service, and the field for this one starts empty.
  const owner = (prov: string, k: string) => {
    const shape = KEY_SHAPES.find((x) => x.test(k));
    return shape && prov !== "custom" ? shape.prov : prov;
  };
  for (const [prov, k] of [[provider.value, s.apiKey], [bkProvider.value, s.backup.apiKey]]) {
    const o = owner(prov, k);
    if (k && !(o in keys)) keys[o] = k;
  }
  const fix: SttPatch = {};
  if (s.apiKey && owner(provider.value, s.apiKey) !== provider.value) key.value = fix.apiKey = keys[provider.value] ?? "";
  if (s.backup.apiKey && owner(bkProvider.value, s.backup.apiKey) !== bkProvider.value) bkKey.value = (fix.backup = { apiKey: keys[bkProvider.value] ?? "" }).apiKey!;
  if (JSON.stringify(keys) !== JSON.stringify(s.keys) || Object.keys(fix).length) void save({ ...fix, keys });
  /** Store a typed key for a service, and put it wherever that service is in use. */
  const storeKey = (prov: string, k: string) => {
    keys[prov] = k;
    const patch: SttPatch = { keys: { [prov]: k } };
    if (provider.value === prov) {
      patch.apiKey = k;
      if (key.value.trim() !== k) key.value = k;
    }
    if (bkProvider.value === prov) {
      patch.backup = { apiKey: k };
      if (bkKey.value.trim() !== k) bkKey.value = k;
    }
    void save(patch);
  };

  // Model dropdowns: the service's known models + the current choice + any found by Test, and
  // "Other…" for typing an id. Models found by Test are remembered per service for this page.
  const found: Record<string, string[]> = {};
  const modelsOf = (prov: string) => [...new Set([...(PRESET_MODELS[prov] ?? []), ...(found[prov] ?? [])])];
  const makePicker = (id: string, none: boolean, onPick: (v: string) => void) => {
    const sel = $<HTMLSelectElement>(`#${id}`);
    const other = $<HTMLInputElement>(`#${id}-other`);
    const set = (ids: string[], value: string) => {
      const list = [...new Set([...ids, ...(value ? [value] : [])])];
      sel.replaceChildren(...(none ? [new Option("None", "")] : []), ...list.map((m) => new Option(m, m)), new Option("Other…", OTHER));
      sel.value = value || (none ? "" : OTHER);
      other.value = value;
      other.hidden = sel.value !== OTHER;
    };
    const value = () => (sel.value === OTHER ? other.value.trim() : sel.value);
    sel.addEventListener("change", () => {
      other.hidden = sel.value !== OTHER;
      if (sel.value === OTHER) other.focus();
      else onPick(sel.value);
    });
    debounce(other, () => onPick(other.value.trim()));
    return { set, value };
  };
  const debounce = (el: HTMLElement, run: () => void) => {
    let t = 0;
    el.addEventListener("input", () => {
      clearTimeout(t);
      t = window.setTimeout(run, 300);
    });
  };
  const modelPick = makePicker("ai-model", false, (v) => save({ model: v || DEFAULT_STT.model }));
  const fallbackPick = makePicker("ai-fallback", true, (v) => save({ fallbackModel: v }));
  const bkModelPick = makePicker("ai-bk-model", false, (v) => save({ backup: { model: v || DEFAULT_STT.backup.model } }));
  modelPick.set(modelsOf(provider.value), s.model);
  fallbackPick.set(modelsOf(provider.value), s.fallbackModel);
  bkModelPick.set(modelsOf(bkProvider.value), s.backup.model);
  const reflect = () => {
    urlRow.style.display = provider.value === "custom" ? "" : "none";
    providerNote.textContent = PROVIDER_NOTES[provider.value] ?? "";
    bkConfig.classList.toggle("-off", !bkEnabled.checked);
    bkConfig.style.display = bkEnabled.checked ? "" : "none";
    bkUrlRow.style.display = bkProvider.value === "custom" ? "" : "none";
    bkNote.textContent = PROVIDER_NOTES[bkProvider.value] ?? "";
    const mainUrl = provider.value === "custom" ? url.value : PRESETS[provider.value]?.url ?? "";
    const bkUrlNow = bkProvider.value === "custom" ? bkUrl.value : PRESETS[bkProvider.value]?.url ?? "";
    orRow.style.display = isOpenRouter(mainUrl) || (bkEnabled.checked && isOpenRouter(bkUrlNow)) ? "" : "none";
  };
  reflect();

  bkEnabled.addEventListener("change", () => {
    reflect();
    void save({ backup: { enabled: bkEnabled.checked } });
  });
  bkProvider.addEventListener("change", () => {
    const p = PRESETS[bkProvider.value];
    const k = keys[bkProvider.value] ?? "";
    bkKey.value = k;
    if (p) {
      bkUrl.value = p.url;
      bkModelPick.set(modelsOf(bkProvider.value), p.model);
      void save({ backup: { baseUrl: p.url, model: p.model, apiKey: k } });
    } else {
      bkModelPick.set(modelsOf(bkProvider.value), bkModelPick.value());
      void save({ backup: { apiKey: k } });
    }
    reflect();
    bkStatus.textContent = "";
  });

  provider.addEventListener("change", () => {
    const p = PRESETS[provider.value];
    const k = keys[provider.value] ?? "";
    key.value = k;
    if (p) {
      url.value = p.url;
      modelPick.set(modelsOf(provider.value), p.model);
      fallbackPick.set(modelsOf(provider.value), p.fallback);
      void save({ baseUrl: p.url, model: p.model, fallbackModel: p.fallback, apiKey: k });
    } else {
      modelPick.set(modelsOf(provider.value), modelPick.value());
      fallbackPick.set(modelsOf(provider.value), fallbackPick.value());
      void save({ apiKey: k });
    }
    reflect();
    status.textContent = "";
  });
  url.addEventListener("input", reflect);
  bkUrl.addEventListener("input", reflect);

  debounce(url, () => save({ baseUrl: url.value.trim().replace(/\/+$/, "") || DEFAULT_STT.baseUrl }));
  debounce(key, () => storeKey(provider.value, key.value.trim()));
  debounce(prompt, () => save({ prompt: prompt.value }));
  debounce(ahead, () => save({ maxAheadMin: clamp(Number(ahead.value), 5, 600, DEFAULT_STT.maxAheadMin) }));
  debounce(workers, () => save({ workers: clamp(Number(workers.value), 1, 4, DEFAULT_STT.workers) }));
  direct.addEventListener("change", () => save({ directDownload: direct.checked }));
  debounce(bkUrl, () => save({ backup: { baseUrl: bkUrl.value.trim().replace(/\/+$/, "") || DEFAULT_STT.backup.baseUrl } }));
  debounce(bkKey, () => storeKey(bkProvider.value, bkKey.value.trim()));
  debounce(orOnly, () => save({ openrouterOnly: orOnly.value.trim() }));

  const wireTest = (btn: HTMLButtonElement, out: HTMLSpanElement, refill: (ids: string[]) => void, prov: HTMLSelectElement, u: HTMLInputElement, k: HTMLInputElement) =>
    btn.addEventListener("click", async () => {
      out.textContent = "Checking…";
      const baseUrl = (prov.value === "custom" ? u.value.trim() : PRESETS[prov.value].url).replace(/\/+$/, "");
      const res = (await chrome.runtime.sendMessage({ type: "aiSubsTestKey", baseUrl, apiKey: k.value.trim() }).catch((e) => ({ ok: false, error: String(e) }))) as {
        ok: boolean;
        models?: string[];
        credits?: string;
        error?: string;
      };
      if (!res?.ok) {
        out.textContent = `✗ ${res?.error ?? "failed"}${keyMismatch(prov.value, k.value.trim())}`;
        return;
      }
      const speech = (res.models ?? []).filter((m) => /whisper|transcri|speech|stt/i.test(m));
      if (speech.length) {
        found[prov.value] = speech;
        refill(modelsOf(prov.value));
      }
      out.textContent = `✓ Key works${res.credits ? ` (${res.credits})` : ""}${speech.length ? `; speech models: ${speech.join(", ")}` : ""}`;
    });
  const refillMain = (ids: string[]) => {
    modelPick.set(ids, modelPick.value());
    fallbackPick.set(ids, fallbackPick.value());
  };
  const refillBackup = (ids: string[]) => bkModelPick.set(ids, bkModelPick.value());
  wireTest(test, status, (ids) => {
    refillMain(ids);
    if (bkProvider.value === provider.value) refillBackup(ids);
  }, provider, url, key);
  wireTest(bkTest, bkStatus, (ids) => {
    refillBackup(ids);
    if (bkProvider.value === provider.value) refillMain(ids);
  }, bkProvider, bkUrl, bkKey);

  const refreshCache = async () => {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith("tnm:aisubs:"));
    cacheCount.textContent = keys.length ? `${keys.length} video${keys.length === 1 ? "" : "s"} cached` : "Nothing cached";
    cacheClear.disabled = !keys.length;
    return keys;
  };
  await refreshCache();
  cacheClear.addEventListener("click", async () => {
    const keys = await refreshCache();
    if (!keys.length || !confirm(`Delete the cached AI subtitles for ${keys.length} video(s)? They'd have to be transcribed again.`)) return;
    await chrome.storage.local.remove(keys);
    await refreshCache();
  });
}

function clamp(v: number, min: number, max: number, dflt: number): number {
  return Number.isFinite(v) && v > 0 ? Math.min(max, Math.max(min, Math.round(v))) : dflt;
}
