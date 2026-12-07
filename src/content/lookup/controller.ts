// Word look-up control: click / hover / hold-key / drag-select look-ups on subtitle words, the
// popup's wiring (status, audio, mine, queue), and pause-on-lookup — including for other
// dictionary extensions' popups (Yomitan).

import type { Cue, KnownStatus, Settings, Token } from "../../common/types";
import type { KnownWordsStore, MinedStore } from "../../lib/storage";
import { tokenize } from "../../lib/tokenizer";
import { buildCandidates } from "../../lib/compound";
import type { LookupPopup } from "../ui/LookupPopup";
import { tokenContextOf } from "../ui/tokens";
import { el } from "../ui/dom";
import { fetchLookup, fetchOnline } from "./api";
import { playPronunciation } from "./pronunciation";

type ModifierState = { ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean };

export interface LookupControllerHost {
  readonly settings: Settings;
  readonly known: KnownWordsStore;
  readonly mined: MinedStore;
  readonly video: HTMLVideoElement | null;
  /** Cues of the current target track (for a browser row's own line). */
  readonly targetCues: Cue[];
  /** The line currently playing in the overlay. */
  readonly activeCue: Cue | null;
  readonly activeCueText: string;
  /** Our shadow root (drag-selections live inside it). */
  readonly shadow: ShadowRoot;
  playVideo(): void;
  mineCard(token: Token, sentence: string, cue: Cue | null, candidates: string[]): Promise<boolean>;
  queueMine(token: Token, sentence: string, cue: Cue | null, candidates: string[]): void;
  isQueued(token: Token, cue: Cue | null): boolean;
}

export class LookupController {
  private hoverTimer = 0;
  private lookupViaHover = false;
  /** The token whose look-up popup is currently open (for click-to-toggle). */
  private lookupTokenEl: HTMLElement | null = null;
  private justClosedTokenEl: HTMLElement | null = null;
  private justClosedAt = 0;
  private hovered: { token: Token; el: HTMLElement } | null = null;
  private lastMouse = { x: 0, y: 0 };
  private hoverKey = ""; // dedupes repeated hover look-ups of the same word/char
  /** Highlight box drawn over the grabbed sub-piece during hold-key + hover (sits over
   *  the text, under the popup — append it to the layer before the popup). */
  readonly subHl: HTMLElement = el("div", { class: "tnm-sub-hl" });

  // pause-on-lookup (hover)
  private hoverRegions = 0;
  private hoverPaused = false;
  private hoverHideTimer = 0;

  // external (Yomitan) popup pause
  private lastTokenHoverAt = 0;
  private extPopups = new Set<HTMLIFrameElement>();
  private extPaused = false;
  private extEvalTimer = 0;

  constructor(
    private host: LookupControllerHost,
    private popup: LookupPopup,
  ) {}

  /** Track the pointer (document mousemove) so a modifier press can look up without a move. */
  noteMouse(x: number, y: number): void {
    this.lastMouse = { x, y };
  }

  // ----------------------------------------------------------------- word events
  onWordClick(token: Token, tokenEl: HTMLElement, _ev: MouseEvent): void {
    // Toggle: clicking a word opens its look-up; clicking the SAME word again closes it.
    // The click's pointerdown already dismissed the popup (installDismiss) just before this
    // fires, so detect "just closed this word" and leave it closed instead of re-opening.
    if (this.justClosedTokenEl === tokenEl && Date.now() - this.justClosedAt < 350) {
      this.justClosedTokenEl = null;
      return;
    }
    if (this.popup.isOpen() && this.lookupTokenEl === tokenEl) {
      this.popup.hide(); // (defensive) still open for the same word → close it
      return;
    }
    this.openLookup(token, tokenEl, false);
  }

