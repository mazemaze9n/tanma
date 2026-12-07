// Worker-window side of AI subtitles. The background opens a small popup at
//   https://www.youtube.com/watch?v=ID&t=STARTs#tnm-audiodl=JOB.IDX.START.END.RESTARTS
// The MAIN-world tap (src/inject/youtube-audio.ts) plays it at 16×. This script stores the audio
// clusters, then reports done once the captured audio passes END. Stop on CAPTURED time, not on
// currentTime: the player buffers well ahead of the playhead.

import { TapReceiver, youtubeVideoId } from "./tapReceiver";

const STALL_MS = 25_000;
const GRACE_MS = 30_000;
const MAX_RESTARTS = 3;

export function parseWorkerHash(hash: string): { job: string; idx: number; start: number; end: number; restarts: number } | null {
  const m = hash.match(/tnm-audiodl=([\w-]+)\.(\d+)\.(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { job: m[1], idx: Number(m[2]), start: Number(m[3]), end: Number(m[4]), restarts: Number(m[5]) };
}

export function runWorker(): void {
  const spec = parseWorkerHash(location.hash);
  const videoId = youtubeVideoId();
  if (!spec || !videoId) return;
  const tap = new TapReceiver(videoId, { start: spec.start, end: spec.end });
  const bootAt = Date.now();
  let finished = false;

  const finish = async (ok: boolean, error?: string) => {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    window.postMessage({ source: "tnm-cmd", cmd: "audioWorkerStop" }, "*");
    await tap.flush();
    chrome.runtime.sendMessage({ type: "aiSubsWorkerDone", job: spec.job, idx: spec.idx, ok, error, reached: tap.stats.maxEnd }).catch(() => {});
  };

  const timer = window.setInterval(() => {
    const s = tap.stats;
    if (s.unsupported) return void finish(false, `unsupported audio format ${s.unsupported}`);
    if (s.maxEnd >= spec.end + 1 || s.ended) return void finish(true);
    if (/Sign in to confirm you.re not a bot|unusual traffic/i.test(document.body?.innerText ?? "")) {
      return void finish(false, "YouTube asked for a bot check");
    }
    const quietFor = Date.now() - (s.lastClusterAt || bootAt);
    if (Date.now() - bootAt > GRACE_MS && quietFor > STALL_MS) {
      if (spec.restarts >= MAX_RESTARTS) return void finish(false, "worker stalled");
      // Reload this window from where the captured audio got to.
      const resume = Math.max(spec.start, Math.floor(s.maxEnd) - 5);
      const u = new URL(location.href);
      u.searchParams.set("t", `${resume}s`);
      u.hash = `tnm-audiodl=${spec.job}.${spec.idx}.${spec.start}.${spec.end}.${spec.restarts + 1}`;
      finished = true;
      clearInterval(timer);
      void tap.flush().then(() => location.replace(u.toString()));
    }
  }, 1000);
}
