// The mining queue: words tagged while watching, mined later in one batch.

import type { Cue, QueuedMine, Settings, Token } from "../../common/types";
import { saveQueue } from "../../lib/storage";
import { QueuePanel, type QueueRow } from "../ui/QueuePanel";
import type { MineOptions } from "./miner";

export interface MineQueueHost {
  readonly settings: Settings;
  readonly video: HTMLVideoElement | null;
  /** Stable media identity the queue is saved under. */
  persistKey(): string;
  toast(msg: string): void;
  mineCard(token: Token, sentence: string, cue: Cue | null, candidates: string[], opts: MineOptions): Promise<boolean>;
  /** The reading currently shown in the look-up popup ("" if none). */
  popupReading(): string;
  /** Mark the open look-up popup's queue button as queued. */
  markPopupQueued(): void;
  /** Close the look-up popup (it would fight the batch's seeks). */
  hidePopup(): void;
  setToolbarQueue(count: number, panelOpen: boolean): void;
  setToolbarQueueCount(count: number): void;
}

export class MineQueue {
  /** Words tagged while watching, mined later in a batch (see mineAll). */
  private items: QueuedMine[] = [];
  private mining = false;
  readonly panel: QueuePanel;

  constructor(private host: MineQueueHost) {
    this.panel = new QueuePanel({
      mineAll: () => this.mineAll(),
      remove: (id) => this.remove(id),
      clear: () => this.clear(),
    });
  }

  /** True while a batch run is in progress. */
  get busy(): boolean {
    return this.mining;
  }

  get length(): number {
    return this.items.length;
  }

  /** The queue belongs to the media it was built for — forget it on a media change (not saved). */
  reset(): void {
    this.items = [];
  }

  /** Adopt a queue restored from storage. */
  restore(items: QueuedMine[]): void {
    this.items = items;
    this.refreshUi();
  }

  private persist(): void {
    saveQueue(this.host.persistKey(), this.items).catch(() => {});
  }

  private keyOf(token: Token, cue: Cue | null): string {
    return `${cue?.id ?? -1}:${token.dict}:${token.surface}`;
  }

  isQueued(token: Token, cue: Cue | null): boolean {
    const k = this.keyOf(token, cue);
    return this.items.some((q) => this.keyOf(q.token, q.cue) === k);
  }

  /** Tag a word+line for later batch mining (from a look-up's queue button). */
  add(token: Token, sentence: string, cue: Cue | null, candidates: string[]): void {
    if (this.isQueued(token, cue)) {
      this.host.toast("Already in the queue");
      return;
    }
    const reading = this.host.popupReading() || token.reading;
    this.items.push({ id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, token, sentence, cue, candidates, reading, offset: this.host.settings.subOffset });
    this.host.markPopupQueued();
    this.persist();
    this.refreshUi();
    this.host.toast(`Queued (${this.items.length}) — mine later from the ⬖ queue`);
  }

  private remove(id: string): void {
    this.items = this.items.filter((q) => q.id !== id);
    this.persist();
    this.refreshUi();
  }

  private clear(): void {
    if (this.mining) return;
    this.items = [];
    this.persist();
    this.refreshUi();
  }

  togglePanel(): void {
    this.panel.toggle();
    this.refreshUi();
  }

  private rows(): QueueRow[] {
    return this.items.map((q) => ({ id: q.id, word: q.token.dict, reading: q.reading, snippet: q.sentence }));
  }

  refreshUi(): void {
    this.host.setToolbarQueue(this.items.length, this.panel.isOpen());
    this.panel.update(this.rows(), { busy: this.mining });
  }

  /** Mine every queued word one by one — seek to its line, record + screenshot, send to Anki. Runs
   *  with the tab MUTED (the sentence audio still records — tab mute is downstream of the capture),
   *  so you can look away while it works. Sentence audio + text keep going even if the tab is
   *  backgrounded; a screenshot/clip needs the tab rendering, so those steps wait for it to be
   *  visible again (mineCard's waitForVisible). */
  private async mineAll(): Promise<void> {
    if (this.mining || !this.items.length) return;
    if (!this.host.video) {
      this.host.toast("Open the video first, then mine the queue.");
      return;
    }
    if (!this.host.settings.ankiDeck || !this.host.settings.ankiModel) {
      this.host.toast("Set your Anki deck & note type in the extension options first.");
      return;
    }
    this.mining = true;
    this.host.hidePopup(); // a look-up open over the video would fight the seeks
    const wasPaused = this.host.video.paused;
    await chrome.runtime.sendMessage({ type: "muteTab", on: true }).catch(() => {});
    const items = [...this.items];
    let done = 0;
    let failed = 0;
    try {
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        this.panel.update(this.rows(), { busy: true, status: `Mining ${i + 1}/${items.length}: ${it.token.dict}… (muted — you can look away)` });
        const ok = await this.host.mineCard(it.token, it.sentence, it.cue, it.candidates, { reading: it.reading, quiet: true, offset: it.offset }).catch(() => false);
        if (ok) {
          this.items = this.items.filter((q) => q.id !== it.id);
          this.persist(); // crash-safe: don't re-mine what already landed
          done++;
        } else {
          failed++;
        }
        this.host.setToolbarQueueCount(this.items.length);
      }
    } finally {
      await chrome.runtime.sendMessage({ type: "muteTab", on: false }).catch(() => {});
      // The per-card capture leaves the video paused; restore what the user had.
      if (!wasPaused) this.host.video?.play().catch(() => {});
      this.mining = false;
      this.refreshUi();
    }
    this.host.toast(failed ? `Queue done: ${done} added, ${failed} failed` : `Queue complete — ${done} added ✓`);
  }
}
