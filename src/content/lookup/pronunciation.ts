import type { AudioResponse } from "../../common/types";
import { normalizeLang } from "../../lib/tokenizer";

/** Short language codes → BCP-47 tags for the TTS fallback. */
const SPEECH_LANG: Record<string, string> = {
  ja: "ja-JP",
  ko: "ko-KR",
  zh: "zh-CN",
  en: "en-US",
  es: "es-ES",
  fr: "fr-FR",
  de: "de-DE",
  pt: "pt-PT",
  it: "it-IT",
  ru: "ru-RU",
};

/** Prefer JapanesePod101's human recording (via background); fall back to TTS. */
export async function playPronunciation(term: string, reading: string, lang: string): Promise<void> {
  if (normalizeLang(lang) === "ja") {
    try {
      const res = (await chrome.runtime.sendMessage({
        type: "audio",
        term,
        reading,
        lang,
      })) as AudioResponse;
      if (res?.ok && res.dataUrl) {
        await new Audio(res.dataUrl).play();
        return;
      }
    } catch {
      /* fall through to TTS */
    }
  }
  speakTts(reading || term, lang);
}

export function speakTts(text: string, lang: string): void {
  try {
    const synth = window.speechSynthesis;
    if (!synth) return;
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = SPEECH_LANG[normalizeLang(lang)] || lang;
    const want = utter.lang.toLowerCase().split("-")[0];
    const voice = synth.getVoices().find((v) => v.lang.toLowerCase().startsWith(want));
    if (voice) utter.voice = voice;
    utter.rate = 0.9;
    synth.cancel();
    synth.speak(utter);
  } catch {
    /* speech not available */
  }
}
