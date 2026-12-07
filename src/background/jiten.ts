// Jiten (jiten.moe) vocabulary sync. Pulls the user's SRS word list into the local known-words
// store — pull-only, so Jiten stays enrichment (see the design stance: it never becomes a
// dependency). Runs here in the background because api.jiten.moe has no CORS headers; extension
// host_permissions (<all_urls>) bypass that, a content script could not.
import { KnownWordsStore, loadSettings, saveJitenSync, loadWordsetMeta, saveWordsetMeta, saveWordsetDoc, deleteWordsetDoc, type WordsetMeta } from "../lib/storage";
import { parseExportWords } from "../lib/jiten-export";
import type { JitenSyncState, KnownStatus, WordsetProgress } from "../common/types";

const API = "https://api.jiten.moe/api";

async function api(path: string, key: string): Promise<Response> {
  return fetch(API + path, { headers: { "X-Api-Key": key } });
}

/** Human message for a failed call: auth problems named plainly, Jiten+ gating detected. */
async function describeError(res: Response): Promise<string> {
  let body = "";
  try { body = await res.text(); } catch { /* bodyless */ }
  if (res.status === 401) return "Invalid Jiten API key — check it on jiten.moe.";
  try {
    const j = JSON.parse(body);
    if (j?.jitenPlus === true || j?.error?.jitenPlus === true) return "This Jiten endpoint needs a Jiten+ subscription.";
  } catch { /* not json */ }
  return `Jiten API error ${res.status}${body ? `: ${body.slice(0, 160)}` : ""}`;
}

/** Fail with a clear message if no key is configured. */
async function keyFromSettings(): Promise<string> {
  const s = await loadSettings();
  if (!s.jitenApiKey) throw new Error("No Jiten API key set — add it on the Jiten tab of the dashboard.");
  return s.jitenApiKey;
}

export async function verifyKey(): Promise<{ valid: true }> {
  const key = await keyFromSettings();
  const res = await api("/api-key/info", key);
  if (!res.ok) throw new Error(await describeError(res));
  return { valid: true };
}

// Jiten is JMdict-based → the Japanese known-words store. Kept as a singleton so repeated syncs
// reuse the loaded map (and its storage.onChanged listener keeps it fresh across syncs).
let jaStore: KnownWordsStore | null = null;
async function store(): Promise<KnownWordsStore> {
  if (!jaStore) {
    jaStore = new KnownWordsStore("ja");
    await jaStore.load();
  }
  return jaStore;
}

export async function syncWords(): Promise<JitenSyncState> {
  const key = await keyFromSettings();
  const res = await api("/user/vocabulary/export-words", key);
  if (!res.ok) throw new Error(await describeError(res));
  const entries = parseExportWords(await res.text());
  await (await store()).setMany(entries);
  const state: JitenSyncState = { at: Date.now(), total: entries.size, known: 0, learning: 0, ignored: 0 };
  for (const st of entries.values()) {
    if (st === "KNOWN") state.known++;
    else if (st === "LEARNING") state.learning++;
    else state.ignored++;
  }
  await saveJitenSync(state);
  return state;
}

// ---------------------------------------------------------------------------
// Word sets. Blacklisted/Mastered word SETS (Names 349k, Places 213k…) are a separate Jiten
// layer — they never appear in export-words, and no bulk endpoint exposes them, so the only
// way in is paging /word-sets/{slug}/vocabulary (hard cap 100/page, ~69 KB of mostly-unused
// WordDto per page). A full first import is ~6k requests / ~10-30 min; per-set metadata in the
// index lets every later run skip unchanged sets (and resume after an interrupted crawl).
// ---------------------------------------------------------------------------

interface SubDto {
  setId: number;
  slug: string;
  name: string;
  /** WordSetState: 1 = Blacklisted, 2 = Mastered. */
  state: 1 | 2;
  wordCount: number;
  formCount: number;
}

