// MAIN-world audio tap for YouTube (AI subtitles). Runs at document_start so it wraps
// MediaSource before the player creates its SourceBuffers.
//
// It forwards a COPY of every byte YouTube's player appends to its audio SourceBuffer, in order, to
// the content script ("tnm-audio" messages). YouTube streams over SABR, but that protocol is decoded
// before appendBuffer(), so the bytes here are plain WebM/Opus. No request is replayed or forged.
//
// The audio tap stays inert unless armed. When not armed it keeps only each audio buffer's tiny init
// segment (a few hundred bytes), so a tab can be armed later and still produce decodable audio.
// One part is always on: a pass-through wrapper on window.fetch that keeps a reference to the
// player's latest SABR request (see "SABR request snapshot" below). It never alters a request.
//   • Worker windows (URL hash `#tnm-audiodl=…`) are armed from the start. They also drive their own
//     playback: tab-muted, 16× speed, lowest video quality, ads skipped.
//   • A normal tab is armed by the content script: {source:"tnm-cmd", cmd:"audioTap", on:true}.
//
// MUST stay free of imports: it is a classic content script, not a module.

(function () {
  const w = window as unknown as { __tnmAudioTap?: boolean };
  if (w.__tnmAudioTap) return;
  w.__tnmAudioTap = true;

  const SRC = "tnm-audio";
  const isWorker = location.hash.includes("tnm-audiodl=");
  let armed = isWorker;

  interface Tapped {
    id: number;
    mime: string;
    init: Uint8Array | null;
    ad: boolean;
    /** Did the stream's init reach the content script since arming? */
    sentInit: boolean;
  }
  const meta = new WeakMap<SourceBuffer, Tapped>();
  const live: Tapped[] = [];
  let nextId = 1;

  const adShowing = (): boolean => !!document.querySelector("#movie_player.ad-showing, .html5-video-player.ad-showing");

  // The content script attaches at document_idle, but the player appends its init segment and
  // first clusters long before that. Worker windows therefore QUEUE everything until the
  // receiver announces itself ({cmd:"audioTapReady"}), then flush, so slices start without holes.
  let receiverReady = !isWorker;
  const queue: { sb: number; mime: string; bytes: ArrayBuffer }[] = [];
  let queued = 0;
  const QUEUE_MAX = 48 * 1024 * 1024;

  function send(m: { sb: number; mime: string; bytes: ArrayBuffer }): void {
    // Structured-clone a COPY, never transfer: the page's own message listeners can read a
    // transferred message first and leave the content script a detached, empty buffer.
    window.postMessage({ source: SRC, ...m }, "*");
  }

  function post(t: Tapped, bytes: Uint8Array): void {
    const m = { sb: t.id, mime: t.mime, bytes: bytes.slice().buffer };
    if (receiverReady) return send(m);
    if (queued + m.bytes.byteLength > QUEUE_MAX) return;
    queue.push(m);
    queued += m.bytes.byteLength;
  }

  const isInit = (u: Uint8Array) => u.length > 4 && u[0] === 0x1a && u[1] === 0x45 && u[2] === 0xdf && u[3] === 0xa3;

  const origAdd = MediaSource.prototype.addSourceBuffer;
  MediaSource.prototype.addSourceBuffer = function (this: MediaSource, mime: string) {
    const sb = origAdd.call(this, mime);
    if (/^audio\//i.test(mime)) {
      const t: Tapped = { id: nextId++, mime, init: null, ad: adShowing(), sentInit: false };
      meta.set(sb, t);
      live.push(t);
      if (live.length > 8) live.shift();
    }
    return sb;
  };

  const origAppend = SourceBuffer.prototype.appendBuffer;
  SourceBuffer.prototype.appendBuffer = function (this: SourceBuffer, data: BufferSource) {
    const t = meta.get(this);
    if (t) {
      try {
        const u8 =
          data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array((data as ArrayBufferView).buffer, (data as ArrayBufferView).byteOffset, (data as ArrayBufferView).byteLength);
        if (adShowing()) t.ad = true; // an ad's buffer: never forward any of it
        if (isInit(u8)) {
          t.init = u8.slice(0, Math.min(u8.length, 64 * 1024));
          t.sentInit = false;
        }
        if (armed && !t.ad) {
          if (!t.sentInit && t.init && !isInit(u8)) post(t, t.init);
          t.sentInit = true;
          post(t, u8);
        }
      } catch {
        /* never break playback */
      }
    }
    return origAppend.call(this, data);
  };

  // ------------------------------------------------------------ SABR request snapshot
  // The player streams over SABR: POST googlevideo.com/videoplayback?…&sabr=1 with a protobuf body
  // that carries its client info, ustreamer config and proof-of-origin token, sent to a URL whose
  // `n` parameter it has already transformed. We keep a reference to the latest such request (a
  // few KB, nothing is re-sent here) so the content script can open its own audio-only SABR stream
  // with the same credentials instead of playing the video. Snapshot is handed out on request.
  // Each snapshot is stamped with the video the player was on when it was sent, and requests made
  // while an ad is showing are ignored: they belong to the ad's stream, not the video's.
  interface SabrSnap {
    url: string;
    body: Uint8Array;
    headers: Record<string, string>;
    credentials: RequestCredentials | null;
    mode: RequestMode | null;
    videoId: string | null;
    at: number;
  }
  let lastSabr: SabrSnap | null = null;
  // What the tee has seen, so a failed direct download can say WHY (handed out with sabrInfo).
  const diag = {
    fetchPost: 0,
    fetchGet: 0,
    xhrPost: 0,
    xhrGet: 0,
    adSkipped: 0,
    unreadable: 0,
    bodyTypes: {} as Record<string, number>,
    recorded: 0,
    noVideoId: 0,
    lastSnapVideo: null as string | null,
    sampleGet: null as string | null,
    fetchReplaced: false,
  };
  const playerEl = () => document.getElementById("movie_player") as (HTMLElement & { getPlayerResponse?: () => any; getVideoData?: () => any }) | null;
  const isMedia = (url: string) => url.includes("googlevideo.com/videoplayback");
  const typeName = (b: unknown) => (b == null ? "none" : Object.prototype.toString.call(b).slice(8, -1));

  /** Video the player is on right now (stamped at send time, before any async body read). */
  function currentVideo(): string | null {
    try {
      const v = playerEl()?.getVideoData?.()?.video_id;
      if (v) return v;
    } catch {
      /* not ready */
    }
    return location.pathname === "/watch" ? new URLSearchParams(location.search).get("v") : null;
  }

  function toU8(b: unknown): Uint8Array | null {
    if (b instanceof Uint8Array) return b;
    if (b instanceof ArrayBuffer) return new Uint8Array(b);
    if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    return null;
  }

  /**
   * Record a media POST. `body` may be bytes now, or a promise of bytes (Blob / Request bodies);
   * either way the video and ad state are taken at SEND time.
   */
  function record(
    url: string,
    body: Uint8Array | Promise<ArrayBuffer | null> | null,
    bodyType: string,
    headers: Record<string, string>,
    credentials: RequestCredentials | null,
    mode: RequestMode | null,
  ) {
    diag.bodyTypes[bodyType] = (diag.bodyTypes[bodyType] ?? 0) + 1;
    if (playerEl()?.classList.contains("ad-showing")) {
      diag.adSkipped++;
      return;
    }
    const videoId = currentVideo();
    const at = Date.now();
    const keep = (u8: Uint8Array | null) => {
      if (!u8 || !u8.byteLength) {
        diag.unreadable++;
        return;
      }
      if (!videoId) diag.noVideoId++;
      if (lastSabr && lastSabr.at > at) return; // a newer request already landed
      lastSabr = { url, body: u8.slice(), headers, credentials, mode, videoId, at };
      diag.recorded++;
      diag.lastSnapVideo = videoId;
    };
    if (body instanceof Promise) body.then((ab) => keep(ab ? new Uint8Array(ab) : null), () => keep(null));
    else keep(body);
  }

  const origFetch = window.fetch;
  const wrappedFetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    try {
      const req = typeof Request !== "undefined" && input instanceof Request ? input : null;
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : req?.url ?? "";
      if (isMedia(url)) {
        const method = (init?.method ?? req?.method ?? "GET").toUpperCase();
        if (method !== "POST") {
          diag.fetchGet++;
          diag.sampleGet ??= url.replace(/([?&](?:n|sig|lsig|pot|ip|ei)=)[^&]*/g, "$1…").slice(0, 400);
        } else {
          diag.fetchPost++;
          const headers: Record<string, string> = {};
          new Headers(init?.headers ?? req?.headers ?? undefined).forEach((v, k) => (headers[k] = v));
          const credentials = init?.credentials ?? req?.credentials ?? null;
          const mode = init?.mode ?? req?.mode ?? null;
          const b: unknown = init?.body;
          if (b !== undefined && b !== null) {
            const u8 = toU8(b);
            const later = !u8 && b instanceof Blob ? b.arrayBuffer() : null;
            record(url, u8 ?? later, typeName(b), headers, credentials, mode);
          } else if (req && req.body) {
            // Body lives in the Request: read a clone, so the original still goes out untouched.
            record(url, req.clone().arrayBuffer(), "Request", headers, credentials, mode);
          } else record(url, null, "none", headers, credentials, mode);
        }
      }
    } catch {
      /* never break the player */
    }
    return origFetch.call(this, input as RequestInfo, init);
  } as typeof window.fetch;
  window.fetch = wrappedFetch;

  // Some player builds use XMLHttpRequest for media instead of fetch.
  const xhrInfo = new WeakMap<XMLHttpRequest, { method: string; url: string; headers: Record<string, string> }>();
  const XP = XMLHttpRequest.prototype;
  const origOpen = XP.open;
  const origSetHeader = XP.setRequestHeader;
  const origSend = XP.send;
  XP.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    try {
      const u = String(url);
      if (isMedia(u)) xhrInfo.set(this, { method: String(method).toUpperCase(), url: new URL(u, location.href).href, headers: {} });
      else xhrInfo.delete(this);
    } catch {
      /* never break the player */
    }
    return (origOpen as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XP.open;
  XP.setRequestHeader = function (this: XMLHttpRequest, name: string, value: string) {
    try {
      const i = xhrInfo.get(this);
      if (i) i.headers[name.toLowerCase()] = value;
    } catch {
      /* never break the player */
    }
    return origSetHeader.call(this, name, value);
  };
  XP.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    try {
      const i = xhrInfo.get(this);
      if (i) {
        if (i.method !== "POST") {
          diag.xhrGet++;
          diag.sampleGet ??= i.url.replace(/([?&](?:n|sig|lsig|pot|ip|ei)=)[^&]*/g, "$1…").slice(0, 400);
        } else {
          diag.xhrPost++;
          const u8 = toU8(body);
          const later = !u8 && body instanceof Blob ? body.arrayBuffer() : null;
          record(i.url, u8 ?? later, typeName(body), i.headers, this.withCredentials ? "include" : "same-origin", "cors");
        }
      }
    } catch {
      /* never break the player */
    }
    return origSend.call(this, body);
  };

  function sabrInfo(): Record<string, unknown> | null {
    const player = playerEl();
    let pr: any = null;
    try {
      pr = player?.getPlayerResponse?.() ?? null;
    } catch {
      /* not ready */
    }
    const w2 = window as unknown as { ytInitialPlayerResponse?: any; ytcfg?: { get?: (k: string) => unknown } };
    if (!pr?.streamingData) pr = w2.ytInitialPlayerResponse ?? pr;
    diag.fetchReplaced = window.fetch !== wrappedFetch;
    const d = JSON.parse(JSON.stringify(diag));
    if (!pr?.streamingData) return { videoId: null, lengthSeconds: 0, formats: [], request: null, diag: d };
    const sd = pr.streamingData;
    // Plain-data copies only (structured clone).
    const formats = (sd.adaptiveFormats ?? []).map((f: any) => JSON.parse(JSON.stringify(f)));
    const videoId: string | null = pr.videoDetails?.videoId ?? null;
    // Hand out the request only if it is known to belong to this same video.
    const snap = lastSabr && lastSabr.videoId && lastSabr.videoId === videoId ? lastSabr : null;
    return {
      videoId,
      lengthSeconds: Number(pr.videoDetails?.lengthSeconds) || 0,
      serverAbrStreamingUrl: sd.serverAbrStreamingUrl ?? null,
      ustreamerConfig: pr.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig?.videoPlaybackUstreamerConfig ?? null,
      formats,
      clientVersion: (w2.ytcfg?.get?.("INNERTUBE_CLIENT_VERSION") as string) ?? null,
      request: snap
        ? { url: snap.url, body: snap.body.slice().buffer, headers: snap.headers, credentials: snap.credentials, mode: snap.mode, videoId: snap.videoId, at: snap.at }
        : null,
      diag: d,
    };
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window) return;
    const d = e.data as { source?: string; cmd?: string; on?: boolean; reqId?: string } | null;
    if (!d || d.source !== "tnm-cmd") return;
    if (d.cmd === "sabrInfo") {
      window.postMessage({ source: SRC, kind: "sabrInfo", reqId: d.reqId, info: sabrInfo() }, "*");
      return;
    }
    if (d.cmd === "audioTap") {
      armed = !!d.on;
      if (armed) for (const t of live) t.sentInit = false; // re-send inits on the next append
    } else if (d.cmd === "audioTapReady") {
      if (!receiverReady) {
        receiverReady = true;
        for (const m of queue.splice(0)) send(m);
        queued = 0;
      }
    } else if (d.cmd === "audioWorkerStop") {
      stopWorker();
    }
  });

  // ------------------------------------------------------------ worker playback driver
  let kickTimer = 0;
  let qualitySet = false;
  let triedUnmuted = false;

  function video(): HTMLVideoElement | null {
    return document.querySelector("#movie_player video, video.html5-main-video, video");
  }

  function kick(): void {
    const v = video();
    if (!v) return;
    const player = document.getElementById("movie_player") as
      | (HTMLElement & { setPlaybackQualityRange?: (a: string, b: string) => void; setPlaybackQuality?: (q: string) => void })
      | null;
    if (!qualitySet && player) {
      try {
        player.setPlaybackQualityRange?.("tiny", "tiny");
        player.setPlaybackQuality?.("tiny");
        qualitySet = true;
      } catch {
        /* older player */
      }
    }
    for (const b of document.querySelectorAll<HTMLElement>(".ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern")) b.click();
    if (v.playbackRate !== 16) {
      try {
        v.playbackRate = 16;
      } catch {
        /* some builds clamp */
      }
    }
    if (v.paused && !v.ended) {
      // The tab itself is muted by the extension. An UNMUTED element in a muted tab still counts
      // as audible, so Chrome doesn't pause it the way it pauses muted autoplay in background
      // windows. If unmuted autoplay is refused, fall back to a muted element.
      if (!triedUnmuted) {
        triedUnmuted = true;
        v.muted = false;
        v.play().catch(() => {
          v.muted = true;
          v.play().catch(() => {});
        });
      } else {
        v.play().catch(() => {
          v.muted = true;
          v.play().catch(() => {});
        });
      }
    }
  }

  function stopWorker(): void {
    window.clearInterval(kickTimer);
    kickTimer = 0;
    armed = false;
    try {
      video()?.pause();
    } catch {
      /* gone */
    }
  }

  if (isWorker) {
    kickTimer = window.setInterval(kick, 400);
    // Don't let YouTube autoplay the next video into our capture.
    document.addEventListener(
      "ended",
      (e) => {
        if (e.target instanceof HTMLVideoElement) {
          window.postMessage({ source: SRC, ended: true }, "*");
          stopWorker();
        }
      },
      true,
    );
  }
})();
