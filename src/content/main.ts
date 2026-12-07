import { initFrameBus, setFrameHandler, isTopFrame, type FrameMsg } from "./frameBus";

// The content script runs in every frame (all_frames), so a site that hosts its <video> in a
// nested cross-origin iframe (miruro → …/embed → strm.cx) still gets the overlay. To keep the
// cost sane, only the TOP frame and any sub-frame that actually contains a <video> boot the
// full app; every other frame just installs the message listener (near-zero) so it isn't
// running the heavy overlay in every ad/tracker iframe.

initFrameBus();

let app: { onFrameMessage(m: FrameMsg, source: Window | null): void } | null = null;
setFrameHandler((msg, source) => app?.onFrameMessage(msg, source));

let booting = false;
async function bootApp(): Promise<void> {
  if (app || booting || (window as any).__tnmApp) return;
  booting = true;
  const { App } = await import("./app"); // lazy: video-less frames never load the heavy bundle
  const instance = new App();
  app = instance as unknown as { onFrameMessage(m: FrameMsg, source: Window | null): void };
  (window as any).__tnmApp = instance;
  await instance.start().catch((e: unknown) => console.error("[tnm] failed to start:", e));
}

// AI-subtitle capture window (opened by the background, plays a slice at 16×): it only
// stores audio — never boot the overlay app there.
const IS_AUDIO_WORKER = /(^|\.)youtube\.com$/.test(location.hostname) && location.hash.includes("tnm-audiodl=");

if (IS_AUDIO_WORKER) {
  void import("./aisubs/worker").then((m) => m.runWorker());
} else if (isTopFrame()) {
  bootApp();
  if (/(^|\.)youtube\.com$/.test(location.hostname)) {
    // AI subtitles entry point ({source:"tnm-cmd", cmd:"aiSubsStart"|"aiSubsStop"}); the driver
    // loads lazily on first use.
    window.addEventListener("message", (e) => {
      const d = e.data as { source?: string; cmd?: string } | null;
      if (e.source !== window || d?.source !== "tnm-cmd" || !d.cmd?.startsWith("aiSubs")) return;
      console.info(`[tnm-aisubs] command received: ${d.cmd}`);
      if (!chrome.runtime?.id) {
        console.warn("[tnm-aisubs] this tab is running an old copy of the extension (it was reloaded): reload the tab.");
        return;
      }
      import("./aisubs/commands")
        .then((m) => m.handleAiSubsCommand(e.data))
        .catch((err: unknown) => console.warn("[tnm-aisubs] command failed:", err, "— if the extension was just reloaded, reload this tab."));
    });
  }
} else if (document.querySelector("video")) {
  bootApp();
} else {
  // Sub-frame with no <video> yet: it may be the player frame before its element mounts.
  // Watch for one, then boot; give up after a while so idle ad/tracker frames don't keep an
  // observer around forever.
  const check = (): boolean => {
    if (document.querySelector("video")) {
      obs.disconnect();
      clearInterval(poll);
      bootApp();
      return true;
    }
    return false;
  };
  const obs = new MutationObserver(() => check());
  try {
    obs.observe(document.documentElement, { childList: true, subtree: true });
  } catch {
    /* documentElement not ready — the poll below still covers it */
  }
  let tries = 0;
  const poll = setInterval(() => {
    if (check() || ++tries > 40) {
      clearInterval(poll);
      obs.disconnect();
    }
  }, 500);
}
