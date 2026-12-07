import { el, clear } from "./dom";
import { icons } from "./icons";
import { filterCandidates, sortCandidates, type Candidate, type SortKey } from "../../lib/bulkMine";

export interface CuratorCallbacks {
  /** Mine the chosen words, in the order shown. */
  mine: (picked: Candidate[], withMedia: boolean) => void;
  /** Stop a run in progress. */
  cancel: () => void;
  /** Jump the video to a candidate's example line so you can hear it before deciding. */
  preview: (c: Candidate) => void;
  /** Already in Anki? Drives the filter and the row's dimming. */
  isMined: (dict: string) => boolean;
  onClose: () => void;
}

/**
 * Rows are capped so a 3000-word episode doesn't build 3000 DOM nodes on every keystroke. The
 * list is sorted before slicing, so the cap always shows the words you'd mine first anyway.
 */
const RENDER_CAP = 250;

/**
 * The bulk-mining curator: every candidate word in the loaded episode, ranked, filtered and
 * reviewed before any card is made.
 *
 * Lives on the watch page rather than the dashboard because it needs the episode's cues AND the
 * <video> element — previewing a line and capturing media both require the real player. It's a
 * large modal rather than part of the overlay for the obvious reason that curating a few hundred
 * words needs room.
 */
export class CuratorPanel {
  readonly el: HTMLDivElement;
  private cb: CuratorCallbacks;

  private all: Candidate[] = [];
  private shown: Candidate[] = [];
  private picked = new Set<string>();
  private cap = RENDER_CAP;
  private busy = false;

  private sort: SortKey = "freq";
  private search = "";
  private iPlus1Only = false;
  private hideMined = true;
  private minCount = 1;
  private maxRank = 0;
  private withMedia = false;
  /** Appended to the status line, e.g. when no frequency dictionary is imported. */
  private note = "";

  private body!: HTMLDivElement;
  private status!: HTMLDivElement;
  private countEl!: HTMLSpanElement;
  private mineBtn!: HTMLButtonElement;
  private cancelBtn!: HTMLButtonElement;
  private allBtn!: HTMLButtonElement;
  private noneBtn!: HTMLButtonElement;
  private controls!: HTMLDivElement;

  constructor(cb: CuratorCallbacks) {
    this.cb = cb;
    this.el = el("div", { class: "tnm-curator" });
    this.el.style.display = "none";
    this.el.addEventListener("pointerdown", (e) => e.stopPropagation());
    this.build();
  }

  isOpen(): boolean {
    return this.el.style.display !== "none";
  }
  open(): void {
    this.el.style.display = "";
  }
  close(): void {
    if (this.busy) return; // a run is mid-flight; Cancel first
    this.el.style.display = "none";
    this.cb.onClose();
  }

  /** Hand the panel a freshly collected candidate list (replaces whatever it held). */
  setCandidates(cands: Candidate[]): void {
    this.all = cands;
    this.picked.clear();
    this.cap = RENDER_CAP;
    // Ranking is the whole point of the default sort, so say so when nothing is ranked rather
    // than leaving a column of "—" and an order that looks arbitrary.
    this.note = cands.length && cands.every((c) => c.freq === Infinity)
      ? " · no frequency dictionary imported, so ranking is unavailable"
      : "";
    this.paint();
  }

  /** Progress from a run: a message, or null when it finishes. */
  setBusy(busy: boolean, status?: string): void {
    this.busy = busy;
    this.paint(status);
  }

  /** Drop words that just landed in Anki, so a second pass doesn't offer them again. */
  removeMined(dicts: string[]): void {
    const gone = new Set(dicts);
    this.all = this.all.filter((c) => !gone.has(c.dict));
    for (const d of gone) this.picked.delete(d);
    this.paint();
  }

