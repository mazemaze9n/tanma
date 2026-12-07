// LLM cleanup of auto-generated (ASR) caption tracks.
//
// YouTube's recognizer gets the WORDS mostly right but the TEXT presentation is reliably
// broken: no punctuation, no sentence structure, misheard homophones. This takes a chunk of
// the raw cue text and asks the LLM to restore punctuation/sentence structure and fix obvious
// mishears — WITHOUT rewriting what was said (the cleanup is a learning tool's subtitle; a
// silently "improved" line is worse than a mishear). The user's configured translation LLM is
// reused (same Gemini/OpenAI-compat config as the mined-card translation), so there's no new
// key setup: no key → the button just reports "set one up first".
//
// Runs in the background because the endpoint has no CORS headers for web-page origins; the
// extension background fetches with host_permissions bypass that.

import { loadSettings } from "../lib/storage";

const SYSTEM = [
  "You restore punctuation, spacing and sentence structure to auto-generated speech-to-text subtitles.",
  "Rules:",
  "- Keep the meaning and the words as close to the input as possible. Fix obvious ASR mishears (wrong homophone/kanji, tu→つ) but never paraphrase, drop content, or invent content.",
  "- Do NOT normalize slang, dialect, or character speech to standard polite Japanese — keep casual/rough speech as spoken.",
  "- Add natural 。？！ punctuation. Keep line breaks meaningful (one spoken sentence per line where possible).",
  "- Output ONLY the cleaned lines, no numbering, no commentary.",
].join(" ");

interface Sampling {
  temperature: number;
  maxTokens: number;
  topP: number;
}

function langName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code.split("-")[0]) || code;
  } catch {
    return code;
  }
}

async function fail(model: string, res: Response): Promise<never> {
  throw new Error(model + ": HTTP " + res.status + " " + (await res.text()).slice(0, 160));
}

async function openaiChat(base: string, key: string, model: string, user: string, system: string, o: Sampling): Promise<string> {
  const res = await fetch(base.replace(/\/+$/, "") + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      temperature: o.temperature,
      max_tokens: o.maxTokens,
      top_p: o.topP,
    }),
  });
  if (!res.ok) await fail(model, res);
  const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return j?.choices?.[0]?.message?.content ?? "";
}

async function geminiChat(key: string, model: string, user: string, system: string, o: Sampling): Promise<string> {
  const m = model.replace(/^models\//, "");
  const res = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/" +
      encodeURIComponent(m) +
      ":generateContent?key=" +
      encodeURIComponent(key),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: { temperature: o.temperature, maxOutputTokens: o.maxTokens, topP: o.topP },
      }),
    },
  );
  if (!res.ok) await fail(m, res);
  const j = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  return (j?.candidates?.[0]?.content?.parts ?? []).map((p) => p?.text ?? "").join("");
}

/**
 * Clean one chunk of caption text. `numbered` gives the model a chance to keep the line
 * count stable ("N| text") so the caller can map cleaned lines back onto cues — but a
 * well-behaved model may still merge or split lines, so the caller handles both outcomes.
 */
export async function cleanSubsChunk(chunk: string, lang: string, title: string): Promise<string> {
  const s = await loadSettings();
  const user =
    (title ? `Video: ${title}\n` : "") +
    `Spoken language: ${langName(lang)}\n\n` +
    "Restore punctuation and sentence structure to these auto-generated subtitle lines. " +
    "Keep the same number of lines and the same order, one input line per output line. " +
    "If a line is not speech (music/SFX), output it unchanged.\n\n" +
    chunk;
  const o: Sampling = { temperature: 0.2, maxTokens: 4096, topP: 0.9 };

  if (s.trProvider === "gemini") {
    if (!s.trGeminiKey || !s.trGeminiModel) throw new Error("Set a Gemini model and API key first (Dashboard → Mined translation).");
    return geminiChat(s.trGeminiKey, s.trGeminiModel, user, SYSTEM, o);
  }
  if (!s.trOpenaiUrl || !s.trOpenaiModel) throw new Error("Set an OpenAI-compatible API URL and model first (Dashboard → Mined translation).");
  return openaiChat(s.trOpenaiUrl, s.trOpenaiKey, s.trOpenaiModel, user, SYSTEM, o);
}
