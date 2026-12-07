// Unit tests for lib/bulkMine — whole-episode candidate extraction, filtering and ranking.
// Run: node scripts/test-bulkmine.mjs
import * as esbuild from "esbuild";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(tmpdir(), "tnm-bulk-"));
const load = async (src, out) => {
  const { code } = await esbuild.transform(await readFile(resolve(root, src), "utf8"), { loader: "ts", format: "esm" });
  await writeFile(join(dir, out), code);
  return import(pathToFileURL(join(dir, out)).href);
};
const B = await load("src/lib/bulkMine.ts", "bulkMine.mjs");

let failures = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? "  ✅" : "  ❌"} ${name}`);
  if (!ok) {
    console.log("     got :", JSON.stringify(got));
    console.log("     want:", JSON.stringify(want));
    failures++;
  }
};
const ok = (name, cond) => {
  console.log(`${cond ? "  ✅" : "  ❌"} ${name}`);
  if (!cond) failures++;
};

// --- helpers -------------------------------------------------------------------------------
const tok = (surface, pos = "noun", dict = surface, reading = surface) => ({ surface, reading, dict, pos, isWord: true });
const punct = (s) => ({ surface: s, reading: s, dict: s, pos: "symbol", isWord: false });
let cueId = 0;
const cue = (tokens, id = cueId++) => ({
  cue: { id, start: id, end: id + 1, text: tokens.map((t) => t.surface).join("") },
  tokens,
});
const none = () => false;
const names = (cs) => cs.map((c) => c.dict);

console.log("\nisMineable");
{
  ok("plain noun passes", B.isMineable(tok("猫"), true));
  ok("particle excluded by default", !B.isMineable(tok("は", "particle"), true));
  ok("auxiliary excluded", !B.isMineable(tok("です", "auxiliary"), true));
  ok("particle kept when grammar allowed", B.isMineable(tok("は", "particle"), false));
  ok("punctuation rejected (isWord false)", !B.isMineable(punct("。"), true));
  ok("bare latin rejected", !B.isMineable(tok("hello"), true));
  ok("bare digits rejected", !B.isMineable(tok("123"), true));
  ok("katakana passes", B.isMineable(tok("ペン"), true));
  ok("empty dict rejected", !B.isMineable({ ...tok("猫"), dict: "" }, true));
}

console.log("\ncollectCandidates — aggregation");
{
  cueId = 0;
  const cues = [
    cue([tok("猫"), tok("が", "particle"), tok("好き", "na-adjective")]),
    cue([tok("猫"), tok("は", "particle"), tok("寝る", "verb")]),
  ];
  const c = B.collectCandidates(cues, { isKnown: none });
  eq("one entry per base form", names(c).sort(), ["好き", "寝る", "猫"]);
  eq("occurrences counted across cues", c.find((x) => x.dict === "猫").count, 2);
  eq("single occurrence counts 1", c.find((x) => x.dict === "寝る").count, 1);
  ok("grammar excluded", !names(c).includes("が"));
}

console.log("\ncollectCandidates — known words");
{
  cueId = 0;
  const cues = [cue([tok("猫"), tok("が", "particle"), tok("好き", "na-adjective")])];
  const c = B.collectCandidates(cues, { isKnown: (d) => d === "猫" });
  eq("known word is not a candidate", names(c), ["好き"]);
  eq("…and is not counted as unknown", c[0].unknowns, 1);
}

console.log("\ncollectCandidates — i+1 example picking");
{
  cueId = 0;
  // 難語 appears twice: once in a line full of unknowns, once as the only unknown.
  const hard = [tok("難語"), tok("と", "particle"), tok("生語"), tok("や", "particle"), tok("奇語")];
  const easy = [tok("難語"), tok("が", "particle"), tok("知語")];
  const cues = [cue(hard), cue([...easy])];
  const c = B.collectCandidates(cues, { isKnown: (d) => d === "知語" });
  const t = c.find((x) => x.dict === "難語");
  eq("picks the cue with fewest unknowns", t.cueId, 1);
  eq("…and reports it as i+1", t.unknowns, 1);
  eq("sentence comes from that cue", t.sentence, "難語が知語");
  eq("index points at the word in that cue", t.index, 0);

  const other = c.find((x) => x.dict === "生語");
  eq("a word only in the hard line keeps it", other.cueId, 0);
  eq("…with the real unknown count", other.unknowns, 3);
}

console.log("\ncollectCandidates — repeat inside one cue");
{
  cueId = 0;
  // 犬 twice in the same line is still ONE unknown thing, so this line is i+1.
  const c = B.collectCandidates([cue([tok("犬"), tok("と", "particle"), tok("犬")])], { isKnown: none });
  eq("distinct base forms drive the unknown count", c[0].unknowns, 1);
  eq("but occurrences still count both", c[0].count, 2);
}

console.log("\nexampleScore");
{
  ok("fewer unknowns always wins over length", B.exampleScore(1, 200) < B.exampleScore(2, 28));
  ok("length breaks ties toward the ideal", B.exampleScore(1, 28) < B.exampleScore(1, 3));
  ok("…from both directions", B.exampleScore(1, 28) < B.exampleScore(1, 90));
}

console.log("\nattachFrequencies + sortCandidates");
{
  cueId = 0;
  const cues = [cue([tok("猫"), tok("犬"), tok("鳥")]), cue([tok("猫")])];
  const c = B.collectCandidates(cues, { isKnown: none });
  B.attachFrequencies(c, new Map([["猫", { value: 500, display: "500" }], ["犬", { value: 20, display: "20" }]]));
  eq("rank applied", c.find((x) => x.dict === "犬").freq, 20);
  eq("unranked stays Infinity", c.find((x) => x.dict === "鳥").freq, Infinity);
  eq("sort by freq puts commonest first, unranked last", names(B.sortCandidates([...c], "freq")), ["犬", "猫", "鳥"]);
  eq("sort by count", names(B.sortCandidates([...c], "count")), ["猫", "犬", "鳥"]);
  // 猫's EXAMPLE is cue 1 (fewer unknowns), but it first appears in cue 0 — "order" follows
  // first appearance, so it still leads.
  eq("sort by episode order uses first appearance", names(B.sortCandidates([...c], "order")), ["猫", "犬", "鳥"]);
  eq("…example cue really is the later one", c.find((x) => x.dict === "猫").cueId, 1);
}

console.log("\nfilterCandidates");
{
  cueId = 0;
  const cues = [
    cue([tok("猫"), tok("犬"), tok("鳥")]),
    cue([tok("猫"), tok("が", "particle"), tok("寝る", "verb")]),
  ];
  const c = B.collectCandidates(cues, { isKnown: none });
  B.attachFrequencies(c, new Map([
    ["猫", { value: 500, display: "500" }],
    ["犬", { value: 20, display: "20" }],
    ["鳥", { value: 90000, display: "90000" }],
  ]));
  const base = { isMined: none, hideMined: false, iPlus1Only: false, minCount: 0, maxRank: 0, search: "" };

  eq("no filters keeps everything", B.filterCandidates(c, base).length, 4);
  eq("hideMined drops mined words", names(B.filterCandidates(c, { ...base, hideMined: true, isMined: (d) => d === "猫" })).sort(), ["寝る", "犬", "鳥"]);
  eq("minCount", names(B.filterCandidates(c, { ...base, minCount: 2 })), ["猫"]);
  eq("maxRank cuts rare ranked words", names(B.filterCandidates(c, { ...base, maxRank: 1000 })).sort(), ["寝る", "犬", "猫"]);
  ok("…and KEEPS unranked ones", names(B.filterCandidates(c, { ...base, maxRank: 1000 })).includes("寝る"));
  // 犬 and 鳥 share cue 0, so a word search also matches its line-mates through the sentence —
  // that is the point of searching the sentence, so assert on a word with a line to itself.
  eq("search matches the word", names(B.filterCandidates(c, { ...base, search: "寝る" })).includes("寝る"), true);
  eq("search spans word + sentence", names(B.filterCandidates(c, { ...base, search: "犬" })).sort(), ["犬", "鳥"]);
  eq("search matches the sentence too", names(B.filterCandidates(c, { ...base, search: "寝る" })).sort(), ["寝る", "猫"]);
  eq("iPlus1Only", names(B.filterCandidates(c, { ...base, iPlus1Only: true })), []);
}

console.log("\nboldedSentence");
{
  const ts = [tok("猫"), tok("が", "particle"), tok("好き", "na-adjective")];
  eq("wraps the target only", B.boldedSentence(ts, 0), "<b>猫</b>が好き");
  eq("middle token", B.boldedSentence(ts, 2), "猫が<b>好き</b>");
  eq("out-of-range index bolds nothing", B.boldedSentence(ts, 9), "猫が好き");
}

console.log("\nbatched passes match the per-line pipeline");
{
  // The curator resolves the WHOLE episode in three round-trips instead of three per line. That
  // is only safe if collecting every unknown form up front, then applying, lands on the same
  // tokens as the per-line collect/apply/collect/apply the subtitle overlay runs. The session
  // cache is module-level, so each ordering needs its own cold instance of the module.
  const perLine = await load("src/lib/splitTokens.ts", "splitTokens.perline.mjs");
  const batched = await load("src/lib/splitTokens.ts", "splitTokens.batched.mjs");

  const part = (surface, pos) => ({ surface, reading: surface, dict: surface, pos, isWord: true });
  const merged = (parts, pos) => ({
    surface: parts.map((p) => p.surface).join(""),
    reading: parts.map((p) => p.reading).join(""),
    dict: parts.map((p) => p.surface).join(""),
    pos,
    isWord: true,
    parts,
  });
  // Line 1 has an over-merge to split, line 2 a function run to join, line 3 repeats line 1's
  // forms — which is exactly where a cache warmed in a different order would show up.
  const lines = () => [
    [merged([part("ねだら", "verb"), part("ない", "auxiliary"), part("だろ", "auxiliary"), part("う", "auxiliary")], "verb")],
    [part("新刊", "noun"), part("な", "auxiliary"), part("ん", "noun"), part("です", "auxiliary"), part("が", "particle")],
    [merged([part("ねだら", "verb"), part("ない", "auxiliary"), part("だろ", "auxiliary"), part("う", "auxiliary")], "verb"), part("と", "particle")],
  ];

  const DICT = { ねだらない: "ねだる", だろう: "だろう", なんです: "なんです" };
  let calls = 0;
  const resolver = async (forms) => {
    calls++;
    return forms.filter((x) => DICT[x]).map((x) => ({ form: x, dict: DICT[x] }));
  };

  const a = lines();
  calls = 0;
  for (let i = 0; i < a.length; i++) {
    a[i] = (await perLine.splitOvermergedTokens(a[i], resolver)).tokens;
    a[i] = (await perLine.mergeFunctionRuns(a[i], resolver)).tokens;
  }
  const perLineCalls = calls;

  const b = lines();
  calls = 0;
  const across = (fn, ls) => [...new Set(ls.flatMap((l) => fn(l)))];
  const splits = across(batched.unknownForms, b);
  if (splits.length) batched.recordForms(splits, await resolver(splits));
  for (let i = 0; i < b.length; i++) b[i] = batched.splitKnownTokens(b[i]).tokens;
  const runs = across(batched.unknownRunForms, b);
  if (runs.length) batched.recordForms(runs, await resolver(runs));
  for (let i = 0; i < b.length; i++) b[i] = batched.mergeKnownRuns(b[i]).tokens;
  const batchedCalls = calls;

  const surf = (ls) => ls.map((l) => l.map((t) => t.surface));
  eq("same segmentation, line for line", surf(b), surf(a));
  eq("same headwords too", b.map((l) => l.map((t) => t.dict)), a.map((l) => l.map((t) => t.dict)));
  eq("…and it is the split we want", surf(a)[0], ["ねだらない", "だろう"]);
  eq("…and the join we want", surf(a)[1], ["新刊", "なんです", "が"]);
  ok(`batching cuts the round-trips (${perLineCalls} → ${batchedCalls})`, batchedCalls < perLineCalls);
}

console.log(failures === 0 ? "\nBULK MINE: ALL TESTS PASS ✅" : `\n${failures} TEST(S) FAILED ❌`);
process.exit(failures === 0 ? 0 : 1);
