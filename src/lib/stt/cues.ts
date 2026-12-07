// Speech-to-text segments → subtitle cues. Pure (unit-tested in scripts/test-stt.mjs).

import type { Cue } from "../../common/types";

/** One segment of an OpenAI-style `verbose_json` transcription (times relative to the file). */
export interface SttSegment {
  start: number;
  end: number;
  text: string;
  no_speech_prob?: number;
  avg_logprob?: number;
  compression_ratio?: number;
}

export interface CueOptions {
  /** Seconds added to every segment (absolute time of the file's first sample). */
  offset: number;
  /** Keep only cues starting in [keepStart, keepEnd) — the chunk's owned window. */
  keepStart: number;
  keepEnd: number;
  /** Longest cue text before splitting. Japanese ≈ 40 chars per line looks right. */
  maxChars?: number;
}

/**
 * Whisper's well-known silence/outro hallucinations (YouTube-trained). Matched against the
 * whole segment after trimming punctuation, so real dialogue containing the words survives.
 */
const HALLUCINATIONS = [
  "ご視聴ありがとうございました",
  "ご視聴ありがとうございます",
  "チャンネル登録よろしくお願いします",
  "チャンネル登録お願いします",
  "おやすみなさい",
  "字幕視聴ありがとうございました",
  "最後までご視聴頂きありがとうございました",
  "最後までご視聴いただきありがとうございました",
  "Thank you for watching",
  "Thanks for watching",
  "Subtitles by the Amara.org community",
];

function normalise(s: string): string {
  return s.replace(/[\s。、！？!?.,…「」『』（）()・〜~\-]/g, "").toLowerCase();
}
const HALLU_SET = new Set(HALLUCINATIONS.map(normalise));

/** True if a segment is probably not real speech. */
export function isJunk(s: SttSegment): boolean {
  const text = s.text.trim();
  if (!text) return true;
  const norm = normalise(text);
  if (!norm) return true;
  if (HALLU_SET.has(norm)) return true;
  // Whisper's own confidence: likely silence it filled with text.
  if ((s.no_speech_prob ?? 0) > 0.6 && (s.avg_logprob ?? 0) < -1) return true;
  // Highly repetitive output (the "ああああ…" loop) compresses too well.
  if ((s.compression_ratio ?? 0) > 2.4) return true;
  return false;
}

/** Split long text at sentence ends, then commas, then hard-wrap. */
export function splitText(text: string, maxChars: number): string[] {
  const t = text.trim();
  if ([...t].length <= maxChars) return [t];
  const pieces: string[] = [];
  // Sentence-ish units, keeping their punctuation.
  const units = t.match(/[^。！？!?]+[。！？!?]*|[。！？!?]+/g) ?? [t];
  let cur = "";
  const flush = () => {
    if (cur.trim()) pieces.push(cur.trim());
    cur = "";
  };
  for (const u of units) {
    if ([...cur + u].length <= maxChars) {
      cur += u;
      continue;
    }
    flush();
    if ([...u].length <= maxChars) {
      cur = u;
      continue;
    }
    // A single over-long sentence: break at 、 or spaces, else hard-wrap.
    const sub = u.match(/[^、,，\s]+[、,，\s]*/g) ?? [u];
    for (const s of sub) {
      if ([...cur + s].length <= maxChars) {
        cur += s;
        continue;
      }
      flush();
      const chars = [...s];
      while (chars.length > maxChars) pieces.push(chars.splice(0, maxChars).join(""));
      cur = chars.join("");
    }
  }
  flush();
  return pieces.length ? pieces : [t];
}

/** Segments of one transcribed chunk → cues in absolute time, owned window only. */
export function segmentsToCues(segments: SttSegment[], o: CueOptions): Omit<Cue, "id">[] {
  const maxChars = o.maxChars ?? 40;
  const out: Omit<Cue, "id">[] = [];
  let prevText = "";
  for (const s of segments) {
    if (isJunk(s)) continue;
    const start = s.start + o.offset;
    const end = Math.max(start + 0.3, s.end + o.offset);
    if (start < o.keepStart || start >= o.keepEnd) continue;
    const text = s.text.trim();
    // Collapse an immediate exact repeat (another loop symptom) into the previous cue.
    if (normalise(text) === prevText && out.length) {
      out[out.length - 1].end = end;
      continue;
    }
    prevText = normalise(text);
    const parts = splitText(text, maxChars);
    const total = parts.reduce((n, p) => n + [...p].length, 0) || 1;
    let t = start;
    for (const p of parts) {
      const d = ((end - start) * [...p].length) / total;
      out.push({ start: t, end: t + d, text: p });
      t += d;
    }
  }
  return out;
}

/** Merge per-chunk cue lists into one ordered track with fresh ids. */
export function mergeCues(chunks: Omit<Cue, "id">[][]): Cue[] {
  const all = chunks.flat().sort((a, b) => a.start - b.start);
  return all.map((c, i) => ({ id: i, start: c.start, end: c.end, text: c.text }));
}
