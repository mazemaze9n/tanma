// Decode a re-assembled WebM/Opus chunk and re-encode it as 16 kHz mono MP3 for upload.
// Whisper resamples to 16 kHz mono on the server anyway, so this loses nothing it would use, and
// 5 minutes at 48 kbps is ~1.8 MB instead of ~4.5 MB of Opus or ~10 MB of WAV.

import { Mp3Encoder } from "@breezystack/lamejs";

export const STT_RATE = 16000;

/** Decode to mono Float32 at 16 kHz (decodeAudioData resamples to the context's rate). */
export async function decodeMono16k(file: Uint8Array): Promise<Float32Array> {
  const Ctx = window.OfflineAudioContext;
  const buf = file.slice().buffer; // decodeAudioData detaches its input
  const audio = await new Ctx(1, 1, STT_RATE).decodeAudioData(buf);
  const n = audio.length;
  const out = new Float32Array(n);
  const ch = audio.numberOfChannels;
  for (let c = 0; c < ch; c++) {
    const d = audio.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i] / ch;
  }
  return out;
}

export function encodeMp3(pcm: Float32Array, kbps = 48): Uint8Array {
  const enc = new Mp3Encoder(1, STT_RATE, kbps);
  const BLOCK = 1152;
  const parts: Uint8Array[] = [];
  const tmp = new Int16Array(BLOCK);
  for (let i = 0; i < pcm.length; i += BLOCK) {
    const len = Math.min(BLOCK, pcm.length - i);
    for (let j = 0; j < len; j++) {
      const s = Math.max(-1, Math.min(1, pcm[i + j]));
      tmp[j] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    const chunk = enc.encodeBuffer(len === BLOCK ? tmp : tmp.subarray(0, len));
    if (chunk.length) parts.push(chunk);
  }
  const tail = enc.flush();
  if (tail.length) parts.push(tail);
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
  return btoa(s);
}
