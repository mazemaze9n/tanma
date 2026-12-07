import type { LrclibHit, LrclibResponse } from "../../common/types";

/** Search LRCLIB (song lyrics) via the background. */
export async function lrclibApi(opts: { q?: string; trackName?: string; artistName?: string }): Promise<LrclibHit[]> {
  const res = (await chrome.runtime.sendMessage({ type: "lrclib", action: "search", ...opts })) as LrclibResponse;
  if (!res?.ok) throw new Error(res?.error ?? "LRCLIB request failed");
  return res.hits;
}