  // ------------------------------------------------------------------ chrome
  private build(): void {
    const closeBtn = el("button", { class: "tnm-btn -icon" }, icons.close());
    closeBtn.addEventListener("click", () => this.close());
    const head = el(
      "div",
      { class: "tnm-jimaku__head" },
      el("div", { class: "tnm-jimaku__title" }, "Bulk mine this episode"),
      closeBtn,
    );

    this.controls = el("div", { class: "tnm-curator__controls" });
    this.buildControls();

    this.status = el("div", { class: "tnm-jimaku__status" });
    this.body = el("div", { class: "tnm-curator__body" });

    this.allBtn = el("button", { class: "tnm-btn -ghost" }, "Select all") as HTMLButtonElement;
    this.allBtn.addEventListener("click", () => {
      for (const c of this.shown) this.picked.add(c.dict);
      this.paint();
    });
    this.noneBtn = el("button", { class: "tnm-btn -ghost" }, "None") as HTMLButtonElement;
    this.noneBtn.addEventListener("click", () => {
      this.picked.clear();
      this.paint();
    });
    this.countEl = el("span", { class: "tnm-curator__count" }) as HTMLSpanElement;

    const media = this.checkbox("Capture picture + audio", this.withMedia, (v) => {
      this.withMedia = v;
      this.paint();
    });
    media.title = "Recording happens in real time — each card costs its own line's length in playback.";

    this.mineBtn = el("button", { class: "tnm-btn -primary" }, "Mine selected → Anki") as HTMLButtonElement;
    this.mineBtn.addEventListener("click", () => {
      const pick = this.shown.filter((c) => this.picked.has(c.dict));
      if (pick.length) this.cb.mine(pick, this.withMedia);
    });
    this.cancelBtn = el("button", { class: "tnm-btn" }, "Cancel") as HTMLButtonElement;
    this.cancelBtn.addEventListener("click", () => this.cb.cancel());

    const foot = el(
      "div",
      { class: "tnm-curator__foot" },
      this.allBtn,
      this.noneBtn,
      this.countEl,
      el("div", { class: "tnm-curator__spacer" }),
      media,
      this.mineBtn,
      this.cancelBtn,
    );

    this.el.append(head, this.controls, this.status, this.body, foot);
    this.paint();
  }

  private buildControls(): void {
    const search = el("input", {
      type: "search",
      class: "tnm-jimaku__search",
      placeholder: "Filter by word, reading or sentence…",
    }) as HTMLInputElement;
    search.addEventListener("input", () => {
      this.search = search.value;
      this.cap = RENDER_CAP;
      this.paint();
    });

    const sort = el(
      "select",
      { class: "tnm-curator__select" },
      el("option", { value: "freq" }, "Most common first"),
      el("option", { value: "count" }, "Most frequent in episode"),
      el("option", { value: "order" }, "Order in episode"),
    ) as HTMLSelectElement;
    sort.addEventListener("change", () => {
      this.sort = sort.value as SortKey;
      this.paint();
    });

    const minCount = this.numBox("×", this.minCount, "Minimum times the word occurs in this episode", (v) => {
      this.minCount = Math.max(1, v || 1);
      this.paint();
    });
    const maxRank = this.numBox("≤ rank", this.maxRank, "Hide words rarer than this frequency rank (0 = no limit). Unranked words are always kept.", (v) => {
      this.maxRank = Math.max(0, v || 0);
      this.paint();
    });

    this.controls.append(
      search,
      sort,
      minCount,
      maxRank,
      this.checkbox("i+1 only", this.iPlus1Only, (v) => {
        this.iPlus1Only = v;
        this.cap = RENDER_CAP;
        this.paint();
      }),
      this.checkbox("Hide mined", this.hideMined, (v) => {
        this.hideMined = v;
        this.cap = RENDER_CAP;
        this.paint();
      }),
    );
  }

  private checkbox(label: string, initial: boolean, onChange: (v: boolean) => void): HTMLLabelElement {
    const input = el("input", { type: "checkbox" }) as HTMLInputElement;
    input.checked = initial;
    input.addEventListener("change", () => onChange(input.checked));
    return el("label", { class: "tnm-curator__check" }, input, label) as HTMLLabelElement;
  }

  private numBox(label: string, initial: number, tip: string, onChange: (v: number) => void): HTMLElement {
    const input = el("input", { type: "number", min: "0", class: "tnm-curator__num" }) as HTMLInputElement;
    input.value = String(initial);
    input.addEventListener("input", () => onChange(parseInt(input.value, 10)));
    return el("label", { class: "tnm-curator__numwrap tnm-tip", "data-tip": tip }, label, input);
  }

