// Window-message entry point for AI subtitles. The overlay app will call this, as will the
// e2e test (scripts/e2e-aisubs.mjs). Progress and results are posted back to the page as
// {source:"tnm-aisubs", kind:"status"|"cues"|"finished", …}. That is the integration seam:
// the app listens for "cues" and loads them as a subtitle track.

import type { Cue } from "../../common/types";
import { AiSubsDriver, type AiSubsProgress } from "./driver";

let driver: AiSubsDriver | null = null;
let latest: Cue[] = [];

export function currentAiCues(): Cue[] {
  return latest;
}

/**
 * Page-reachable commands are a TEMPORARY dev/test seam: any script on youtube.com can post a
 * window message, so they only work while `tnm:aisubsDevHook` is true in storage (the e2e test
 * sets it). The real UI must call the driver directly instead.
 */
export async function handleAiSubsCommand(d: { cmd?: string; lang?: string }): Promise<void> {
  const flag = (await chrome.storage.local.get("tnm:aisubsDevHook"))["tnm:aisubsDevHook"];
  if (flag !== true) {
    console.info(`[tnm-aisubs] "${d.cmd}" ignored: the dev hook is off (set chrome.storage.local "tnm:aisubsDevHook" to true)`);
    return;
  }
  if (d.cmd === "aiSubsStart") {
    driver?.stop();
    latest = [];
    const post = (m: Record<string, unknown>) => window.postMessage({ source: "tnm-aisubs", ...m }, "*");
    driver = new AiSubsDriver(d.lang || "ja", {
      onCues: (cues: Cue[], progress: AiSubsProgress) => {
        latest = cues;
        post({ kind: "cues", cues, progress });
      },
      onStatus: (text, level) => {
        console[level === "error" ? "warn" : "info"]("[tnm-aisubs]", text);
        post({ kind: "status", text, level });
      },
      onFinished: (cues) => post({ kind: "finished", count: cues.length }),
    });
    void driver.start();
  } else if (d.cmd === "aiSubsStop") {
    driver?.stop();
    driver = null;
  }
}
