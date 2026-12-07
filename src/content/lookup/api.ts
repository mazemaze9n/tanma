// Typed wrappers around the background's dictionary messages, shared by the look-up popup,
// mining, the subtitle renderer and the curator.

import type {
  AudioResponse,
  BgResponse,
  DictSection,
  HasTermsResponse,
  LookupResult,
  OnlineResponse,
  ResolveFormsResponse,
  Token,
} from "../../common/types";

/** Offline dictionary look-up of a token (plus multi-word candidates) via the background. */
export async function fetchLookup(token: Token, lang: string, candidates: string[] = []): Promise<LookupResult> {
  const res = (await chrome.runtime.sendMessage({
    type: "lookup",
    term: token.dict,
    surface: token.surface,
    reading: token.reading,
    lang,
    candidates: candidates.length ? candidates : undefined,
  })) as BgResponse;
  if (!res || !res.ok) throw new Error(res?.error ?? "lookup failed");
  return res.result;
}

/** Online source (Jisho/Wiktionary), fetched after offline so the popup is instant. */
export async function fetchOnline(term: string, lang: string): Promise<DictSection | null> {
  try {
    const res = (await chrome.runtime.sendMessage({
      type: "lookupOnline",
      term,
      lang,
    })) as OnlineResponse;
    return res && res.ok ? res.section : null;
  } catch {
    return null;
  }
}

/** Which of these terms exist in the user's dictionaries? */
export async function hasTerms(terms: string[]): Promise<{ expression: string; reading: string }[]> {
  const res = (await chrome.runtime.sendMessage({ type: "hasTerms", terms })) as HasTermsResponse;
  return res?.ok ? res.found : [];
}

/** Which of these morpheme runs are real words? (Background deinflects + checks the dictionary.) */
export async function resolveForms(forms: string[]): Promise<{ form: string; dict: string }[]> {
  const res = (await chrome.runtime.sendMessage({ type: "resolveForms", forms })) as ResolveFormsResponse;
  return res?.ok ? res.resolved : [];
}

/** Word audio (JapanesePod101 via the background) as a data: URL, or null. */
export async function fetchWordAudioDataUrl(term: string, reading: string, lang: string): Promise<string | null> {
  const res = (await chrome.runtime.sendMessage({
    type: "audio",
    term,
    reading,
    lang,
  })) as AudioResponse;
  return res?.ok ? res.dataUrl : null;
}
