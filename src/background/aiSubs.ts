// Background half of AI subtitles:
//   • aiSubsSpawn      — open small unfocused popup windows that play slices of a YouTube video at 16×
//                        (tab-muted) so their audio can be captured ahead of the playhead;
//   • aiSubsWorkerDone — a worker reached the end of its slice → close its window;
//   • aiSubsCancel     — close every window of a job;
//   • aiSubsTranscribe — send one MP3 chunk to the configured speech-to-text provider.
// Windows stay visible (bottom-right corner): Chrome pauses muted, script-started video in hidden
// or minimized windows.

import { testKey } from "../lib/stt/keyTest";
import { resetCooldowns, transcribe, SttError } from "../lib/stt/client";
import { loadStt, STT_KEY } from "../lib/stt/settings";

// A changed key/URL/model may fix whatever parked a service: try everything again right away.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && STT_KEY in changes) resetCooldowns();
});

type EndReason = "done" | "botcheck" | "failed" | "timeout" | "closed" | "cancelled" | "lost";

interface Job {
  requesterTab: number;
  /** slice index → window id */
  windows: Record<number, number>;
  /** worker tab ids (to spot a redirect to Google's bot-check page) */
  tabs: number[];
  /** epoch ms after which the job is cancelled as stuck */
  deadline: number;
  /** worst outcome seen so far, reported to the requester when the job ends */
  reason: EndReason;
  /** windows still being created — an empty `windows` doesn't mean "finished" yet */
  creating: boolean;
}

interface JobState {
  jobs: Record<string, Job>;
  /** recently ended jobs → why (so a status poll after the fact still gets an answer) */
  ended: Record<string, EndReason>;
}

const RANK: Record<EndReason, number> = { done: 0, closed: 1, failed: 2, timeout: 3, cancelled: 4, lost: 4, botcheck: 5 };
function worsen(j: Job, r: EndReason): void {
  if (RANK[r] > RANK[j.reason]) j.reason = r;
}

// Job state is persisted in storage.session: the service worker can be stopped while workers run
// (nothing guarantees an event every 30 s during a stall), and every listener below may wake a
// fresh instance that must still know which windows belong to which job.
const STATE_KEY = "tnm:aisubsJobs";
let state: JobState | null = null;
async function st(): Promise<JobState> {
  if (!state) {
    const got = (await chrome.storage.session.get(STATE_KEY))[STATE_KEY] as JobState | undefined;
    state = got ?? { jobs: {}, ended: {} };
  }
  return state;
}
function save(): void {
  if (state) void chrome.storage.session.set({ [STATE_KEY]: state });
}

const W = 260;
const H = 190;

type Msg =
  | { type: "aiSubsSpawn"; videoId: string; slices: { start: number; end: number }[]; screen?: { left: number; top: number; width: number; height: number } }
  | { type: "aiSubsWorkerDone"; job: string; idx: number; ok: boolean; error?: string; reached?: number }
  | { type: "aiSubsCancel"; job: string }
  | { type: "aiSubsJobStatus"; job: string }
  | { type: "aiSubsTranscribe"; audio: string; mime: string; filename: string; language: string }
  | { type: "aiSubsOpenSettings" }
  | { type: "aiSubsTestKey"; baseUrl: string; apiKey: string };

