// Offline test of the always-on fetch wrapper in the built youtube-audio.js (no YouTube needed).
// Loads the script into a local page with a fake #movie_player, then checks that every fetch
// shape passes through unchanged and that sabrInfo hands out only a same-video, non-ad snapshot.
// Run: node scripts/test-fetch-tee.mjs [distDir]
import { chromium } from "playwright";
import http from "node:http";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = resolve(root, process.argv[2] || "dist-aisubs");
const tap = readFileSync(resolve(distDir, "assets/youtube-audio.js"), "utf8");

let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "  ✅" : "  ❌"} ${name}${extra ? `  (${extra})` : ""}`);
  if (!cond) failures++;
};

// Echo server: returns method, query and body length, so we can see what actually went out.
const seen = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    seen.push({ method: req.method, url: req.url, len: body.length, first: body[0] });
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><div id=movie_player></div>");
      return;
    }
    res.writeHead(201, { "content-type": "application/json", "x-echo": "1" }).end(JSON.stringify({ method: req.method, len: body.length }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
const page = await browser.newPage();
await page.addInitScript(tap);
await page.goto(base + "/");
await page.evaluate(() => {
  const p = document.getElementById("movie_player");
  window.__vid = "VIDEO_A";
  p.getVideoData = () => ({ video_id: window.__vid });
  p.getPlayerResponse = () => ({
    videoDetails: { videoId: window.__prVid ?? window.__vid, lengthSeconds: "600" },
    streamingData: { serverAbrStreamingUrl: "https://x.googlevideo.com/videoplayback?sabr=1", adaptiveFormats: [{ itag: 249, mimeType: 'audio/webm; codecs="opus"' }] },
    playerConfig: {},
  });
  window.__sabrInfo = () => new Promise((res) => {
    const reqId = Math.random().toString(36).slice(2);
    const on = (e) => { if (e.data?.source === "tnm-audio" && e.data.kind === "sabrInfo" && e.data.reqId === reqId) { removeEventListener("message", on); const i = e.data.info; if (i?.request) i.request.body = Array.from(new Uint8Array(i.request.body)); res(i); } };
    addEventListener("message", on);
    postMessage({ source: "tnm-cmd", cmd: "sabrInfo", reqId }, "*");
  });
});

const sabrUrl = `${base}/videoplayback-echo?host=googlevideo.com/videoplayback&sabr=1`;
const r = await page.evaluate(async ({ base, sabrUrl }) => {
  const out = {};
  const desc = async (resp) => ({ status: resp.status, echo: resp.headers.get("x-echo"), json: await resp.json() });
  out.wrapped = window.fetch.toString().includes("[native code]") === false;
  out.str = await desc(await fetch(`${base}/plain`));
  out.url = await desc(await fetch(new URL(`${base}/plain2`)));
  out.req = await desc(await fetch(new Request(`${base}/plain3`, { method: "POST", body: "abc" })));
  out.noSnapYet = (await window.__sabrInfo()).request;
  // The player's real shape: POST, Uint8Array protobuf body, custom headers, credentials.
  const body = new Uint8Array([8, 1, 16, 2, 26, 3, 1, 2, 3]);
  out.sabr = await desc(await fetch(sabrUrl, { method: "POST", body, headers: { "content-type": "application/x-protobuf", "x-goog-test": "1" }, credentials: "include", mode: "cors" }));
  out.bodyIntact = body.length === 9 && body[0] === 8; // not detached / consumed
  out.info1 = await window.__sabrInfo();
  // A request sent while an ad is showing must not replace the video's snapshot.
  document.getElementById("movie_player").classList.add("ad-showing");
  await fetch(sabrUrl + "&ad=1", { method: "POST", body: new Uint8Array([9, 9]) });
  document.getElementById("movie_player").classList.remove("ad-showing");
  out.afterAd = (await window.__sabrInfo()).request;
  // After navigating to another video, the old snapshot must not be handed out.
  window.__vid = "VIDEO_B";
  out.afterNav = (await window.__sabrInfo()).request;
  // ArrayBuffer and DataView bodies are recorded too.
  await fetch(sabrUrl + "&ab=1", { method: "POST", body: new Uint8Array([7, 7, 7]).buffer });
  out.ab = (await window.__sabrInfo()).request;
  await fetch(sabrUrl + "&dv=1", { method: "POST", body: new DataView(new Uint8Array([5, 6]).buffer) });
  out.dv = (await window.__sabrInfo()).request;
  // Player response briefly lagging behind the player (SPA nav): mismatch → withheld.
  window.__prVid = "VIDEO_OLD";
  out.lag = (await window.__sabrInfo()).request;
  window.__prVid = undefined;
  // Request object carrying the body: read from a clone, original still sent.
  window.__vid = "VIDEO_C";
  const rq = await fetch(new Request(sabrUrl + "&rq=1", { method: "POST", body: new Uint8Array([1, 2, 3, 4]), headers: { "x-rq": "1" } }));
  out.rqStatus = (await rq.json()).len;
  await new Promise((r) => setTimeout(r, 50));
  out.rq = (await window.__sabrInfo()).request;
  // Blob body (async read).
  await fetch(sabrUrl + "&blob=1", { method: "POST", body: new Blob([new Uint8Array([4, 4, 4, 4, 4])]) });
  await new Promise((r) => setTimeout(r, 50));
  out.blob = (await window.__sabrInfo()).request;
  // XHR POST with custom header + credentials.
  out.xhr = await new Promise((res) => {
    const x = new XMLHttpRequest();
    x.open("POST", sabrUrl + "&xhr=1");
    x.setRequestHeader("X-Xhr", "yes");
    x.withCredentials = true;
    x.onload = () => res({ status: x.status, len: JSON.parse(x.responseText).len });
    x.onerror = () => res({ status: -1 });
    x.send(new Uint8Array([6, 6, 6, 6, 6, 6]));
  });
  out.xhrSnap = (await window.__sabrInfo()).request;
  // Plain XHR GET to a non-media URL is untouched; a media GET is only counted.
  out.xhrGet = await new Promise((res) => { const x = new XMLHttpRequest(); x.open("GET", base + "/plain4"); x.onload = () => res(x.status); x.send(); });
  await fetch(base + "/videoplayback-echo?host=googlevideo.com/videoplayback&itag=251&n=SECRET");
  out.diag = (await window.__sabrInfo()).diag;
  // A failing fetch still rejects as before.
  try { await fetch("http://127.0.0.1:1/nope"); out.reject = false; } catch { out.reject = true; }
  return out;
}, { base, sabrUrl });

const toLen = (req) => req && req.body.length;
check("fetch is wrapped", r.wrapped);
check("string GET passes through", r.str.status === 201 && r.str.echo === "1" && r.str.json.method === "GET");
check("URL object passes through", r.url.status === 201 && r.url.json.method === "GET");
check("Request object POST passes through with body", r.req.status === 201 && r.req.json.method === "POST" && r.req.json.len === 3);
check("no snapshot before any SABR request", r.noSnapYet === null);
check("SABR POST passes through with body", r.sabr.status === 201 && r.sabr.json.len === 9);
check("caller's body not consumed", r.bodyIntact);
const q = r.info1?.request;
check("sabrInfo returns the snapshot", !!q && q.url.endsWith("sabr=1") && toLen(q) === 9 && q.body[0] === 8);
check("snapshot stamped with video id", q?.videoId === "VIDEO_A");
check("snapshot keeps headers", q?.headers?.["x-goog-test"] === "1" && q?.headers?.["content-type"] === "application/x-protobuf");
check("snapshot keeps credentials and mode", q?.credentials === "include" && q?.mode === "cors", `${q?.credentials}/${q?.mode}`);
check("sabrInfo carries formats", r.info1?.formats?.[0]?.itag === 249 && r.info1?.videoId === "VIDEO_A");
check("ad-time request ignored", toLen(r.afterAd) === 9);
check("old video's snapshot withheld after navigation", r.afterNav === null);
check("ArrayBuffer body recorded", toLen(r.ab) === 3 && r.ab.videoId === "VIDEO_B");
check("DataView body recorded", toLen(r.dv) === 2);
check("withheld while player response lags", r.lag === null);
check("network errors still reject", r.reject);
check("Request-body POST passes through", r.rqStatus === 4);
check("Request body recorded via clone", toLen(r.rq) === 4 && r.rq.headers["x-rq"] === "1" && r.rq.videoId === "VIDEO_C");
check("Blob body recorded", toLen(r.blob) === 5);
check("XHR POST passes through", r.xhr.status === 201 && r.xhr.len === 6);
check("XHR POST recorded with headers and credentials", toLen(r.xhrSnap) === 6 && r.xhrSnap.headers["x-xhr"] === "yes" && r.xhrSnap.credentials === "include");
check("plain XHR GET untouched", r.xhrGet === 201);
const d = r.diag;
check("diag counts requests", d && d.fetchPost === 6 && d.xhrPost === 1 && d.fetchGet === 1 && d.adSkipped === 1, JSON.stringify(d && { fp: d.fetchPost, xp: d.xhrPost, fg: d.fetchGet, ad: d.adSkipped }));
check("diag sample GET hides n", d?.sampleGet?.includes("itag=251") && !d.sampleGet.includes("SECRET"), d?.sampleGet);
check("server got every request unaltered", seen.filter((s) => s.url.startsWith("/videoplayback-echo")).map((s) => s.len).join(",") === "9,2,3,2,4,5,6,0");

await browser.close();
server.close();
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