  private showSubHl(rect: DOMRect): void {
    const s = this.subHl.style;
    s.left = `${rect.left}px`;
    s.top = `${rect.top}px`;
    s.width = `${rect.width}px`;
    s.height = `${rect.height}px`;
    s.display = "block";
  }
  private hideSubHl(): void {
    this.subHl.style.display = "none";
  }

  /** Is the configured modifier ("Control"|"Alt"|"Shift"|"Meta") down in this event? */
  private modHeld(e: ModifierState, key: string): boolean {
    return key === "Control" ? e.ctrlKey : key === "Alt" ? e.altKey : key === "Shift" ? e.shiftKey : key === "Meta" ? e.metaKey : false;
  }

  onWordMove(token: Token, tokenEl: HTMLElement, ev: MouseEvent): void {
    this.lastMouse = { x: ev.clientX, y: ev.clientY };
    this.hovered = { token, el: tokenEl };
    this.lastTokenHoverAt = performance.now(); // for external-popup (Yomitan) pause
    this.maybeHoverLookup(ev);
  }
  onWordLeave(): void {
    this.hovered = null;
    this.hoverKey = "";
    clearTimeout(this.hoverTimer);
    this.hideSubHl();
  }

  /** Decide what (if anything) a hover should look up: hold-key + word-start → whole word;
   *  hold-key + mid-word → forward sub-piece; else the always-on hover setting → whole word
   *  but ONLY on the live overlay (in the browser, look-up needs a click or the hold-key, so
   *  scrolling the list doesn't fire look-ups). Deduped so it doesn't re-open every move. */
  private maybeHoverLookup(e: ModifierState & { clientX: number; clientY: number }): void {
    if (!this.hovered) return;
    const { token, el } = this.hovered;
    const settings = this.host.settings;
    const inBrowser = !!el.closest(".TnmBrowser__list__item");
    const holdOn = settings.holdLookup && (inBrowser || settings.holdLookupOverlay);

    let mode: "word" | "char" | "" = "";
    let charIdx = -1;
    if (holdOn && this.modHeld(e, settings.keyLookup)) {
      // Hold-key + hover: the start of a word → whole word; mid-word → scan forward
      // from the cursor character (Yomitan-style sub-piece grab).
      charIdx = this.charIndexAt(el, e.clientX, e.clientY);
      mode = charIdx > 0 ? "char" : charIdx === 0 ? "word" : "";
    } else if (settings.hoverLookup && !inBrowser) {
      mode = "word"; // always-on hover applies to the live overlay only, NOT the browser
    }

    if (mode !== "char") this.hideSubHl(); // sub-piece highlight only while scanning mid-word
    if (!mode) {
      this.hoverKey = "";
      clearTimeout(this.hoverTimer);
      return;
    }
    const key = mode === "char" ? `char:${charIdx}` : `word:${token.dict}`;
    if (key === this.hoverKey && this.popup.isOpen()) return;
    this.hoverKey = key;
    clearTimeout(this.hoverTimer);
    this.hoverTimer = window.setTimeout(() => {
      if (mode === "char") this.openSubLookup(el, charIdx);
      else this.openLookup(token, el, true);
    }, 120);
  }

