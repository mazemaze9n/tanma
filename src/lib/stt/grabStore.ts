// Captured YouTube audio, shared between the 16× worker windows and the tab that asked for
// subtitles. Content scripts use the PAGE origin's IndexedDB, so every youtube.com tab — the
// workers included — sees the same database. Only tiny control messages go through the
// extension; the megabytes of audio never leave this origin's storage.

import type { WebmInit } from "../webm";

const DB = "tnm-aisubs";
const VERSION = 1;

export interface StoredCluster {
  videoId: string;
  /** ms, absolute */
  startMs: number;
  endMs: number;
  initKey: string;
  bytes: Uint8Array;
  savedAt: number;
}

export interface StoredInit {
  videoId: string;
  key: string;
  bytes: Uint8Array;
  timecodeScale: number;
}

let dbp: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const c = db.createObjectStore("clusters", { keyPath: ["videoId", "startMs"] });
      c.createIndex("savedAt", "savedAt");
      db.createObjectStore("inits", { keyPath: ["videoId", "key"] });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbp = null;
      reject(req.error);
    };
  });
  return dbp;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function putInit(videoId: string, init: WebmInit): Promise<void> {
  const db = await open();
  const tx = db.transaction("inits", "readwrite");
  tx.objectStore("inits").put({ videoId, key: init.key, bytes: init.bytes, timecodeScale: init.timecodeScale } satisfies StoredInit);
  await done(tx);
}

export async function putCluster(c: Omit<StoredCluster, "savedAt">): Promise<void> {
  const db = await open();
  const tx = db.transaction("clusters", "readwrite");
  tx.objectStore("clusters").put({ ...c, savedAt: Date.now() } satisfies StoredCluster);
  await done(tx);
}

/** Cluster times only (no bytes) — cheap enough to poll. */
export async function listClusters(videoId: string): Promise<{ startMs: number; endMs: number; initKey: string }[]> {
  const db = await open();
  const tx = db.transaction("clusters", "readonly");
  const range = IDBKeyRange.bound([videoId, -Infinity], [videoId, Infinity]);
  const out: { startMs: number; endMs: number; initKey: string }[] = [];
  await new Promise<void>((resolve, reject) => {
    const req = tx.objectStore("clusters").openCursor(range);
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return resolve();
      const v = cur.value as StoredCluster;
      out.push({ startMs: v.startMs, endMs: v.endMs, initKey: v.initKey });
      cur.continue();
    };
    req.onerror = () => reject(req.error);
  });
  return out;
}

export async function getClusters(videoId: string, startsMs: number[]): Promise<StoredCluster[]> {
  const db = await open();
  const tx = db.transaction("clusters", "readonly");
  const store = tx.objectStore("clusters");
  const got = await Promise.all(
    startsMs.map(
      (s) =>
        new Promise<StoredCluster | undefined>((resolve, reject) => {
          const req = store.get([videoId, s]);
          req.onsuccess = () => resolve(req.result as StoredCluster | undefined);
          req.onerror = () => reject(req.error);
        }),
    ),
  );
  return got.filter((c): c is StoredCluster => !!c);
}

export async function getInit(videoId: string, key: string): Promise<StoredInit | undefined> {
  const db = await open();
  const tx = db.transaction("inits", "readonly");
  return new Promise((resolve, reject) => {
    const req = tx.objectStore("inits").get([videoId, key]);
    req.onsuccess = () => resolve(req.result as StoredInit | undefined);
    req.onerror = () => reject(req.error);
  });
}

/** Delete one video's audio (after its subtitles are done). */
export async function clearVideo(videoId: string): Promise<void> {
  const db = await open();
  const tx = db.transaction(["clusters", "inits"], "readwrite");
  tx.objectStore("clusters").delete(IDBKeyRange.bound([videoId, -Infinity], [videoId, Infinity]));
  tx.objectStore("inits").delete(IDBKeyRange.bound([videoId, ""], [videoId, "￿"]));
  await done(tx);
}

/** Drop audio left behind by abandoned jobs (older than `maxAgeMs`). Inits are tiny; kept. */
export async function purgeOld(maxAgeMs = 6 * 60 * 60 * 1000): Promise<void> {
  const db = await open();
  const tx = db.transaction("clusters", "readwrite");
  tx.objectStore("clusters").index("savedAt").openCursor(IDBKeyRange.upperBound(Date.now() - maxAgeMs)).onsuccess = function () {
    const cur = this.result;
    if (!cur) return;
    cur.delete();
    cur.continue();
  };
  await done(tx);
}
