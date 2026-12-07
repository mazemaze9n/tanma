// Commands the content script posts to the MAIN-world YouTube inject (src/inject/youtube.ts).
// The inject itself stays a self-contained IIFE, so it doesn't import this — keep the two in step.

/** A command posted with `source: "tnm-cmd"`. Harmless off YouTube (nothing listens there). */
export type TnmYtCommand =
  /** Re-post the buffered caption tracks + cue bodies. */
  | { cmd: "replay" }
  /** Fetch a caption track's baseUrl directly (optionally auto-translated). */
  | { cmd: "fetchTrack"; baseUrl: string; translateTo: string }
  /** Turn on YouTube's captions for `lang` (optionally auto-translated) so its own request fires. */
  | { cmd: "enableCaptions"; lang: string; translateTo: string };

export function postYtCommand(command: TnmYtCommand): void {
  window.postMessage({ source: "tnm-cmd", ...command }, "*");
}