  /** Index of the character in a token's surface text node under (x,y), or -1. */
  private charIndexAt(tokenEl: HTMLElement, x: number, y: number): number {
    const surface = tokenEl.querySelector(".tnm-surface");
    const node = surface?.firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE) return -1;
    const text = node.textContent ?? "";
    const range = document.createRange();
    for (let i = 0; i < text.length; i++) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const r = range.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return i;
    }
    return -1;
  }

  /** Sub-piece hover (hold sub-key): scan FORWARD from the character under the cursor to
   *  the next word boundary (Yomitan-style) and look that up — so hovering 疲 inside
   *  お疲れ様 grabs 疲れ, not just 疲. Forward text is read across the line (base text
   *  only, no furigana) and re-tokenized; the first word is the grab. */
  private openSubLookup(tokenEl: HTMLElement, idx: number): void {
    const node = tokenEl.querySelector(".tnm-surface")?.firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE) return;
    const text = node.textContent ?? "";
    if (idx < 0 || idx >= text.length) return;
    let fwd = text.slice(idx);
    for (let sib = tokenEl.nextSibling; sib && fwd.length < 12; sib = sib.nextSibling) {
      if (sib.nodeType === Node.TEXT_NODE) fwd += sib.textContent ?? "";
      else fwd += (sib as HTMLElement).querySelector?.(".tnm-surface")?.textContent ?? "";
    }
    const grab = tokenize(fwd, this.host.settings.targetLang).filter((t) => t.isWord)[0]?.surface || text[idx];
    const range = document.createRange();
    range.setStart(node, idx);
    range.setEnd(node, Math.min(text.length, idx + grab.length));
    const rect = range.getBoundingClientRect();
    this.showSubHl(rect); // outline exactly what's being grabbed
    this.openSelectionLookup(grab, tokenEl.closest(".TnmBrowser__list__item") as HTMLElement | null, rect, true);
  }

  /** viaHover popups are transient (close when you move away); click popups are pinned. */
  private openLookup(token: Token, tokenEl: HTMLElement, viaHover: boolean): void {
    clearTimeout(this.hoverTimer);
    this.lookupViaHover = viaHover;
    this.lookupTokenEl = tokenEl; // remember the word for click-to-toggle
    this.pauseForLookup();
    // Keep the whole subtitle line/row clear so you can hover neighbouring words.
    const block = tokenEl.closest(".TnmSubs__container, .TnmBrowser__list__item") as HTMLElement | null;
    const { cue, sentence } = this.lineFor(tokenEl);
    // Multi-word expression candidates (歳+食っちゃい → 歳食う) from the rendered sentence.
    const tctx = this.host.settings.compoundLookup ? tokenContextOf(tokenEl) : undefined;
    const candidates = tctx ? buildCandidates(tctx.tokens, tctx.index) : [];
    this.presentLookup(token, tokenEl.getBoundingClientRect(), block?.getBoundingClientRect(), cue, sentence, candidates);
  }

  /** Look up an arbitrary drag-selected string (a sub-piece of a word, e.g. 疲れ out of
   *  お疲れ様). Tokenizes the selection: a single word → that word's lemma/reading; a
   *  multi-word span → the raw selection. Anchored to the selection's on-screen box. */
  private openSelectionLookup(text: string, rowEl: HTMLElement | null, rect: DOMRect, viaHover = false): void {
    const sel = text.trim();
    if (!sel) return;
    clearTimeout(this.hoverTimer);
    this.lookupViaHover = viaHover;
    this.lookupTokenEl = null; // a drag/sub-piece look-up isn't a single word — no click-toggle
    this.pauseForLookup();
    const words = tokenize(sel, this.host.settings.targetLang).filter((t) => t.isWord);
    const token: Token =
      words.length === 1
        ? words[0]
        : { surface: sel, dict: sel, reading: words.map((w) => w.reading).join(""), pos: "", isWord: true };
    const { cue, sentence } = this.lineFor(rowEl);
    this.presentLookup(token, rect, rowEl?.getBoundingClientRect(), cue, sentence);
  }

  /** The cue + sentence a looked-up element belongs to: a browser row's own cue (it may
   *  differ from the playing line) else the currently-playing overlay line. */
  private lineFor(node: HTMLElement | null): { cue: Cue | null; sentence: string } {
    const row = node?.closest(".TnmBrowser__list__item") as HTMLElement | null;
    if (row?.dataset.cueId) {
      const rowCue = this.host.targetCues.find((c) => c.id === Number(row.dataset.cueId));
      if (rowCue) return { cue: rowCue, sentence: rowCue.text };
    }
    return { cue: this.host.activeCue, sentence: this.host.activeCueText };
  }

  private presentLookup(token: Token, anchor: DOMRect, avoid: DOMRect | undefined, cue: Cue | null, sentence: string, candidates: string[] = []): void {
    // currentTerm() = the matched compound once the popup promotes one, else the token's lemma
    // — status, audio and mining all follow the headword the user is actually seeing.
    const term = () => this.popup.currentTerm() || token.dict;
    this.popup.show({
      term: token.dict,
      reading: token.reading,
      selection: token.surface,
      selectionReading: token.reading,
      status: this.host.known.get(token.dict),
      anchor,
      avoid,
      fetchResult: () => fetchLookup(token, this.host.settings.targetLang, candidates),
      fetchOnline: () => fetchOnline(token.dict, this.host.settings.targetLang),
      onStatus: (s) => this.setStatus(term(), s),
      onSpeak: (reading) => playPronunciation(term(), reading || token.reading, this.host.settings.targetLang),
      onMine: this.host.settings.ankiEnabled ? () => this.host.mineCard(token, sentence, cue, candidates) : undefined,
      mined: this.host.mined.hasWord(token.dict),
      onQueue: this.host.settings.ankiEnabled ? () => this.host.queueMine(token, sentence, cue, candidates) : undefined,
      queued: this.host.isQueued(token, cue),
      onClose: () => {
        // Remember which word just closed so an immediately-following click on that same
        // word (this click's own pointerdown triggered the close) doesn't re-open it.
        this.justClosedTokenEl = this.lookupTokenEl;
        this.justClosedAt = Date.now();
        this.lookupTokenEl = null;
        this.hideSubHl();
        this.resumeAfterLookup();
      },
    });
  }

  private async setStatus(dict: string, status: KnownStatus): Promise<void> {
    await this.host.known.set(dict, status);
  }

  // ----------------------------------------------------------------- keys + selection
  /** document keydown (capture): holding a lookup modifier (Ctrl/Alt/…) while hovering a word
   *  looks it up now, even if the pointer hasn't moved since pressing the key. Returns true
   *  when the key was handled here. */
  onModifierKeyDown(e: KeyboardEvent): boolean {
    if ((e.key === "Control" || e.key === "Alt" || e.key === "Shift" || e.key === "Meta") && this.host.settings.holdLookup && this.hovered) {
      this.maybeHoverLookup({ ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey, clientX: this.lastMouse.x, clientY: this.lastMouse.y });
      return true;
    }
    return false;
  }

  /** document keyup (capture): releasing the look-up key removes the sub-piece highlight (keyup
   *  flags reflect the post-release modifier state). */
  onKeyUp(e: KeyboardEvent): void {
    if (!this.modHeld(e, this.host.settings.keyLookup)) this.hideSubHl();
  }

  /** Drag-select a sub-piece of a word → look up exactly that span. Gated behind the
   *  sub-piece modifier (so plain drags aren't hijacked) + the overlay-scope toggle. */
  onSelectionMouseUp(e: MouseEvent): void {
    if (!this.host.settings.holdLookup || !this.modHeld(e, this.host.settings.keyLookup)) return;
    const root = this.host.shadow as unknown as { getSelection?: () => Selection | null };
    const sel = root.getSelection?.() ?? window.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const text = sel.toString().trim();
    if (!text) return;
    const range = sel.getRangeAt(0);
    const anc = range.commonAncestorContainer;
    const host = (anc.nodeType === Node.ELEMENT_NODE ? anc : anc.parentElement) as HTMLElement | null;
    if (!host) return;
    const inBrowser = !!host.closest(".TnmBrowser__list__item");
    if (!inBrowser && !this.host.settings.holdLookupOverlay) return; // overlay selection disabled
    const rowEl = host.closest(".TnmBrowser__list__item") as HTMLElement | null;
    this.openSelectionLookup(text, rowEl, range.getBoundingClientRect());
  }

  // -------------------------------------------------- pause-on-lookup (hover)
  /** Pointer entered a "study" region (subtitle text, the browser, or the look-up popup).
   *  Used ONLY to keep a transient hover popup alive while the pointer moves between the word
   *  and the popup — it does NOT pause the video (that happens only on an actual look-up, so
   *  you can browse/scroll the subtitle list without the video stopping). */
  onRegionEnter(): void {
    this.hoverRegions++;
    clearTimeout(this.hoverHideTimer);
  }

  onRegionLeave(): void {
    this.hoverRegions = Math.max(0, this.hoverRegions - 1);
    if (this.hoverRegions === 0) this.scheduleHoverHide();
  }

  /** After leaving all study regions, close a TRANSIENT (hover) look-up popup; its onClose
   *  then resumes the video. A pinned (click) popup stays open until dismissed. */
  private scheduleHoverHide(): void {
    clearTimeout(this.hoverHideTimer);
    this.hoverHideTimer = window.setTimeout(() => {
      if (this.hoverRegions === 0 && this.popup.isOpen() && this.lookupViaHover) this.popup.hide();
    }, 350);
  }

  // ------------------------------------------- external (Yomitan) popup pause
  /** "Pause on lookup" for OTHER dictionary extensions (Yomitan): their popup is an
   *  iframe from a foreign chrome-extension:// origin. When one appears while the
   *  pointer was just over our subtitles, pause; resume when it hides/disappears.
   *  Honors the same pauseMode === "onLookup" setting as our own popup. */
  installExternalPopupPause(): void {
    const ours = chrome.runtime.id;
    const attrObs = new MutationObserver(() => this.scheduleExtEval());
    const register = (fr: HTMLIFrameElement) => {
      if (!fr.src.startsWith("chrome-extension://") || fr.src.includes(ours) || this.extPopups.has(fr)) return;
      this.extPopups.add(fr);
      attrObs.observe(fr, { attributes: true, attributeFilter: ["style", "class"] });
    };
    const scan = (node: Element) => {
      if (node instanceof HTMLIFrameElement) register(node);
      node.querySelectorAll?.("iframe[src^='chrome-extension://']").forEach((f) => register(f as HTMLIFrameElement));
    };
    const obs = new MutationObserver((muts) => {
      for (const m of muts) for (const n of m.addedNodes) if (n instanceof Element) scan(n);
      this.scheduleExtEval(); // additions AND removals re-evaluate visibility
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
    scan(document.documentElement);
  }

  private scheduleExtEval(): void {
    clearTimeout(this.extEvalTimer);
    this.extEvalTimer = window.setTimeout(() => this.evalExternalPopups(), 80);
  }

  private evalExternalPopups(): void {
    let visible = false;
    for (const fr of [...this.extPopups]) {
      if (!fr.isConnected) {
        this.extPopups.delete(fr);
        continue;
      }
      const r = fr.getBoundingClientRect();
      if (r.width > 10 && r.height > 10) visible = true;
    }
    if (visible) {
      // Only when the pointer was on OUR subtitles just now — a Yomitan scan elsewhere
      // on the page (comments, titles) shouldn't pause the video.
      if (performance.now() - this.lastTokenHoverAt < 2500) {
        this.extPaused = true;
        this.pauseForLookup();
      }
    } else if (this.extPaused && !this.popup.isOpen()) {
      this.extPaused = false;
      this.resumeAfterLookup();
    }
  }

  /** Pause the video when a look-up popup opens (pauseMode "onLookup"). */
  private pauseForLookup(): void {
    if (this.host.settings.pauseMode !== "onLookup") return;
    const v = this.host.video;
    if (v && !v.paused) {
      v.pause();
      this.hoverPaused = true;
    }
  }

  /** Resume once the look-up popup closes (pauseMode "onLookup"). */
  private resumeAfterLookup(): void {
    if (this.host.settings.pauseMode !== "onLookup" || !this.hoverPaused) return;
    this.hoverPaused = false;
    this.host.playVideo();
  }
}
