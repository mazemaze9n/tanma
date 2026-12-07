// Getting captured YouTube audio into the page origin's IndexedDB, as WebM clusters for `videoId`.
//   • StreamStore — one byte stream (init + clusters in order) → WebmSplitter → IndexedDB.
//     Used directly by the SABR downloader and per SourceBuffer by the tap receiver.
//   • TapReceiver — listens to the MAIN-world tap's "tnm-audio" messages (one stream per
//     SourceBuffer id) and feeds a StreamStore for each.

import { WebmSplitter } from "../../lib/webm";
import { putCluster, putInit } from "../../lib/stt/grabStore";

export interface TapStats {
  clusters: number;
  /** Highest cluster end seen, seconds (-1 = none yet). */
  maxEnd: number;
  lastClusterAt: number;
  ended: boolean;
  unsupported: string | null;
}

export function newStats(): TapStats {
  return { clusters: 0, maxEnd: -1, lastClusterAt: 0, ended: false, unsupported: null };
}

/** Serialises IndexedDB writes so `flush()` can wait for all of them. */
export class WriteQueue {
  private writes: Promise<unknown> = Promise.resolve();
  push(fn: () => Promise<unknown>): void {
    this.writes = this.writes.then(fn).catch((err) => console.warn("[tnm-aisubs] store failed:", err));
  }
  flush(): Promise<unknown> {
    return this.writes;
  }
}

export class StreamStore {
  private sp: WebmSplitter;

  constructor(
    videoId: string,
    readonly stats: TapStats,
    queue: WriteQueue,
    /** Drop clusters outside this window (seconds), e.g. a worker's slice. */
    keep: { start: number; end: number } = { start: 0, end: Infinity },
  ) {
    this.sp = new WebmSplitter(
      (init) => queue.push(() => putInit(videoId, init)),
      (c) => {
        const s = c.startMs / 1000;
        const en = c.endMs / 1000;
        if (en <= keep.start - 15 || s >= keep.end + 15) return;
        stats.clusters++;
        stats.maxEnd = Math.max(stats.maxEnd, en);
        stats.lastClusterAt = Date.now();
        queue.push(() => putCluster({ videoId, startMs: c.startMs, endMs: c.endMs, initKey: c.initKey, bytes: c.bytes }));
      },
    );
  }

  push(bytes: Uint8Array): void {
    this.sp.push(bytes);
  }
}

export class TapReceiver {
  private streams = new Map<number, StreamStore>();
  private queue = new WriteQueue();
  readonly stats: TapStats = newStats();
  private onMsg = (e: MessageEvent) => this.handle(e);

  constructor(
    private readonly videoId: string,
    private readonly keep: { start: number; end: number } = { start: 0, end: Infinity },
  ) {
    window.addEventListener("message", this.onMsg);
    // Tell the MAIN-world tap we're listening (it queues until then in worker windows).
    window.postMessage({ source: "tnm-cmd", cmd: "audioTapReady" }, "*");
  }

  dispose(): void {
    window.removeEventListener("message", this.onMsg);
    this.streams.clear();
  }

  /** Resolves once every queued IndexedDB write has landed. */
  flush(): Promise<unknown> {
    return this.queue.flush();
  }

  private handle(e: MessageEvent): void {
    if (e.source !== window) return;
    const d = e.data as { source?: string; sb?: number; mime?: string; bytes?: ArrayBuffer; ended?: boolean } | null;
    if (!d || d.source !== "tnm-audio") return;
    if (d.ended) {
      this.stats.ended = true;
      return;
    }
    if (typeof d.sb !== "number" || !(d.bytes instanceof ArrayBuffer)) return;
    if (!/webm/i.test(d.mime ?? "")) {
      this.stats.unsupported = d.mime ?? "unknown";
      return;
    }
    let s = this.streams.get(d.sb);
    if (!s) {
      s = new StreamStore(this.videoId, this.stats, this.queue, this.keep);
      this.streams.set(d.sb, s);
    }
    s.push(new Uint8Array(d.bytes));
  }
}

export function youtubeVideoId(href = location.href): string | null {
  try {
    const u = new URL(href);
    if (u.pathname === "/watch") return u.searchParams.get("v");
    const m = u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{6,})/);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}
