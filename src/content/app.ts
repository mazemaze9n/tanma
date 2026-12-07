import type {
  ActivationRule,
  Cue,
  JimakuEntry,
  JimakuFile,
  LrclibHit,
  QueuedMine,
  Settings,
  SubtitleTrack,
  Token,
} from "../common/types";
import { loadSettings, saveHostSettings, loadOffset, saveOffset, loadSavedTrack, saveSavedTrack, loadQueue, GLOBAL_SETTINGS_KEY, hostSettingsKey, KnownWordsStore, MinedStore, migrateLegacyKeys } from "../lib/storage";
import { initTokenizer, normalizeLang, tokenize } from "../lib/tokenizer";
import { parseSubtitleFile, normalizeCues, parseLrc } from "../lib/parsers";
import { guessSong } from "../lib/lyrics/song";
import { alignSecondaryToTarget } from "../lib/parsers/align";
import { ShadowHost } from "./ui/host";
import { VideoManager } from "./videoManager";
import { YoutubeDock } from "./youtubeDock";
import { TnmSubs } from "./ui/TnmSubs";
import { TnmBar } from "./ui/TnmBar";
import { SettingsPanel } from "./ui/SettingsPanel";
import { TnmBrowser } from "./ui/TnmBrowser";
import { JimakuPanel } from "./ui/JimakuPanel";
import { LyricsPanel } from "./ui/LyricsPanel";
import { LookupPopup } from "./ui/LookupPopup";
import { Toaster } from "./ui/toast";
import { renderSentence, refreshTokenStatuses } from "./ui/tokens";
import { mergeCompoundTokens } from "../lib/mergeTokens";
import { splitOvermergedTokens, mergeFunctionRuns } from "../lib/splitTokens";
import { frameSend, topWindow, type FrameMsg } from "./frameBus";
import { el } from "./ui/dom";
import { applyAccentVars } from "../lib/theme";
import { findCueAt } from "./cues";
import { detectPageTitle } from "./pageDetect";
import { hasTerms, resolveForms } from "./lookup/api";
import { LookupController } from "./lookup/controller";
import { Miner } from "./mining/miner";
import { MineQueue } from "./mining/queue";
import { Curator } from "./mining/curator";
import { YoutubeCaptions } from "./youtube/captions";
import { CaptionCleanup } from "./youtube/captionCleanup";
import { AiSubtitles, isYoutubeWatch } from "./aisubs/aiSubtitles";
import { SecondaryLine } from "./translation/secondaryLine";
import { PlayerScaleDock } from "./player/scaleDock";
import { JimakuSource, jimakuApi } from "./sources/jimaku";
import { lrclibApi } from "./sources/lrclib";

/**
 * The content-script coordinator. Owns the settings, the loaded tracks, the media identity and
 * the per-frame sync loop, builds the UI, and wires the feature modules together:
 *
 * - `lookup/`      word look-ups (click / hover / hold-key / drag) + pause-on-lookup
 * - `mining/`      Anki card building, the mining queue, bulk mining (curator), media capture
 * - `youtube/`     YouTube caption tracks via the MAIN-world inject, LLM caption cleanup
 * - `aisubs/`      AI subtitles: speech-to-text of the YouTube video's audio (toolbar button)
 * - `translation/` the secondary (translation) line and machine translation
 * - `player/`      shrinking a wide player so the subtitle browser fits beside it
 * - `sources/`     jimaku.cc and LRCLIB subtitle sources
 *
 * Modules read app state through small host interfaces built from getters, so they always see
 * the current settings / tracks / video (several of these are reassigned, not mutated).
 */
export class App {
  private host = new ShadowHost();
  private video = new VideoManager();
  private settings!: Settings;
  private known!: KnownWordsStore;
  private mined = new MinedStore();

  private overlay!: TnmSubs;
  private toolbar!: TnmBar;
  private settingsPanel!: SettingsPanel;
  private browser!: TnmBrowser;
  private jimakuPanel!: JimakuPanel;
  private lyricsPanel!: LyricsPanel;
  /** Words tagged while watching, mined later in a batch. Built with the UI (owns its panel). */
  private queue!: MineQueue;
  /** Bulk mining of the whole track. Built with the UI (owns its panel). */
  private curator!: Curator;
  /** The persist-key whose saved subtitle track we've restored — auto-load skips it so a reload
   *  keeps the file you actually picked instead of re-selecting the default. */
  private restoredTrackKey = "";
  /** True while adopting a track pushed from another frame — suppresses re-broadcasting it. */
  private adoptingRemote = false;
  /** The top frame's URL/title, relayed so a player-iframe app can detect the real show. */
  private topPageInfo: { href: string; title?: string } | null = null;
  /** Sub-frames (player iframes) that have registered with this (top) frame — we push track
   *  and page-identity updates straight to them, bypassing any intermediate frames. */
  private frameClients = new Set<Window>();
  private lookup = new LookupPopup();
  private dock = new YoutubeDock();
  private toaster = new Toaster(this.host.layer);

  private targetTrack: SubtitleTrack | null = null;
  /** The media the current target track was loaded for, so we can drop it when the media changes. */
  private targetTrackMediaKey: string | null = null;
  /** The <video> the current target track was loaded for — streaming sites swap the player or its
   *  source on an episode change, sometimes without changing the URL we can see. */
  private targetTrackVideo: HTMLVideoElement | null = null;
  /** Last source URL seen on the current <video>, to spot an episode change that reuses the element. */
  private lastVideoSrc = "";
  /** Notifies the standalone player when the active target track changes (so its embedded-track
   *  selector can reflect a Jimaku/imported source taking over, and switch back). */
  onTrackChange?: (track: SubtitleTrack | null) => void;
  private secondaryTrack: SubtitleTrack | null = null;
  private bookmarks = new Set<number>();
  private mediaKey = location.href;
  private lastUrl = location.href;
  /** Set once the extension context is invalidated (the extension was reloaded or auto-updated
   *  while this page stayed open). Any chrome.* call then throws "Extension context invalidated",
   *  so we stop our loops and go quiet — a page reload re-injects a fresh content script. */
  private dead = false;
  private urlTimer = 0;

  private currentVideo: HTMLVideoElement | null = null;
  private activeTargetId = -1;
  private targetHint = 0;
  private secondaryHint = 0;
  /** The line currently showing in the overlay (what a look-up / mine from the overlay uses). */
  private activeCueText = "";
  private activeCue: Cue | null = null;

  // pause-mode bookkeeping
  private armedCueId = -1;
  private pausedForCueId = -1;
  private resumeTimer = 0;

  // feature modules (see the class comment)
  private readonly lookupCtl: LookupController;
  private readonly miner: Miner;
  private readonly yt: YoutubeCaptions;
  private readonly captionCleanup: CaptionCleanup;
  private readonly aiSubs: AiSubtitles;
  private readonly secondary: SecondaryLine;
  private readonly playerDock: PlayerScaleDock;
  private readonly jimaku: JimakuSource;

  constructor() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const app = this;
    const toast = (msg: string) => app.toast(msg);

