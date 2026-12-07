// Player-scale dock (room-making): when the subtitle browser is open beside a wide player —
// real fullscreen, or a windowed "theater" player that fills the width — shrink the player so
// the panel sits beside it instead of covering it.

/** Width (px) the floating subtitle browser occupies on the right edge — matches
 *  `.TnmBrowser { width }` in overlay.css. In fullscreen we shrink the video
 *  by this much so the panel sits beside it instead of covering it. */
const BROWSER_DOCK_WIDTH = 340;

/** Common player-root classes — scaling the whole player (video + its controls)
 *  beats scaling the bare <video> (whose controls are siblings and wouldn't move). */
const PLAYER_ROOT_SEL =
  ".plyr,.art-video-player,.video-js,[data-vjs-player],.jwplayer,.html5-video-player,.shaka-video-container,.vjs-player";

export interface PlayerScaleDockHost {
  /** Our overlay's host element — never scale an ancestor of it. */
  readonly overlayHost: HTMLElement;
  /** Whether the subtitle browser is showing (enabled + open). */
  browserShowing(): boolean;
  /** Whether YouTube's own dock reshapes the page (it resizes the player instead). */
  youtubeCanDock(): boolean;
}

export class PlayerScaleDock {
  private fsScaledEl: HTMLElement | null = null;
  private fsPrevTransform = "";
  private fsPrevOrigin = "";
  private fsDockOn = false;
  private fsLeftDock = false; // true when the panel sits on the LEFT (fullscreen), false = right (theater/wide)

  constructor(private host: PlayerScaleDockHost) {}

  /** True while the player is scaled to make room for the panel. */
  get docked(): boolean {
    return this.fsDockOn;
  }

  /** Which element to scale: the whole player container when we can find one that does
   *  NOT contain our overlay host (so its controls shrink WITH the picture); otherwise
   *  the bare <video> (controls won't move — cosmetic fallback). */
  private scaleTarget(v: HTMLVideoElement): HTMLElement {
    const host = this.host.overlayHost;
    const known = v.closest(PLAYER_ROOT_SEL) as HTMLElement | null;
    if (known && known !== host && !known.contains(host)) return known;
    // Unknown player: walk up to the largest still-player-sized ancestor (controls add a
    // little height/width over the video) that doesn't enclose our UI. offsetW/H are
    // layout-only (transform-independent) so this is stable while we're scaling.
    let best: HTMLElement = v;
    for (let p = v.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      if (p.contains(host)) break;
      if (p.offsetHeight > v.offsetHeight * 1.4 || p.offsetWidth > v.offsetWidth * 1.4) break;
      best = p;
    }
    return best;
  }

  /** When the browser is open and a wide video would sit under the (right-docked) panel
   *  — in fullscreen OR a windowed "theater" player that fills the width — scale the
   *  player toward its left edge so its right edge lands at the panel's left edge.
   *  `getBoundingClientRect()` reflects the transform, so the overlay, toolbar and
   *  subtitles follow the shrunken video automatically. */
  update(v: HTMLVideoElement): void {
    const fsEl = (document.fullscreenElement ?? (document as any).webkitFullscreenElement ?? null) as HTMLElement | null;
    const inRealFullscreen = !!fsEl && (fsEl === v || fsEl.contains(v));
    const target = this.scaleTarget(v);

    // Geometry that ignores our own transform: offset* is layout-only (stable while scaling),
    // and the bounding-rect edge on the transform-origin side equals the unscaled edge — so
    // measuring it each frame gives no scale→measure→scale feedback.
    const rect = target.getBoundingClientRect();
    const unscaledWidth = target.offsetWidth || rect.width;
    const vw = window.innerWidth;
    const panelW = BROWSER_DOCK_WIDTH;
    const open = this.host.browserShowing();

    // In real fullscreen we dock the panel on the LEFT and scale the player toward its RIGHT edge,
    // so the player's own bottom-right controls/menus (settings, quality, speed) stay clear of the
    // panel instead of being covered by it. (Sites that fullscreen a nested player — miruro — report
    // real fullscreen inside that frame, where this runs.) A windowed "theater"/wide player keeps
    // the original right-dock (scale toward the left edge).
    const fsLike = inRealFullscreen;

    let shouldDock: boolean;
    let scale = 1;
    let origin: string;
    if (fsLike) {
      shouldDock = open;
      origin = "right center"; // .right is fixed under it → stable to measure
      scale = Math.max(0.3, Math.min(1, (rect.right - panelW) / unscaledWidth));
    } else {
      // Skip when YouTube's own dock reshapes the page (canDock) — it resizes the player instead.
      const left = rect.left; // fixed under transform-origin:left
      const panelLeft = vw - panelW;
      const wideEnough = unscaledWidth >= vw * 0.6; // the main player, not a small embed
      const underPanel = left + unscaledWidth > panelLeft + 2; // would be covered by the right panel
      shouldDock = open && wideEnough && underPanel && !this.host.youtubeCanDock();
      origin = "left center";
      scale = Math.max(0.3, Math.min(1, (panelLeft - left) / unscaledWidth));
    }
    const transition = shouldDock !== this.fsDockOn;

    if (shouldDock) {
      if (this.fsScaledEl !== target) {
        this.clear(); // restore any previously-scaled element first
        this.fsPrevTransform = target.style.transform;
        this.fsPrevOrigin = target.style.transformOrigin;
        this.fsScaledEl = target;
      }
      target.style.setProperty("transform-origin", origin, "important");
      target.style.setProperty("transform", `scale(${scale.toFixed(4)})`, "important");
      this.fsLeftDock = fsLike;
    } else if (this.fsScaledEl) {
      this.clear();
      this.fsLeftDock = false;
    }

    if (transition) {
      this.fsDockOn = shouldDock;
      const what = this.fsScaledEl === v ? "video" : this.fsScaledEl?.className?.toString().split(/\s+/)[0] || "player";
      console.info(`[tnm] player dock ${shouldDock ? "ON" : "off"} (${fsLike ? "fullscreen" : "theater/wide"}, scaled ${shouldDock ? what : "—"}, panel ${this.fsLeftDock ? "left" : "right"})`);
    }
  }

  /** The on-screen box the docked browser panel occupies — beside the scaled player, on the
   *  LEFT in fullscreen (clear of the player's menus) or the RIGHT for a windowed wide player. */
  panelRect(): DOMRect | null {
    if (!this.fsScaledEl) return null;
    const r = this.fsScaledEl.getBoundingClientRect();
    const x = this.fsLeftDock ? 0 : window.innerWidth - BROWSER_DOCK_WIDTH;
    return new DOMRect(x, r.top, BROWSER_DOCK_WIDTH, r.height);
  }

  /** Undo the player scale, restoring whatever inline transform was there. */
  clear(): void {
    const el = this.fsScaledEl;
    if (!el) return;
    this.fsScaledEl = null;
    if (this.fsPrevTransform) el.style.setProperty("transform", this.fsPrevTransform);
    else el.style.removeProperty("transform");
    if (this.fsPrevOrigin) el.style.setProperty("transform-origin", this.fsPrevOrigin);
    else el.style.removeProperty("transform-origin");
    this.fsPrevTransform = this.fsPrevOrigin = "";
  }
}
