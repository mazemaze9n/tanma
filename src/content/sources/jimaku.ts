// jimaku.cc subtitles: media detection from the page, page-load / SPA-navigation auto-load,
// and loading a picked file as the target track.

import type { AnilistResolveResponse, JimakuEntry, JimakuFile, JimakuResponse, MediaHint, Settings, SubtitleTrack } from "../../common/types";
import { parseSubtitleFile } from "../../lib/parsers";
import { episodeFromUrl, bestEpisodeFile, searchAttempts } from "../../lib/jimaku/episode";
import { anilistIdFromUrl, detectPageTitle, matchIdFromLinks } from "../pageDetect";

export interface JimakuSourceHost {
  readonly settings: Settings;
  readonly targetTrack: SubtitleTrack | null;
  /** The top frame's URL/title when we run inside a player iframe (relayed), else null. */
  readonly topPageInfo: { href: string; title?: string } | null;
  /** The persist-key whose saved track was restored this session ("" if none). */
  readonly restoredTrackKey: string;
  persistKey(): string;
  isTopFrame(): boolean;
  /** Re-share this frame's page identity with registered player iframes. */
  broadcastPageInfo(): void;
  setTargetTrack(track: SubtitleTrack): void;
  openBrowser(): void;
  toast(msg: string): void;
}

/** Call the background jimaku proxy (auth + CORS handled there). */
export async function jimakuApi(action: "search" | "files" | "download", params: { query?: string; entryId?: number; url?: string; anilistId?: number }): Promise<unknown> {
  const res = (await chrome.runtime.sendMessage({ type: "jimaku", action, ...params })) as JimakuResponse;
  if (!res?.ok) throw new Error(res?.error ?? "Jimaku request failed");
  return res.result;
}

export class JimakuSource {
  // Page-load / SPA-navigation auto-load of Jimaku subtitles (gated by jimakuAutoLoad + key).
  private autoLoadedKey = "";

  constructor(private host: JimakuSourceHost) {}

  /** Let auto-load run again for the current (or a revisited) page. */
  resetAutoLoad(): void {
    this.autoLoadedKey = "";
  }

  /** Scrape the host page for clues to find subtitles automatically: an AniList id
   *  (preferred), a MAL id (mapped to AniList), a title fallback, and the episode
   *  number from the URL. Best-effort — anything missing is just left undefined. */
  async detectMedia(): Promise<MediaHint> {
    const hint: MediaHint = {};
    // When the app runs inside the player iframe (a nested cross-origin frame), our own
    // location is the embed host (e.g. strm.cx) — useless for detection. Use the top frame's
    // URL/title, relayed via the frame bus, so the show/episode come from the real page.
    const href = this.host.topPageInfo?.href ?? location.href;
    const domAnilist = matchIdFromLinks(/anilist\.co\/anime\/(\d+)/i);
    const malId = matchIdFromLinks(/myanimelist\.net\/anime\/(\d+)/i);
    if (malId) hint.malId = malId;
    hint.episode = episodeFromUrl(href);
    hint.title = this.host.topPageInfo?.title ?? detectPageTitle();
    // Prefer a DOM AniList link; otherwise, on an episode page (e.g. miruro), try the id in
    // the URL path. AniList validates it below and returns null if it isn't a real anime.
    const candidateId = domAnilist ?? (hint.episode != null ? anilistIdFromUrl(href) : undefined);
    if (candidateId) hint.anilistId = candidateId;
    // Resolve via AniList: maps MAL→AniList when needed, validates the candidate id, and
    // (crucially) gets the romaji/native/synonym titles to fall back on when an anilist_id
    // search is empty (Jimaku indexes those, not English titles).
    if (candidateId || malId) {
      try {
        const r = (await chrome.runtime.sendMessage({ type: "anilistResolve", anilistId: candidateId, malId })) as AnilistResolveResponse;
        if (r?.ok) {
          hint.anilistId = r.id ?? domAnilist; // drop an invalid URL-path id; keep a real DOM id
          if (r.titles.length) hint.titles = r.titles;
        }
      } catch {
        /* leave the candidate id as-is; page-title fallback still works */
      }
    }
    return hint;
  }

  async autoLoadForPage(): Promise<void> {
    // Re-share the (possibly changed) page identity with player iframes on every nav.
    if (this.host.isTopFrame()) this.host.broadcastPageInfo();
    // A reload restored the subtitle you'd picked for this media — don't override it with the default.
    if (this.host.restoredTrackKey === this.host.persistKey() && this.host.targetTrack) return;
    if (!this.host.settings.jimakuAutoLoad || !this.host.settings.jimakuApiKey) return;
    let hint: MediaHint;
    try {
      hint = await this.detectMedia();
    } catch {
      return;
    }
    // Require a strong "anime episode page" signal so we don't query Jimaku on random pages.
    if (!hint.anilistId && hint.episode == null) return;
    const attempts = searchAttempts(hint);
    if (!attempts.length) return;
    const key = `${hint.anilistId ?? attempts[0].query ?? location.href}|ep${hint.episode ?? "?"}`;
    if (this.autoLoadedKey === key) return;
    this.autoLoadedKey = key;
    try {
      let entries: JimakuEntry[] = [];
      for (const a of attempts) {
        entries = (await jimakuApi("search", a)) as JimakuEntry[];
        if (entries.length) break;
      }
      if (!entries.length) return; // not on Jimaku — stay silent
      const entry = entries[0];
      const files = (await jimakuApi("files", { entryId: entry.id })) as JimakuFile[];
      const best = bestEpisodeFile(files, hint.episode ?? null);
      if (best) await this.loadFile(entry, best);
    } catch {
      this.autoLoadedKey = ""; // transient failure (e.g. key not ready) → allow retry
    }
  }

  /** Download a chosen jimaku.cc subtitle file and load it as the target track. */
  async loadFile(entry: JimakuEntry, file: JimakuFile): Promise<void> {
    this.host.toast(`Downloading ${file.name}…`);
    try {
      const text = (await jimakuApi("download", { url: file.url })) as string;
      const cues = parseSubtitleFile(file.name, text);
      if (!cues.length) {
        this.host.toast("Couldn't parse that subtitle file.");
        return;
      }
      this.host.setTargetTrack({
        id: `jimaku:${entry.id}:${file.name}`,
        label: file.name,
        lang: this.host.settings.targetLang,
        role: "target",
        source: "jimaku",
        cues,
      });
      this.host.openBrowser();
      this.host.toast(`Loaded ${cues.length} lines from ${file.name}`);
    } catch (e) {
      this.host.toast("Jimaku: " + String((e as Error)?.message ?? e));
    }
  }
}