    this.lookupCtl = new LookupController(
      {
        get settings() { return app.settings; },
        get known() { return app.known; },
        get mined() { return app.mined; },
        get video() { return app.currentVideo; },
        get targetCues() { return app.targetTrack?.cues ?? []; },
        get activeCue() { return app.activeCue; },
        get activeCueText() { return app.activeCueText; },
        get shadow() { return app.host.shadow; },
        playVideo: () => app.playVideo(),
        mineCard: (token, sentence, cue, candidates) => app.miner.mineCard(token, sentence, cue, candidates),
        queueMine: (token, sentence, cue, candidates) => app.queue.add(token, sentence, cue, candidates),
        isQueued: (token, cue) => app.queue.isQueued(token, cue),
      },
      this.lookup,
    );

    this.miner = new Miner({
      get settings() { return app.settings; },
      get video() { return app.currentVideo; },
      get targetTrack() { return app.targetTrack; },
      get overlayHost() { return app.host.host; },
      get mined() { return app.mined; },
      persistKey: () => app.persistKey(),
      toast,
      popupReading: () => app.lookup.currentReading(),
      markPopupMined: () => app.lookup.setMined(true),
    });

    this.yt = new YoutubeCaptions({
      get settings() { return app.settings; },
      get targetTrack() { return app.targetTrack; },
      get secondaryTrack() { return app.secondaryTrack; },
      setMediaKey: (key) => app.setMediaKey(key),
      setTargetTrack: (track) => app.setTargetTrack(track),
      setSecondaryTrack: (track) => app.setSecondaryTrack(track),
      updateSecondary: () => app.secondary.update(),
      usesYoutubeTranslate: () => app.secondary.mode() === "yt-translate",
      toast,
    });

    this.captionCleanup = new CaptionCleanup({
      get targetTrack() { return app.targetTrack; },
      get video() { return app.currentVideo; },
      get targetIsAsr() { return app.yt.targetIsAsr; },
      get topPageTitle() { return app.topPageInfo?.title; },
      setTargetTrack: (track) => app.setTargetTrack(track),
      openBrowser: () => app.patch({ browserOpen: true }),
      setToolbarCleanActive: (on) => app.toolbar.setCleanActive(on),
      toast,
    });

    this.aiSubs = new AiSubtitles({
      get settings() { return app.settings; },
      get targetTrack() { return app.targetTrack; },
      setTargetTrack: (track) => app.setTargetTrack(track),
      useYoutubeCaptions: () => app.useYoutubeCaptions(),
      setToolbarAiState: (state, tip) => app.toolbar.setAiState(state, tip),
      toast,
    });

    this.secondary = new SecondaryLine({
      get settings() { return app.settings; },
      get ytTracks() { return app.yt.tracks; },
      get ytVideoId() { return app.yt.videoId; },
      get secondaryTrack() { return app.secondaryTrack; },
      get targetCues() { return app.targetTrack?.cues ?? []; },
      get targetHint() { return app.targetHint; },
      setSecondaryTrack: (track) => app.setSecondaryTrack(track),
      clearOverlaySecondary: () => app.overlay.setSecondary([]),
      setAvailableSecondary: (langs) => app.settingsPanel.setAvailableSecondary(langs),
    });

    this.playerDock = new PlayerScaleDock({
      get overlayHost() { return app.host.host; },
      browserShowing: () => app.settings.enabled && app.settings.browserOpen,
      youtubeCanDock: () => app.dock.canDock(),
    });