interface WordDto {
  mainReading?: { text?: string };
}

const PAGE = 100;
/** Pages fetched in parallel per set. Sequential ≈ 1.2 s/page → hours; 6 keeps it ~15-30 min
 *  without hammering the server. */
const CONCURRENCY = 6;

/** Page one set to completion, deduping by text (rows are forms; the same text repeats). */
async function crawlSet(key: string, sub: SubDto, status: KnownStatus, onProgress: (p: WordsetProgress) => void): Promise<Record<string, KnownStatus>> {
  const first = await api(`/word-sets/${sub.slug}/vocabulary?offset=0&limit=${PAGE}`, key);
  if (!first.ok) throw new Error(await describeError(first));
  const head = (await first.json()) as { totalItems: number; pageSize: number; data: WordDto[] };
  const total = head.totalItems;
  const step = head.pageSize || PAGE;

  const words: Record<string, KnownStatus> = {};
  const seen = new Set<string>();
  const apply = (items: WordDto[]) => {
    for (const w of items) {
      const t = w.mainReading?.text;
      if (t && !seen.has(t)) {
        seen.add(t);
        words[t] = status;
      }
    }
  };
  let done = head.data.length;
  apply(head.data);
  onProgress({ slug: sub.slug, label: sub.name, done, total });

  const offsets: number[] = [];
  for (let off = step; off < total; off += step) offsets.push(off);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < offsets.length) {
      const off = offsets[next++];
      const res = await api(`/word-sets/${sub.slug}/vocabulary?offset=${off}&limit=${PAGE}`, key);
      if (!res.ok) throw new Error(await describeError(res));
      const j = (await res.json()) as { data: WordDto[] };
      apply(j.data);
      done += j.data.length;
      onProgress({ slug: sub.slug, label: sub.name, done, total });
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, offsets.length)) }, worker));
  return words;
}

/**
 * Import every subscribed word set. Sets whose state/wordCount/formCount match the stored index
 * are skipped; vanished sets have their docs deleted; each set persists on completion, so an
 * interrupted run loses at most the set in flight. `slugs` (e2e hook) restricts the crawl.
 */
export async function syncWordsets(slugs: string[] | undefined, onProgress: (p: WordsetProgress) => void): Promise<{ total: number }> {
  const key = await keyFromSettings();
  const res = await api("/word-sets/subscriptions", key);
  if (!res.ok) throw new Error(await describeError(res));
  const subs = (await res.json()) as SubDto[];

  const meta: WordsetMeta = (await loadWordsetMeta("ja")) ?? { at: Date.now(), sets: [] };
  const keep: WordsetMeta["sets"] = [];
  const unique = new Set<string>();
  for (const sub of subs) {
    const stored = meta.sets.find((m) => m.setId === sub.setId);
    if (slugs && !slugs.includes(sub.slug)) {
      if (stored) keep.push(stored);
      continue;
    }
    if (stored && stored.state === sub.state && stored.wordCount === sub.wordCount && stored.formCount === sub.formCount) {
      keep.push(stored); // unchanged since the last import — its doc is already on disk
      continue;
    }
    const status: KnownStatus = sub.state === 2 ? "KNOWN" : "IGNORED";
    const words = await crawlSet(key, sub, status, onProgress);
    await saveWordsetDoc("ja", sub.slug, { state: sub.state, words });
    keep.push({ setId: sub.setId, slug: sub.slug, state: sub.state, wordCount: sub.wordCount, formCount: sub.formCount });
    for (const w of Object.keys(words)) unique.add(w);
  }
  const keepIds = new Set(keep.map((k) => k.setId));
  for (const m of meta.sets) if (!keepIds.has(m.setId)) await deleteWordsetDoc("ja", m.slug);
  await saveWordsetMeta("ja", { at: Date.now(), sets: keep }); // index written LAST — stores reload on this change
  return { total: unique.size };
}