// Unit tests for lib/jiten-export — parsing Jiten's export-words TXT into word → status.
// Run: node scripts/test-jiten.mjs
import * as esbuild from "esbuild";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(tmpdir(), "tnm-jiten-"));
const { code } = await esbuild.transform(await readFile(resolve(root, "src/lib/jiten-export.ts"), "utf8"), { loader: "ts", format: "esm" });
const out = join(dir, "jiten-export.mjs");
await writeFile(out, code);
const P = await import(pathToFileURL(out).href);

let failures = 0;
const eq = (name, got, want) => {
  const g = got instanceof Map ? [...got] : got;
  const w = want instanceof Map ? [...want] : want;
  const ok = JSON.stringify(g) === JSON.stringify(w);
  console.log(`${ok ? "  ✅" : "  ❌"} ${name}`);
  if (!ok) {
    console.log("     got :", JSON.stringify(g));
    console.log("     want:", JSON.stringify(w));
    failures++;
  }
};

const SAMPLE = [
  "=== MASTERED ===", "自身", "",
  "=== MATURE ===", "お茶", "食べる",
  "=== YOUNG ===", "編入生",
  "=== BLACKLISTED ===", " Alias (not a word)",
  "=== SOMETHING ELSE ===", "skipped",
  "",
].join("\r\n"); // Jiten serves text/plain — tolerate CRLF as well as LF

console.log("\nparseExportWords");
eq("sections map to statuses", P.parseExportWords(SAMPLE), new Map([
  ["自身", "KNOWN"],
  ["お茶", "KNOWN"],
  ["食べる", "KNOWN"],
  ["編入生", "LEARNING"],
  ["Alias (not a word)", "IGNORED"],
  // "skipped" belongs to the unknown header and must NOT be picked up
]));
eq("unknown headers contribute nothing", P.parseExportWords("=== NOPE ===\nx").size, 0);
eq("empty text → empty map", P.parseExportWords("").size, 0);

// The real export uses LF; make sure a late header switch (BLACKLISTED last) still parses.
eq("header after content re-targets", P.parseExportWords("=== MATURE ===\na\n=== YOUNG ===\nb"), new Map([["a", "KNOWN"], ["b", "LEARNING"]]));
// A word listed twice (same text, two card forms) keeps its FIRST (most-advanced) status.
eq("duplicate keeps the earlier, more-advanced status", P.parseExportWords("=== MATURE ===\na\n=== YOUNG ===\na\nb"), new Map([["a", "KNOWN"], ["b", "LEARNING"]]));

console.log(failures === 0 ? "\nJITEN PARSE: ALL TESTS PASS ✅" : `\n${failures} TEST(S) FAILED ❌`);
process.exit(failures === 0 ? 0 : 1);