  // ------------------------------------------------------------------ render
  private paint(statusOverride?: string): void {
    this.shown = sortCandidates(
      filterCandidates(this.all, {
        isMined: this.cb.isMined,
        hideMined: this.hideMined,
        iPlus1Only: this.iPlus1Only,
        minCount: this.minCount,
        maxRank: this.maxRank,
        search: this.search,
      }),
      this.sort,
    );

    const nPicked = this.shown.reduce((n, c) => n + (this.picked.has(c.dict) ? 1 : 0), 0);
    this.countEl.textContent = `${nPicked} selected`;
    this.mineBtn.textContent = this.busy ? "Mining…" : nPicked ? `Mine ${nPicked} → Anki` : "Mine → Anki";
    this.mineBtn.toggleAttribute("disabled", this.busy || nPicked === 0);
    this.cancelBtn.style.display = this.busy ? "" : "none";
    for (const b of [this.allBtn, this.noneBtn]) b.toggleAttribute("disabled", this.busy);
    this.controls.classList.toggle("-disabled", this.busy);

    if (statusOverride) this.status.textContent = statusOverride;
    else if (!this.all.length) this.status.textContent = "No candidates — load a subtitle track first.";
    else {
      const hidden = this.all.length - this.shown.length;
      this.status.textContent =
        `${this.shown.length} candidate${this.shown.length === 1 ? "" : "s"}` +
        (hidden > 0 ? ` (${hidden} filtered out)` : "") +
        this.note;
    }

    clear(this.body);
    for (const c of this.shown.slice(0, this.cap)) this.body.append(this.row(c));

    if (this.shown.length > this.cap) {
      const more = el("button", { class: "tnm-curator__more" }, `Show ${Math.min(RENDER_CAP, this.shown.length - this.cap)} more (${this.shown.length - this.cap} hidden)`);
      more.addEventListener("click", () => {
        this.cap += RENDER_CAP;
        this.paint();
      });
      this.body.append(more);
    }
  }

  private row(c: Candidate): HTMLElement {
    const box = el("input", { type: "checkbox", class: "tnm-curator__box" }) as HTMLInputElement;
    box.checked = this.picked.has(c.dict);
    box.disabled = this.busy;
    box.addEventListener("change", () => {
      if (box.checked) this.picked.add(c.dict);
      else this.picked.delete(c.dict);
      this.paint();
    });

    // The reading a token carries is the SURFACE's, not the lemma's — for 勉強しています that's
    // べんきょうしています, which is nonsense printed next to the headword 勉強. So show a reading
    // only for a word that isn't conjugated, and otherwise show the form the line actually uses.
    // (The card's own ExpressionReading is looked up properly at mine time.)
    const sub = c.surface !== c.dict ? c.surface : c.reading !== c.dict ? c.reading : "";
    const word = el(
      "div",
      { class: "tnm-curator__word" },
      el("span", { class: "tnm-curator__lemma" }, c.dict),
      sub ? el("span", { class: "tnm-curator__reading" }, sub) : null,
    );

    const meta = el(
      "div",
      { class: "tnm-curator__meta" },
      el("span", { class: "tnm-curator__chip -freq" }, c.freqDisplay || "—"),
      c.count > 1 ? el("span", { class: "tnm-curator__chip" }, `×${c.count}`) : null,
      c.unknowns === 1 ? el("span", { class: "tnm-curator__chip -ip1" }, "i+1") : null,
      this.cb.isMined(c.dict) ? el("span", { class: "tnm-curator__chip -mined" }, "mined") : null,
    );

    // The example line with the target bolded. Built from the plain sentence rather than the
    // token list so an odd tokenization can't drop characters from what you're shown.
    const sentence = el("div", { class: "tnm-curator__sentence" });
    const at = c.sentence.indexOf(c.surface);
    if (at >= 0) {
      sentence.append(
        document.createTextNode(c.sentence.slice(0, at)),
        el("b", {}, c.surface),
        document.createTextNode(c.sentence.slice(at + c.surface.length)),
      );
    } else {
      sentence.textContent = c.sentence;
    }

    const play = el("button", { class: "tnm-btn -icon tnm-tip", "data-tip": "Jump to this line" }, icons.play()) as HTMLButtonElement;
    play.disabled = this.busy;
    play.addEventListener("click", (e) => {
      e.stopPropagation();
      this.cb.preview(c);
    });

    const row = el(
      "div",
      { class: "tnm-curator__row" },
      box,
      el("div", { class: "tnm-curator__main" }, el("div", { class: "tnm-curator__top" }, word, meta), sentence),
      play,
    );
    row.classList.toggle("-picked", box.checked);
    row.addEventListener("click", (e) => {
      if (this.busy) return;
      if (e.target === box || (e.target as HTMLElement).closest("button")) return;
      box.checked = !box.checked;
      box.dispatchEvent(new Event("change"));
    });
    return row;
  }
}