chrome.runtime.onMessage.addListener((msg: Msg, sender, sendResponse) => {
  switch (msg?.type) {
    case "aiSubsSpawn":
      spawn(msg, sender.tab?.id ?? -1, sender.tab?.windowId)
        .then((job) => sendResponse({ ok: true, job }))
        .catch((e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
      return true;
    case "aiSubsWorkerDone":
      void workerDone(msg, sender.tab?.windowId).then(() => sendResponse({ ok: true }));
      return true;
    case "aiSubsCancel":
      void cancel(msg.job, "cancelled", false).then(() => sendResponse({ ok: true }));
      return true;
    case "aiSubsJobStatus":
      // Polled by the watching tab every tick: keeps this worker alive while a job runs, and
      // replaces relying on the push notice alone.
      void jobStatus(msg.job).then(sendResponse);
      return true;
    case "aiSubsTranscribe":
      runTranscribe(msg)
        .then((r) => sendResponse(r))
        .catch((e) =>
          sendResponse({
            ok: false,
            error: String(e?.message ?? e),
            status: e instanceof SttError ? e.status : undefined,
            retryAfter: e instanceof SttError ? e.retryAfter : undefined,
          }),
        );
      return true;
    case "aiSubsOpenSettings":
      void chrome.tabs.create({ url: chrome.runtime.getURL("options.html#aisubs") }).then(() => sendResponse({ ok: true }));
      return true;
    case "aiSubsTestKey":
      void testKey(msg.baseUrl, msg.apiKey).then(sendResponse);
      return true;
    default:
      return false;
  }
});

async function spawn(msg: Extract<Msg, { type: "aiSubsSpawn" }>, requesterTab: number, requesterWindow?: number): Promise<string> {
  const s = await st();
  const job = Math.random().toString(36).slice(2, 10);
  // Anchor the workers to the bottom-right of the window that asked: it's guaranteed to be on a
  // real display (the page's `screen` can disagree with Chrome's display layout).
  let scr = msg.screen ?? { left: 0, top: 0, width: 1280, height: 720 };
  if (requesterWindow != null) {
    const w = await chrome.windows.get(requesterWindow).catch(() => null);
    if (w?.width && w.height) scr = { left: w.left ?? 0, top: w.top ?? 0, width: w.width, height: w.height };
  }
  const longest = Math.max(0, ...msg.slices.map((x) => x.end - x.start));
  // ~13× effective speed was measured; leave generous headroom for startup and stalls.
  const timeoutMs = Math.max(3 * 60_000, (longest / 8) * 1000 + 120_000);
  const entry: Job = { requesterTab, windows: {}, tabs: [], deadline: Date.now() + timeoutMs, reason: "done", creating: true };
  s.jobs[job] = entry;
  save();
  await Promise.all(
    msg.slices.map(async (sl, i) => {
      const url = `https://www.youtube.com/watch?v=${encodeURIComponent(msg.videoId)}&t=${Math.floor(sl.start)}s#tnm-audiodl=${job}.${i}.${Math.floor(sl.start)}.${Math.ceil(sl.end)}.0`;
      const base = { url, type: "popup" as const, focused: false, width: W, height: H };
      const win = await chrome.windows
        .create({
          ...base,
          left: Math.max(scr.left, scr.left + scr.width - (i + 1) * (W + 6)),
          top: Math.max(scr.top, scr.top + scr.height - H),
        })
        // Position refused ("bounds must be at least 50% within visible screen space") → let Chrome place it.
        .catch(() => chrome.windows.create(base))
        .catch(() => null);
      if (win?.id == null) return;
      entry.windows[i] = win.id;
      const tabId = win.tabs?.[0]?.id;
      if (tabId != null) {
        entry.tabs.push(tabId);
        await chrome.tabs.update(tabId, { muted: true }).catch(() => {});
      }
    }),
  );
  entry.creating = false;
  save();
  if (!Object.keys(entry.windows).length) {
    worsen(entry, "failed");
    await endJob(job, false);
    throw new Error("no capture window could be opened");
  }
  return job;
}

async function workerDone(msg: Extract<Msg, { type: "aiSubsWorkerDone" }>, senderWindow?: number): Promise<void> {
  const s = await st();
  const j = s.jobs[msg.job];
  if (!msg.ok) {
    console.warn(`[tnm-aisubs] worker ${msg.job}.${msg.idx} gave up: ${msg.error} (reached ${msg.reached}s)`);
    if (j) worsen(j, /bot/i.test(msg.error ?? "") ? "botcheck" : "failed");
  }
  const id = j?.windows[msg.idx] ?? senderWindow;
  if (id != null) void chrome.windows.remove(id).catch(() => {});
  if (!j) return;
  delete j.windows[msg.idx];
  if (!j.creating && !Object.keys(j.windows).length) await endJob(msg.job);
  else save();
}

/** Close every window of a job and (unless the requester asked) tell the requester why. */
async function cancel(job: string, reason: EndReason, notify = true): Promise<void> {
  const s = await st();
  const j = s.jobs[job];
  if (!j) return;
  worsen(j, reason);
  for (const id of Object.values(j.windows)) void chrome.windows.remove(id).catch(() => {});
  j.windows = {};
  await endJob(job, notify);
}

async function endJob(job: string, notify = true): Promise<void> {
  const s = await st();
  const j = s.jobs[job];
  if (!j) return;
  delete s.jobs[job];
  s.ended[job] = j.reason;
  const keys = Object.keys(s.ended);
  for (const k of keys.slice(0, Math.max(0, keys.length - 20))) delete s.ended[k];
  save();
  if (notify && j.requesterTab >= 0) {
    chrome.tabs.sendMessage(j.requesterTab, { type: "aiSubsJobEnded", job, reason: j.reason }).catch(() => {});
  }
}

async function jobStatus(job: string): Promise<{ alive: boolean; reason?: EndReason }> {
  const s = await st();
  const j = s.jobs[job];
  if (j) {
    if (Date.now() > j.deadline) {
      await cancel(job, "timeout", false);
      return { alive: false, reason: "timeout" };
    }
    return { alive: true };
  }
  return { alive: false, reason: s.ended[job] ?? "lost" };
}

// The watching tab went away → stop its capture windows.
chrome.tabs.onRemoved.addListener((tabId) => {
  void st().then(async (s) => {
    for (const [id, j] of Object.entries(s.jobs)) if (j.requesterTab === tabId) await cancel(id, "cancelled", false);
  });
});
// The user closed a worker window by hand → forget it. Only a job that actually owned the closed
// window can end here (another job may be empty only because it's still creating its windows).
chrome.windows.onRemoved.addListener((windowId) => {
  void st().then(async (s) => {
    for (const [id, j] of Object.entries(s.jobs)) {
      const idx = Object.keys(j.windows).find((k) => j.windows[Number(k)] === windowId);
      if (idx === undefined) continue;
      delete j.windows[Number(idx)];
      worsen(j, "closed");
      if (!j.creating && !Object.keys(j.windows).length) await endJob(id);
      else save();
    }
  });
});
// A worker got redirected off YouTube to Google's "unusual traffic" page: our content script
// can't run there, so watch the URL here and stop the whole job at once — more workers would
// only make the bot check stick longer.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!info.url || !/^https:\/\/(www\.)?google\.[a-z.]+\/sorry\//.test(info.url)) return;
  void st().then(async (s) => {
    for (const [id, j] of Object.entries(s.jobs)) if (j.tabs.includes(tabId)) await cancel(id, "botcheck");
  });
});

async function runTranscribe(msg: Extract<Msg, { type: "aiSubsTranscribe" }>) {
  const s = await loadStt();
  const bin = atob(msg.audio);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const r = await transcribe({ audio: new Blob([bytes], { type: msg.mime }), filename: msg.filename, language: msg.language, prompt: s.prompt }, s);
  return { ok: true as const, segments: r.segments, model: r.model, via: r.via };
}