    this.jimaku = new JimakuSource({
      get settings() { return app.settings; },
      get targetTrack() { return app.targetTrack; },
      get topPageInfo() { return app.topPageInfo; },
      get restoredTrackKey() { return app.restoredTrackKey; },
      persistKey: () => app.persistKey(),
      isTopFrame: () => app.isTopFrame(),
      broadcastPageInfo: () => app.broadcastPageInfo(),
      setTargetTrack: (track) => app.setTargetTrack(track),
      openBrowser: () => app.patch({ browserOpen: true }),
      toast,
    });
  }

  async start(): Promise<void> {
    await migrateLegacyKeys(); // carry over data saved by older builds (once per browser)
    this.settings = await loadSettings(location.hostname); // global ⊕ this site's per-site settings
    this.settings.subOffset = 0; // timing offset is per-video, loaded below — never global
    this.known = new KnownWordsStore(this.settings.targetLang);
    await this.known.load();
    this.known.onChange(() => this.onKnownChanged());
    await this.mined.load();
    this.mined.onChange(() => this.onMinedChanged());

    this.buildUi();
    this.applyTheme();
    this.updateActive(); // hide the UI on excluded pages (e.g. youtube.com home, not /watch)

    // Live-sync settings edited elsewhere (the popup, the options page, or another
    // tab) — either the global record or THIS site's per-site record.
    const myHostKey = hostSettingsKey(location.hostname);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (!changes[GLOBAL_SETTINGS_KEY] && !changes[myHostKey]) return;
      this.onSettingsRecordsChanged();
    });

    this.video.onChange((v) => this.onVideoChanged(v));
    this.onVideoChanged(this.video.current);
    this.refreshOffsetForMedia(); // load this page/video's saved offset (default 0)

    // If we're a player iframe, register with the top frame and pull its page identity + any
    // already-loaded track — directly, so it works even when an intermediate embed frame
    // doesn't relay. Retry until the identity arrives (the top app may boot after us).
    if (!this.isTopFrame()) {
      const top = topWindow();
      const ask = () => {
        frameSend(top, "requestPageInfo", {});
        frameSend(top, "requestTrack", {});
      };
      ask();
      let tries = 0;
      const iv = window.setInterval(() => {
        if (this.topPageInfo || ++tries > 12) window.clearInterval(iv);
        else ask();
      }, 1000);
    }

    // If the extension is reloaded/updated while this page is open, our context dies and any
    // in-flight chrome.* call rejects with "Extension context invalidated". Swallow those stray
    // rejections (instead of spamming the page console) and tear down cleanly.
    window.addEventListener("unhandledrejection", (e) => {
      const msg = String((e.reason && e.reason.message) || e.reason || "");
      if (msg.includes("Extension context invalidated") || msg.includes("context invalidated")) {
        e.preventDefault();
        this.teardown();
      }
    });

    window.addEventListener("message", (e) => this.yt.onWindowMessage(e));
    // The YouTube inject (MAIN world, document_start) may have already captured caption tracks +
    // cue bodies before this listener existed, and YouTube won't re-fetch cached cues on a CC
    // toggle — so ask the inject to replay its buffer now, and a few more times as the player
    // finishes coming up. Harmless off YouTube (nothing listens for tnm-cmd there).
    this.yt.requestReplay();
    for (const d of [400, 1200, 3000, 6000]) window.setTimeout(() => this.yt.requestReplay(), d);
    // Reveal the docked toolbar when the mouse is near the top of the video.
    document.addEventListener(
      "mousemove",
      (e) => {
        this.lookupCtl.noteMouse(e.clientX, e.clientY);
        const v = this.currentVideo;
        if (!v) return;
        const r = v.getBoundingClientRect();
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top - 8 && e.clientY <= r.top + 120) {
          this.lastTopHover = performance.now();
        }
      },
      true,
    );
    this.installDismiss();
    this.installHotkeys();
    this.lookupCtl.installExternalPopupPause();

    if (normalizeLang(this.settings.targetLang) === "ja") this.warmTokenizer();

    // Ask the background to pull mined tracking from Anki (it dedups across tabs and
    // only acts when auto-sync is on + Anki is reachable) — keeps browsers in sync.
    if (this.settings.ankiEnabled && this.settings.ankiAutoSyncMined) {
      chrome.runtime.sendMessage({ type: "autoSyncMined" }).catch(() => {});
    }

    // Restore what a previous session had for this media — the mining queue and the subtitle
    // file you picked — BEFORE auto-load, so it keeps your pick instead of the default.
    await this.restorePersistedForMedia().catch(() => {});

    // Auto-load Jimaku subs for this anime page, and re-run on SPA navigation (sites like
    // miruro change ?ep= / the show without a full reload). The DOM/links may render after
    // us, so retry shortly; the per-key dedupe makes repeats cheap.
    this.jimaku.autoLoadForPage().catch(() => {});
    window.setTimeout(() => this.jimaku.autoLoadForPage().catch(() => {}), 2500);
    // React to navigation the instant it happens — browser back/forward (popstate) and hash
    // routing (hashchange). The 1s poll below is only a fallback for SPA history.pushState,
    // which fires no event we can see from here.
    window.addEventListener("popstate", () => this.onUrlMaybeChanged());
    window.addEventListener("hashchange", () => this.onUrlMaybeChanged());
    this.urlTimer = window.setInterval(() => this.onUrlMaybeChanged(), 1000);

    requestAnimationFrame(this.tick);
  }

  // ----------------------------------------------------------------- UI setup
  private buildUi(): void {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const app = this;
    const regionHover = (over: boolean) => (over ? this.lookupCtl.onRegionEnter() : this.lookupCtl.onRegionLeave());

    this.overlay = new TnmSubs(this.settings.overlayPosition);
    this.overlay.setSize(this.settings.subtitleSize);
    this.overlay.setContrast(this.settings.subtitleShadow, this.settings.subtitleBackground);
    this.overlay.onReposition = (f) => this.patch({ overlayPosition: f });
    this.overlay.onHover = regionHover;

    this.toolbar = new TnmBar({
      onToggleEnabled: () => this.patch({ enabled: !this.settings.enabled }),
      onPrev: () => this.jumpCue(-1),
      onReplay: () => this.replayCue(),
      onPlayPause: () => this.togglePlay(),
      onNext: () => this.jumpCue(1),
      onToggleBrowser: () => this.patch({ browserOpen: !this.settings.browserOpen }),
      onToggleSettings: () => this.toggleSettings(),
      onToggleHide: () =>
        this.patch({ hideTarget: this.settings.hideTarget === "off" ? "hide" : "off" }),
      onImport: () => this.importFile(),
      onJimaku: () => this.jimakuPanel.toggle(),
      onLyrics: () => this.lyricsPanel.toggle(),
      onToggleQueue: () => this.queue.togglePanel(),
      onToggleCurator: () => this.curator.toggle(),
      onCleanCaptions: () => this.captionCleanup.run(),
      onAiSubs: () => this.aiSubs.toggle(),
      onSetOffset: (v) => this.patch({ subOffset: v }),
    });
    this.toolbar.setOffsetValue(this.settings.subOffset);

    this.settingsPanel = new SettingsPanel(this.settings, (p) => this.patch(p));
    this.browser = new TnmBrowser({
      // The browser passes a SUBTITLE cue time; the video must land at that time PLUS the
      // timing offset (else jumping to a line with an offset set lands at the wrong spot).
      onSeek: (t) => this.seek(t + this.settings.subOffset),
      onToggleBookmark: (id) => this.toggleBookmark(id),
      onSyncOffset: (cueStart) => this.syncOffsetToCue(cueStart),
      onClose: () => this.patch({ browserOpen: false }),
      isBookmarked: (id) => this.bookmarks.has(id),
      isMined: (text) => this.mined.hasSentence(text),
    });
    this.browser.onHover = regionHover;
    this.lookup.onHover = regionHover;

    this.jimakuPanel = new JimakuPanel({
      search: (opts) => jimakuApi("search", opts) as Promise<JimakuEntry[]>,
      files: (id) => jimakuApi("files", { entryId: id }) as Promise<JimakuFile[]>,
      pick: (entry, file) => this.jimaku.loadFile(entry, file),
      detect: () => this.jimaku.detectMedia(),
    });

    this.lyricsPanel = new LyricsPanel({
      search: (opts) => lrclibApi(opts),
      pick: (hit) => this.loadLyrics(hit),
      guess: () => {
        // Prefer the top frame's title (relayed) when we're inside a player iframe; else the
        // local og:title (which omits the " - YouTube" suffix). Let guessSong clean it.
        const og = document.querySelector<HTMLMetaElement>('meta[property="og:title"]')?.content?.trim();
        const raw = (this.topPageInfo?.title || og || document.title || "").replace(/\s*[-–]\s*YouTube\s*$/i, "").trim();
        return { ...guessSong(raw), duration: this.video.current?.duration || 0 };
      },
    });

    this.queue = new MineQueue({
      get settings() { return app.settings; },
      get video() { return app.currentVideo; },
      persistKey: () => app.persistKey(),
      toast: (msg) => app.toast(msg),
      mineCard: (token, sentence, cue, candidates, opts) => app.miner.mineCard(token, sentence, cue, candidates, opts),
      popupReading: () => app.lookup.currentReading(),
      markPopupQueued: () => app.lookup.setQueued(true),
      hidePopup: () => app.lookup.hide(),
      setToolbarQueue: (count, panelOpen) => {
        app.toolbar.setQueueCount(count);
        app.toolbar.setQueueActive(panelOpen);
      },
      setToolbarQueueCount: (count) => app.toolbar.setQueueCount(count),
    });

    this.curator = new Curator({
      get settings() { return app.settings; },
      get known() { return app.known; },
      get mined() { return app.mined; },
      get video() { return app.currentVideo; },
      get targetTrack() { return app.targetTrack; },
      toast: (msg) => app.toast(msg),
      seek: (t) => app.seek(t),
      mineCard: (token, sentence, cue, candidates, opts) => app.miner.mineCard(token, sentence, cue, candidates, opts),
      hidePopup: () => app.lookup.hide(),
      setToolbarCuratorActive: (on) => app.toolbar.setCuratorActive(on),
    });

    const layer = this.host.layer;
    // The sub-piece highlight box sits over the text, under the popup, so it is appended
    // before the popup (the popup stays on top).
    layer.append(this.overlay.el, this.browser.el, this.toolbar.el, this.settingsPanel.el, this.lookupCtl.subHl, this.jimakuPanel.el, this.lyricsPanel.el, this.queue.panel.el, this.curator.panel.el, this.lookup.el);
    this.queue.refreshUi();
    this.reflectChrome();
  }

  private applyTheme(): void {
    this.host.setThemeFlags({
      furigana: this.settings.showFurigana,
      knownStatus: this.settings.showKnownStatus,
      grammar: this.settings.colorGrammar,
    });
    applyAccentVars(this.host.root, this.settings.accent || "#ff9345", "--tnm-accent");
  }

  /** Reflect settings/state into toolbar + panel visibility. */
  private reflectChrome(): void {
    const hasVideo = !!this.currentVideo;
    this.toolbar.el.style.display = hasVideo ? "" : "none";
    this.toolbar.setEnabled(this.settings.enabled);
    this.toolbar.setBrowserActive(this.settings.browserOpen);
    this.toolbar.setHideActive(this.settings.hideTarget !== "off");
    this.toolbar.setKnownCount(this.known.countKnown());
    this.toolbar.setAiAvailable(isYoutubeWatch());

    const showOverlay = hasVideo && this.settings.enabled && !!this.targetTrack;
    this.overlay.el.style.display = showOverlay ? "" : "none";
    this.browser.el.style.display = hasVideo && this.settings.enabled && this.settings.browserOpen ? "" : "none";
    this.overlay.setObscure(this.settings.hideTarget, this.settings.hideSecondary);
  }

  private active = true;
  /** Whether the overlay should activate for the current URL, per `activationRules` (so it
   *  doesn't show on a site's home/feed pages — e.g. youtube.com vs youtube.com/watch). */
  /** Built-in watch-page rules for known streaming SPAs, so the overlay/toolbar don't show on
   *  their home/browse pages out of the box. A user rule for the same host (set in the dashboard's
   *  Activation section) takes precedence. */
  private static readonly BUILTIN_RULES: ActivationRule[] = [
    { host: "miruro.tv", patterns: ["/watch"] },
    { host: "miruro.to", patterns: ["/watch"] },
    { host: "miruro.online", patterns: ["/watch"] },
  ];

  private siteActive(): boolean {
    const host = location.hostname;
    const match = (r: ActivationRule) => !!r.host && (host === r.host || host.endsWith("." + r.host));
    // A user rule wins; otherwise fall back to a built-in rule for known streaming sites.
    const rule = this.settings.activationRules?.find(match) ?? App.BUILTIN_RULES.find(match);
    if (!rule || !rule.patterns?.length) return true; // no rule for this host → active everywhere
    const url = location.pathname + location.search;
    return rule.patterns.some((p) => p && url.includes(p));
  }
  /** Hide the whole UI (host) on excluded pages; show it on allowed ones. */
  private updateActive(): void {
    const active = this.siteActive();
    if (active === this.active) return;
    this.active = active;
    this.host.host.style.display = active ? "" : "none";
  }

  // ----------------------------------------------------------------- settings
  /** Single funnel for setting changes. Applies UI immediately; persists debounced. */
  private patch(p: Partial<Settings>): void {
    const prevLang = this.settings.targetLang;
    this.settings = { ...this.settings, ...p };
    if (p.subtitleSize != null) this.overlay.setSize(p.subtitleSize);
    if (p.subtitleShadow != null || p.subtitleBackground != null) {
      this.overlay.setContrast(this.settings.subtitleShadow, this.settings.subtitleBackground);
    }
    if (p.overlayPosition != null) this.overlay.setPosition(p.overlayPosition);
    if (p.subOffset != null) this.toolbar.setOffsetValue(p.subOffset);
    this.applyTheme();
    this.reflectChrome();
    if (p.targetLang && p.targetLang !== prevLang) this.changeLang(p.targetLang);
    // Toggling multi-word matching re-segments: re-render the current line + browser rows
    // (merges are cached, so this is instant — the toggle switches views on the fly).
    if ("compoundLookup" in p) {
      this.activeTargetId = -1; // syncTarget re-renders the on-screen line next tick
      this.refreshBrowserTrack();
    }
    // Re-resolve the secondary (translation) line whenever its inputs change. Changing the
    // language/target invalidates cached machine translations.
    if ("nativeLang" in p || "targetLang" in p || "mtProvider" in p) this.secondary.clearCache();
    if (
      "showSecondary" in p ||
      "showMachineTranslation" in p ||
      "nativeLang" in p ||
      "targetLang" in p ||
      "mtProvider" in p ||
      "mtApiKey" in p
    ) {
      this.secondary.update();
    }
    // The timing offset is per-video, not global — persist it under the media key.
    if (p.subOffset != null) this.saveOffsetForMedia(p.subOffset);
    this.scheduleSave();
  }

  private async changeLang(lang: string): Promise<void> {
    this.known = new KnownWordsStore(lang);
    await this.known.load();
    this.known.onChange(() => this.onKnownChanged());
    if (normalizeLang(lang) === "ja") this.warmTokenizer();
    this.activeTargetId = -1; // re-tokenize current line for the new language
    this.toolbar.setKnownCount(this.known.countKnown());
  }

  private saveTimer = 0;
  private scheduleSave(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      // The toolbar + subtitle settings are per-site → this site's record. subOffset is
      // per-video (saved elsewhere); Anki/dict config is global and only edited in the
      // options page, so the content script never writes the global record.
      saveHostSettings(this.settings, location.hostname);
    }, 200);
  }

  /** A settings record we depend on changed in storage — re-merge and apply if it
   *  actually differs from what we already have (so our own writes are no-ops). */
  private async onSettingsRecordsChanged(): Promise<void> {
    const next = await loadSettings(location.hostname);
    next.subOffset = this.settings.subOffset; // per-video; not carried by these records
    if (JSON.stringify(next) === JSON.stringify(this.settings)) return;
    this.applyExternalSettings(next);
  }

  /** Apply settings changed elsewhere (the popup / options / another tab) without re-saving. */
  private applyExternalSettings(next: Settings): void {
    const prevLang = this.settings.targetLang;
    const keepOffset = this.settings.subOffset; // per-video; not carried by global settings
    this.settings = { ...next, subOffset: keepOffset };
    this.overlay.setSize(next.subtitleSize);
    this.overlay.setContrast(next.subtitleShadow, next.subtitleBackground);
    this.overlay.setPosition(next.overlayPosition);
    this.toolbar.setOffsetValue(keepOffset);
    this.applyTheme();
    this.settingsPanel.update(this.settings);
    this.reflectChrome();
    this.updateActive(); // activation rules may have changed in the dashboard
    if (next.targetLang !== prevLang) this.changeLang(next.targetLang);
  }

  private toggleSettings(): void {
    this.settingsPanel.toggle();
    this.toolbar.setSettingsActive(this.settingsPanel.isOpen());
    if (this.settingsPanel.isOpen()) {
      const a = this.toolbar.settingsAnchor;
      const s = this.settingsPanel.el.style;
      const w = 320;
      s.left = `${Math.max(8, Math.min(a.left, window.innerWidth - w - 8))}px`;
      s.top = `${a.bottom + 8}px`;
    }
  }

  // ----------------------------------------------------------------- video
  private onVideoChanged(v: HTMLVideoElement | null): void {
    if (this.currentVideo === v) return;
    if (this.currentVideo) {
      this.currentVideo.removeEventListener("play", this.onPlayState);
      this.currentVideo.removeEventListener("pause", this.onPlayState);
      this.currentVideo.removeEventListener("emptied", this.onMediaReload);
      this.currentVideo.removeEventListener("loadstart", this.onMediaReload);
    }
    const prevTrackVideo = this.targetTrackVideo;
    this.currentVideo = v;
    if (v) {
      v.addEventListener("play", this.onPlayState);
      v.addEventListener("pause", this.onPlayState);
      v.addEventListener("emptied", this.onMediaReload);
      v.addEventListener("loadstart", this.onMediaReload);
      this.lastVideoSrc = v.currentSrc || v.src || "";
      this.onPlayState();
      this.lastTopHover = performance.now(); // briefly reveal the toolbar on a new video
    }
    this.reflectChrome();
    // A different <video> element means new content — e.g. an episode change on a player that
    // recreates the element. Drop subtitles that belonged to the previous one.
    if (this.targetTrack && prevTrackVideo && prevTrackVideo !== v && !this.sameYoutubeVideo()) {
      console.info("[tnm] video element changed");
      this.clearSubtitleForNewMedia("video element changed");
    }
  }

  /** The current <video> began loading a different source — an episode change on a player that
   *  reuses the element. Subtitles for the old source are stale (same-source re-buffers ignored). */
  private onMediaReload = () => {
    const src = this.currentVideo?.currentSrc || this.currentVideo?.src || "";
    if (!src || src === this.lastVideoSrc) return;
    this.lastVideoSrc = src;
    // YouTube swaps its MediaSource (new blob: URL) on a quality change and around ads, without
    // the video changing. There the video id is the identity (videoChanged → setMediaKey clears).
    if (this.sameYoutubeVideo()) return;
    if (this.targetTrack) {
      console.info("[tnm] video source changed:", src);
      this.clearSubtitleForNewMedia("video source changed");
    }
  };

  /** On YouTube, still the video the loaded track belongs to (its media key is …/watch?v=ID)? */
  private sameYoutubeVideo(): boolean {
    if (!/(^|\.)youtube\.com$/.test(location.hostname)) return false;
    const id = new URLSearchParams(location.search).get("v");
    return !!id && this.mediaKey === `${location.origin}/watch?v=${id}`;
  }

  /** Drop the stale subtitle when we move to different media, and let auto-load fetch the new one. */
  private clearSubtitleForNewMedia(reason: string): void {
    if (!this.targetTrack) return;
    console.info(`[tnm] clearing stale subtitles (${reason})`);
    this.setSecondaryTrack(null);
    this.setTargetTrack(null);
    this.jimaku.resetAutoLoad();
    this.jimaku.autoLoadForPage().catch(() => {});
  }

  private onPlayState = () => {
    this.toolbar.setPlaying(!!this.currentVideo && !this.currentVideo.paused);
  };

  /** Detect SPA navigation (URL changed without a reload) → refresh per-page state and
   *  re-run Jimaku auto-load for the new episode/show. YouTube drives its own key via
   *  postMessage, so leave the media key alone there. */
  private onUrlMaybeChanged(): void {
    if (this.dead || !this.extAlive()) return this.teardown(); // context gone — stop polling
    if (location.href === this.lastUrl) return;
    console.info("[tnm] url changed:", this.lastUrl, "→", location.href);
    this.lastUrl = location.href;
    this.updateActive(); // SPA nav (e.g. youtube home → /watch) → re-check activation
    this.toolbar.setAiAvailable(isYoutubeWatch());
    this.aiSubs.onMediaChanged();
    if (!this.yt.videoId) this.setMediaKey(location.href);
    this.jimaku.autoLoadForPage().catch(() => {});
    // SPA nav to a new /watch may land after the inject already captured this video's captions —
    // pull its buffer so we don't depend on catching the live post.
    this.yt.requestReplay();
    for (const d of [500, 1500, 4000]) window.setTimeout(() => this.yt.requestReplay(), d);
  }

  /** Switch the media identity (used for per-video offset + bookmarks). */
  private setMediaKey(key: string): void {
    if (key === this.mediaKey) return;
    this.mediaKey = key;
    this.jimaku.resetAutoLoad(); // let auto-load run for the new (or revisited) page
    this.restoredTrackKey = "";
    this.queue.reset(); // the queue belongs to the media it was built for; the new one loads below
    this.miner.resetMediaCache(); // captured media belongs to the old video too
    this.aiSubs.onMediaChanged(); // an AI-subtitle session belongs to the old video
    // A loaded subtitle belongs to the media it was loaded for. When the URL changes to a
    // different episode (SPA back/next), drop the stale track so it doesn't linger.
    if (this.targetTrack && this.targetTrackMediaKey !== key) {
      this.clearSubtitleForNewMedia("url changed");
    }
    this.refreshOffsetForMedia();
    this.restorePersistedForMedia().catch(() => {}); // pull this media's saved track + queue
  }

  /** Load this video's saved timing offset (0 if none) and reflect it in the UI. */
  private async refreshOffsetForMedia(): Promise<void> {
    const key = this.mediaKey;
    const v = await loadOffset(key);
    if (key !== this.mediaKey) return; // a newer video won the race
    this.settings.subOffset = v;
    this.toolbar.setOffsetValue(v);
    this.settingsPanel.update(this.settings);
  }

  private offsetSaveTimer = 0;
  private saveOffsetForMedia(value: number): void {
    const key = this.mediaKey;
    clearTimeout(this.offsetSaveTimer);
    this.offsetSaveTimer = window.setTimeout(() => saveOffset(key, value), 200);
  }

  /** A stable media identity shared across frames — the top page's URL when we're a player
   *  iframe, else this frame's media key — so the persisted track (set in the top frame) and the
   *  queue (built in the video frame) land under the SAME key and stay consistent. */
  private persistKey(): string {
    return this.topPageInfo?.href ?? this.mediaKey;
  }

  /** Persist the loaded subtitle track for this media so a reload restores THIS file (not the
   *  auto default). YouTube's own caption flow re-loads its track, and MT re-derives — skip both.
   *  Exception: an LLM-CLEANED youtube track — that's user work (a paid API call), so persist it. */
  private persistTrack(): void {
    if (this.adoptingRemote) return; // the owning frame persists; adopters don't
    const t = this.targetTrack;
    if (!t || (t.source === "youtube" && !t.cleaned) || t.source === "mt") return;
    saveSavedTrack(this.persistKey(), t).catch(() => {});
  }

  /** On load / media change, restore the saved queue (any frame) and — in the frame that drives
   *  track selection — the saved subtitle track, so auto-load doesn't override the picked file. */
  private async restorePersistedForMedia(): Promise<void> {
    const key = this.persistKey();
    const q = await loadQueue(key).catch(() => [] as QueuedMine[]);
    if (key === this.persistKey() && q.length && !this.queue.length) {
      this.queue.restore(q);
    }
    if (this.isTopFrame()) {
      const track = await loadSavedTrack(key).catch(() => null);
      if (track && key === this.persistKey() && !this.targetTrack) {
        this.restoredTrackKey = key; // tell auto-load to stand down for this media
        this.setTargetTrack(track);
      }
    }
  }

  /** One-click sync: shift the timing so this cue lines up with the current playhead
   *  (videoTime = cueStart + offset ⇒ offset = now − cueStart). */
  private syncOffsetToCue(cueStart: number): void {
    const v = this.currentVideo;
    if (!v) {
      this.toast("No video to sync to.");
      return;
    }
    const offset = Math.round((v.currentTime - cueStart) * 100) / 100; // 0.01s precision
    this.patch({ subOffset: offset });
    this.toast(`Subtitles synced — offset ${offset >= 0 ? "+" : ""}${offset.toFixed(2)}s`);
  }

  private togglePlay(): void {
    const v = this.currentVideo;
    if (!v) return;
    if (v.paused) this.playVideo();
    else v.pause();
  }

  private playVideo(): void {
    this.currentVideo?.play().catch(() => {});
  }

  private seek(t: number): void {
    if (this.currentVideo) this.currentVideo.currentTime = t;
  }

  /** False once our extension context is gone (reloaded/updated) — chrome.* would throw. */
  private extAlive(): boolean {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  }

  /** Stop all background work after the extension context is invalidated: no more timers,
   *  no more chrome.* calls. The page keeps its now-inert overlay until it's reloaded. */
  private teardown(): void {
    if (this.dead) return;
    this.dead = true;
    clearInterval(this.urlTimer);
    console.info("[tnm] extension context invalidated — paused. Reload the page to re-enable.");
  }

  // ----------------------------------------------------------------- sync loop
  private tick = () => {
    if (this.dead || !this.extAlive()) return this.teardown(); // context gone — stop the loop
    requestAnimationFrame(this.tick);
    const v = this.currentVideo;
    if (!v) {
      this.playerDock.clear();
      return;
    }
    // In fullscreen the browser can't dock into the page layout, so shrink the
    // video toward its right edge to make room on the left (before measuring, so the
    // rect we place the overlay/toolbar against reflects the shrunken video).
    this.playerDock.update(v);
    const rect = v.getBoundingClientRect();
    if (rect.width < 1) return;

    // Dock + auto-hide the toolbar even when disabled (so it can be re-enabled).
    this.toolbar.place(rect);
    this.updateTnmBarVisibility(v, rect);

    // Dock the subtitle browser: in fullscreen, align it to the scaled (letterboxed)
    // video so the two form one clean centered band; on YouTube, dock between the
    // video and chat; otherwise float on the right via CSS. Tear the wrapper down when
    // not showing it — even while disabled — so the player is never left shrunk.
    if (this.settings.enabled && this.settings.browserOpen) {
      const fsRect = this.playerDock.docked ? this.fullscreenVideoRect() : null;
      if (fsRect) {
        this.dock.remove();
        this.browser.dock(fsRect);
      } else {
        this.browser.dock(this.dock.dockBox());
      }
    } else {
      this.dock.remove();
      this.browser.dock(null);
    }

    if (!this.settings.enabled) return;
    this.overlay.place(rect);
    const t = v.currentTime - this.settings.subOffset;
    this.syncTarget(t);
    this.syncSecondary(t);
    this.handlePauseEachLine(t, v);
  };

  /** The on-screen box the docked browser panel occupies beside the scaled player (or null). */
  fullscreenVideoRect(): DOMRect | null {
    return this.playerDock.panelRect();
  }

  private lastTopHover = 0;
  /** Show the docked bar when paused, when the popovers are open, or on recent
   *  mouse activity near the top of the video; otherwise slide it away. */
  private updateTnmBarVisibility(v: HTMLVideoElement, _rect: DOMRect): void {
    const recent = performance.now() - this.lastTopHover < 2600;
    const show = v.paused || recent || this.settingsPanel.isOpen() || this.lookup.isOpen();
    this.toolbar.setVisible(show);
  }

  private syncTarget(t: number): void {
    const cues = this.targetTrack?.cues ?? [];
    const idx = findCueAt(cues, t, this.targetHint);
    const cue = idx >= 0 ? cues[idx] : null;
    if (idx >= 0) this.targetHint = idx;
    const id = cue?.id ?? -1;
    if (id === this.activeTargetId) return;
    this.activeTargetId = id;

    this.activeCueText = cue?.text ?? "";
    this.activeCue = cue;
    if (cue) {
      this.armedCueId = cue.id;
      this.pausedForCueId = -1;
      const lines = cue.text.split("\n").map((line) => this.renderTargetLine(line));
      this.overlay.setTarget(lines);
    } else {
      this.overlay.setTarget([]);
    }
    if (this.settings.browserOpen && cue) this.browser.setActive(cue.id);
  }

  private renderTargetLine(text: string): HTMLElement {
    const tokens: Token[] = tokenize(text, this.settings.targetLang);
    // Always build the ruby; the `-tnm-furigana` root class controls visibility,
    // so toggling furigana is instant (pure CSS) with no re-tokenize.
    const ctx = {
      known: this.known,
      showFurigana: true,
      mined: (dict: string) => this.mined.hasWord(dict),
      onClick: (token: Token, tokenEl: HTMLElement, ev: MouseEvent) => this.lookupCtl.onWordClick(token, tokenEl, ev),
      onMove: (token: Token, tokenEl: HTMLElement, ev: MouseEvent) => this.lookupCtl.onWordMove(token, tokenEl, ev),
      onLeave: () => this.lookupCtl.onWordLeave(),
    };
    const sentence = renderSentence(tokens, ctx);
    // Dictionary-assisted merging: IPADIC splits compounds it doesn't know (魔|族), so
    // re-segment against the user's dictionary and patch the line in place. Cached
    // pairs resolve in a microtask, so the swap is invisible after warm-up.
    if (normalizeLang(this.settings.targetLang) === "ja") {
      // Two dictionary-assisted passes. SPLIT undoes what the morphological merge glued together
      // too eagerly (ねだらないだろう -> ねだらない | だろう); MERGE then joins compounds IPADIC
      // doesn't know (魔 | 族 -> 魔族). Splitting is a correctness fix so it always runs; merging
      // stays behind compoundLookup. Cached forms resolve in a microtask, so after warm-up the
      // swap is invisible.
      splitOvermergedTokens(tokens, (f) => resolveForms(f))
        .then(async ({ tokens: split, changed }) => {
          // Then the other direction: join grammatical runs kuromoji leaves scattered
          // (な | ん | です -> なんです), still gated on a real dictionary entry.
          const r = await mergeFunctionRuns(split, (f) => resolveForms(f));
          return { tokens: r.tokens, changed: changed || r.changed };
        })
        .then(async ({ tokens: split, changed }) => {
          if (!this.settings.compoundLookup) return { tokens: split, changed };
          const m = await mergeCompoundTokens(split, (t) => hasTerms(t));
          return { tokens: m.tokens, changed: changed || m.changed };
        })
        .then(({ tokens: next, changed }) => {
          if (changed && sentence.isConnected) sentence.replaceWith(renderSentence(next, ctx));
        })
        .catch(() => {});
    }
    return sentence;
  }

  private syncSecondary(t: number): void {
    // A real/official or YouTube-translated track drives the line directly.
    if (this.secondaryTrack && (this.settings.showSecondary || this.settings.showMachineTranslation)) {
      const cues = this.secondaryTrack.cues;
      const idx = findCueAt(cues, t, this.secondaryHint);
      if (idx >= 0) this.secondaryHint = idx;
      const cue = idx >= 0 ? cues[idx] : null;
      this.overlay.setSecondary(cue ? cue.text.split("\n") : []);
      return;
    }
    // Our machine translation: translate the current target cue on demand (+ prefetch upcoming).
    if (this.secondary.mtOn) {
      const cue = this.activeCue;
      if (!cue) {
        this.overlay.setSecondary([]);
        return;
      }
      const cues = this.targetTrack?.cues ?? [];
      this.secondary.request(cues.slice(this.targetHint, this.targetHint + 4).map((c) => c.text));
      const txt = this.secondary.translationOf(cue.text);
      this.overlay.setSecondary(txt ? txt.split("\n") : []);
      return;
    }
    this.overlay.setSecondary([]);
  }

  private handlePauseEachLine(t: number, v: HTMLVideoElement): void {
    if (this.settings.pauseMode !== "eachLine" || v.paused) return;
    const cues = this.targetTrack?.cues ?? [];
    if (this.armedCueId < 0) return;
    const cue = cues[this.targetHint];
    if (!cue || cue.id !== this.armedCueId) return;
    if (t >= cue.end && this.pausedForCueId !== cue.id) {
      this.pausedForCueId = cue.id;
      v.pause();
      this.scheduleAutoResume();
    }
  }

  private onKnownChanged(): void {
    this.toolbar.setKnownCount(this.known.countKnown());
    refreshTokenStatuses(this.overlay.el, this.known);
  }

  /** Mined set changed (a new mine, or a backfill from Anki) — refresh the "mined"
   *  markers on words (overlay + browser) and the ✓ on mined browser rows. */
  private onMinedChanged(): void {
    const isMined = (d: string) => this.mined.hasWord(d);
    refreshTokenStatuses(this.overlay.el, this.known, isMined);
    refreshTokenStatuses(this.browser.el, this.known, isMined);
    this.browser.refreshMined((text) => this.mined.hasSentence(text));
    this.lookup.refreshMined(isMined); // if the popup is open, update its ＋/✓ after a sync
  }

  // ----------------------------------------------------------------- navigation
  private jumpCue(dir: -1 | 1): void {
    const cues = this.targetTrack?.cues ?? [];
    if (!cues.length || !this.currentVideo) return;
    const t = this.currentVideo.currentTime - this.settings.subOffset;
    const idx = findCueAt(cues, t, this.targetHint);
    let next: Cue | undefined;
    if (idx >= 0) {
      next = cues[idx + dir];
    } else {
      // in a gap: find the upcoming/preceding cue
      const after = cues.findIndex((c) => c.start > t);
      next = dir > 0 ? cues[after] : cues[after - 1] ?? cues[cues.length - 1];
    }
    if (next) this.seek(next.start + 0.01 + this.settings.subOffset);
  }

  private replayCue(): void {
    const cues = this.targetTrack?.cues ?? [];
    const cue = cues[this.targetHint];
    if (cue) this.seek(cue.start + 0.01 + this.settings.subOffset);
    this.playVideo();
  }

  private scheduleAutoResume(): void {
    clearTimeout(this.resumeTimer);
    if (this.settings.autoResume > 0) {
      this.resumeTimer = window.setTimeout(() => this.playVideo(), this.settings.autoResume * 1000);
    }
  }

  // ----------------------------------------------------------------- tracks
  /** AI subtitles turned off: forget the saved AI track for this video (so a reload doesn't bring it
   *  back) and let YouTube's own captions load again. */
  private useYoutubeCaptions(): boolean {
    saveSavedTrack(this.persistKey(), null).catch(() => {});
    this.restoredTrackKey = "";
    this.setTargetTrack(null);
    return this.yt.reload();
  }

  private setTargetTrack(track: SubtitleTrack | null): void {
    this.targetTrack = track;
    this.targetTrackMediaKey = track ? this.mediaKey : null;
    this.targetTrackVideo = track ? this.currentVideo : null;
    this.activeTargetId = -1;
    this.targetHint = 0;
    this.activeCue = null;
    this.activeCueText = "";
    // Wipe any line still painted on screen now. syncTarget short-circuits when the cue id
    // is unchanged, so for a cleared (null) track it would otherwise leave the last line up;
    // a real new track simply re-renders on the next tick.
    this.overlay.setTarget([]);
    this.loadBookmarks();
    this.refreshBrowserTrack();
    this.curator?.invalidate(); // (absent until the UI is built)
    this.miner.resetMediaCache(); // cue ids are per-track — cached captures no longer match
    this.reflectChrome();
    // When we show our own overlay from a YouTube track, hide YouTube's native
    // captions so they don't double up (we still rely on its fetch for the data).
    this.yt.hideNativeCaptions(track?.source === "youtube" || track?.source === "ai");
    this.aiSubs.onTargetTrackChanged(track);
    if (track && normalizeLang(track.lang) === "ja") this.warmTokenizer();
    this.onTrackChange?.(track);
    // A new target track → (re)resolve the secondary line: prime machine translation for it,
    // or pick up an official track. (Skip while clearing — null is handled by the sync loop.)
    if (track) this.secondary.update();
    // Push to any registered player iframes — the frame that owns the <video> may be nested.
    if (!this.adoptingRemote) this.pushToClients("track", { role: "target", track });
    // Remember this pick so a reload restores it (skips YouTube/MT — those re-load themselves).
    this.persistTrack();
  }

  /** Send a message to every registered sub-frame (player iframe). */
  private pushToClients(kind: string, payload: Record<string, unknown>): void {
    for (const w of this.frameClients) frameSend(w, kind, payload);
  }

  private setSecondaryTrack(track: SubtitleTrack | null): void {
    this.secondaryTrack = track;
    this.secondaryHint = 0;
    this.refreshBrowserTrack();
    if (!this.adoptingRemote) this.pushToClients("track", { role: "secondary", track });
  }

  /** A message from another frame (see frameBus). A player iframe registers with us and
   *  adopts the track we loaded; we reply directly to its window (msg source), bypassing any
   *  intermediate frames. */
  onFrameMessage(msg: FrameMsg, source: Window | null): void {
    if (msg.kind === "requestTrack") {
      if (source) this.frameClients.add(source);
      if (this.targetTrack) frameSend(source, "track", { role: "target", track: this.targetTrack });
      if (this.secondaryTrack) frameSend(source, "track", { role: "secondary", track: this.secondaryTrack });
      return;
    }
    if (msg.kind === "requestPageInfo") {
      if (source) this.frameClients.add(source);
      // Only the frame that owns the real page identity should answer.
      if (this.isTopFrame()) frameSend(source, "pageInfo", { href: location.href, title: detectPageTitle() ?? document.title });
      return;
    }
    if (msg.kind === "pageInfo") {
      const { href, title } = msg as { href?: string; title?: string };
      const firstHref = href && !this.topPageInfo;
      if (href) this.topPageInfo = { href, title };
      // In a player iframe the true media identity is the top page's URL, which arrives here
      // (relayed) after we start — retry the restore now that persistKey() is correct.
      if (firstHref) this.restorePersistedForMedia().catch(() => {});
      return;
    }
    if (msg.kind === "track") {
      const { role, track } = msg as { role?: string; track?: SubtitleTrack | null };
      this.adoptingRemote = true;
      try {
        if (role === "secondary") this.setSecondaryTrack(track ?? null);
        else this.setTargetTrack(track ?? null);
      } finally {
        this.adoptingRemote = false;
      }
    }
  }

  private refreshBrowserTrack(): void {
    const cues = this.targetTrack?.cues ?? [];
    this.rebuildSecondaryAlignment();
    this.browser.setTrack(
      cues,
      (cue) => this.secondaryTextFor(cue),
      (cue) => this.renderTargetLine(cue.text), // hover/click-to-lookup, same as the overlay
    );
    this.browser.refreshBookmarks();
  }

  // Per-target-cue translation for the browser (see alignSecondaryToTarget): each
  // translation cue is shown once, on the target line it overlaps most, rather
  // than repeated across every line a sentence-level translation happens to span.
  private secondaryByTargetId = new Map<number, string>();
  private rebuildSecondaryAlignment(): void {
    this.secondaryByTargetId = alignSecondaryToTarget(this.targetTrack?.cues ?? [], this.secondaryTrack?.cues ?? []);
  }

  private secondaryTextFor(cue: Cue): string {
    if (this.secondary.mtOn) return this.secondary.translationOf(cue.text);
    return this.secondaryByTargetId.get(cue.id) ?? "";
  }

  // ----------------------------------------------------------------- bookmarks
  private bookmarkKey(): string {
    return `tnm:bookmarks:${this.mediaKey}:${this.targetTrack?.id ?? "none"}`;
  }
  private async loadBookmarks(): Promise<void> {
    const key = this.bookmarkKey();
    const got = await chrome.storage.local.get(key);
    this.bookmarks = new Set<number>(got[key] ?? []);
    this.browser.refreshBookmarks();
  }
  private async toggleBookmark(id: number): Promise<void> {
    if (this.bookmarks.has(id)) this.bookmarks.delete(id);
    else this.bookmarks.add(id);
    await chrome.storage.local.set({ [this.bookmarkKey()]: [...this.bookmarks] });
  }

  // ----------------------------------------------------------------- import
  private importFile(): void {
    const input = el("input", { type: "file", accept: ".srt,.vtt,.ass,.ssa,.txt", class: "tnm-hidden-file" }) as HTMLInputElement;
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (file) this.loadSubtitleFile(file);
    });
    this.host.layer.append(input);
    input.click();
    setTimeout(() => input.remove(), 1000);
  }

  /** Parse a subtitle file and load it as the target track. Public so the standalone
   *  player page can hand off a dropped file. Returns false if it couldn't be parsed. */
  async loadSubtitleFile(file: File): Promise<boolean> {
    const text = await file.text();
    const cues = parseSubtitleFile(file.name, text);
    if (!cues.length) {
      this.toast("Couldn't parse that subtitle file.");
      return false;
    }
    this.setTargetTrack({
      id: "file:" + file.name,
      label: file.name,
      lang: this.settings.targetLang,
      role: "target",
      source: "file",
      cues,
    });
    this.patch({ browserOpen: true });
    this.toast(`Loaded ${cues.length} lines from ${file.name}`);
    return true;
  }

  private isTopFrame(): boolean {
    try {
      return window.top === window.self;
    } catch {
      return false; // cross-origin ancestor → we're in a sub-frame
    }
  }

  /** Push this (top) frame's URL + cleaned title to registered sub-frames for their detection. */
  private broadcastPageInfo(): void {
    this.pushToClients("pageInfo", { href: location.href, title: detectPageTitle() ?? document.title });
  }

  // ----------------------------------------------------------------- LRCLIB (song lyrics)
  /** Load a chosen LRCLIB hit's synced lyrics as the target track. */
  private loadLyrics(hit: LrclibHit): void {
    if (!hit.syncedLyrics) {
      this.toast("That result has no synced lyrics.");
      return;
    }
    const cues = normalizeCues(parseLrc(hit.syncedLyrics));
    if (!cues.length) {
      this.toast("Couldn't parse those lyrics.");
      return;
    }
    this.setTargetTrack({
      id: `lrclib:${hit.id}`,
      label: `${hit.trackName} — ${hit.artistName}`,
      lang: this.settings.targetLang,
      role: "target",
      source: "lrclib",
      cues,
    });
    this.patch({ browserOpen: true });
    this.toast(`Loaded lyrics: ${hit.trackName} (${cues.length} lines)`);
  }

  // ----------------------------------------------------------------- misc
  private async warmTokenizer(): Promise<void> {
    try {
      await initTokenizer(this.settings.targetLang);
      this.activeTargetId = -1; // re-render the overlay with furigana once ready
      this.refreshBrowserTrack(); // re-tokenize browser rows now that boundaries are accurate
    } catch (e) {
      console.warn("[tnm] tokenizer init failed", e);
    }
  }

  private installDismiss(): void {
    const close = () => {
      this.lookup.hide();
      if (this.settingsPanel.isOpen()) {
        this.settingsPanel.close();
        this.toolbar.setSettingsActive(false);
      }
      this.jimakuPanel.close();
      this.lyricsPanel.close();
      if (this.queue.panel.isOpen() && !this.queue.busy) {
        this.queue.panel.close();
        this.toolbar.setQueueActive(false);
      }
    };
    // Clicks inside popovers/toolbar call stopPropagation, so these only fire for "outside" clicks.
    this.host.shadow.addEventListener("pointerdown", close);
    document.addEventListener("pointerdown", close, false);
    this.toolbar.el.addEventListener("pointerdown", (e) => e.stopPropagation());
  }

  /** True if the event target is one of OUR shadow-DOM fields (search boxes etc.). */
  private isOurField(node: EventTarget | null | undefined): boolean {
    const el = node as HTMLElement | null;
    const tag = el?.tagName;
    const editable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!el?.isContentEditable;
    return editable && el?.getRootNode?.() === this.host.shadow;
  }

  private installHotkeys(): void {
    // While typing in OUR search boxes, the site's player grabs space / arrows in the
    // CAPTURE phase (before our input sees them) and preventDefaults — so space doesn't
    // type and arrows seek the video. Beat it with an early capture-phase shield that
    // stops just those keys from propagating to the page (the input's own typing /
    // cursor-move default still happens; Enter/Escape/letters pass through normally).
    const SHIELD = new Set([" ", "Spacebar", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);
    window.addEventListener(
      "keydown",
      (e) => {
        if (SHIELD.has(e.key) && this.isOurField(e.composedPath?.()[0] ?? e.target)) e.stopImmediatePropagation();
      },
      true,
    );

    document.addEventListener(
      "keydown",
      (e) => {
        // Hold a lookup modifier (Ctrl/Alt/…) while hovering a word → look it up now,
        // even if the pointer hasn't moved since pressing the key.
        if (this.lookupCtl.onModifierKeyDown(e)) return;
        if (!this.settings.enabled || !this.currentVideo) return;
        // Events from our shadow-DOM inputs (the Jimaku / browser search boxes) retarget
        // to the host at document level, so check the REAL composed target, not e.target —
        // otherwise typing "a"/"d"/"s" in a search box fires the line-nav shortcuts.
        const t = ((e.composedPath?.()[0] as HTMLElement) ?? (e.target as HTMLElement));
        const tag = t?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t?.isContentEditable) return;
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        const k = e.key.toLowerCase();
        const s = this.settings;
        if (k === s.keyPrevLine) this.jumpCue(-1);
        else if (k === s.keyNextLine) this.jumpCue(1);
        else if (k === s.keyReplayLine) this.replayCue();
        else return;
        e.preventDefault();
        e.stopPropagation();
      },
      true,
    );

    // Releasing the look-up key removes the sub-piece highlight.
    document.addEventListener("keyup", (e) => this.lookupCtl.onKeyUp(e), true);

    // Drag-select a sub-piece of a word → look up exactly that span.
    this.host.layer.addEventListener("mouseup", (e) => this.lookupCtl.onSelectionMouseUp(e));
  }

  private toast(msg: string): void {
    this.toaster.show(msg);
  }
}
