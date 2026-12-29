import { describe, expect, it } from "vitest";
import type { ReportMeta } from "../src/report.js";
import { expectValidReport } from "./schema.js";

// changes-list (CORE-466), AC-6: `changes` carries paths and numbers only. A diff that adds an AWS access key ID shape
// (S05) and a marker word to a JavaScript source file and to a Markdown file lists both files with the ranges of those
// lines, and neither string reaches the serialized report. No complete secret is written in
// this file (gitleaks, GitHub push protection): the key is assembled at run time from a prefix and a run cut from an
// alphabet.

type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number };
type ChangedFile = { path: string; status: string; addedLines: number[][]; hunks: Hunk[] };
type Changes = { files: ChangedFile[]; truncated?: number };

/** The report's top-level `changes`, read through a loose view: the report type gains it in the build. */
const changesOf = (report: object): Changes | undefined => (report as { changes?: Changes }).changes;

const UPPER_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** `n` characters of `from`, stepping 7 places from `seed` (7 is coprime with 36). */
function cut(n: number, seed: number, from = UPPER_DIGITS): string {
  let s = "";
  for (let i = 0; i < n; i++) s += from[(seed + i * 7) % from.length];
  return s;
}

const META: ReportMeta = {
  event: "pull_request",
  repository: "octo/demo",
  repositoryId: 42,
  prNumber: 7,
  headSha: "b".repeat(40),
  baseSha: "a".repeat(40),
  scope: "ci/check",
  runId: 9,
  runAttempt: 1,
  upload: { status: "skipped" },
};

/** True when one of `ranges` (inclusive `[start, end]` pairs) covers `line`. */
const covers = (ranges: number[][] | undefined, line: number) =>
  (ranges ?? []).some(([start, end]) => start !== undefined && end !== undefined && start <= line && line <= end);

describe("changes holds paths and numbers only (CORE-466)", { timeout: 60_000 }, () => {
  it("AC-6: a key-shaped string and a marker word on added lines of a source file and a Markdown file never reach the report, while both files are listed with the ranges of those lines", async () => {
    const { check } = await import("./text-coverage.js");

    const key = `AK${"IA"}${cut(16, 8)}`;
    expect(key, "the S05 shape").toMatch(/^AKIA[A-Z0-9]{16}$/);
    const marker = ["quill", "wort", "zephyr"].join("");

    // src/cache.js gains the lines 3 to 5 (the key on line 4, the marker on line 5); docs/cache.md is created with
    // three lines (the key on line 2, the marker on line 3).
    const diff = [
      "diff --git a/src/cache.js b/src/cache.js",
      "index 1111111..2222222 100644",
      "--- a/src/cache.js",
      "+++ b/src/cache.js",
      "@@ -2,0 +3,3 @@",
      '+const region = "us-east-1";',
      `+const accessKey = "${key}";`,
      `+// ${marker} keeps the cache warm.`,
      "diff --git a/docs/cache.md b/docs/cache.md",
      "new file mode 100644",
      "index 0000000..3333333",
      "--- /dev/null",
      "+++ b/docs/cache.md",
      "@@ -0,0 +1,3 @@",
      "+# Cache",
      `+Access key: ${key}`,
      `+The ${marker} note.`,
    ];
    const text = `${diff.join("\n")}\n`;
    expect(text, "the key is on added lines").toContain(`+const accessKey = "${key}";`);
    expect(text, "the marker is on added lines").toContain(`+The ${marker} note.`);

    const report = check({
      version: "0.1.0",
      coverage: { text: "SF:src/cache.js\nDA:3,1\nDA:4,1\nDA:5,1\nend_of_record\n", format: "lcov" },
      diff: { text },
      threshold: null,
      repoFiles: ["docs/cache.md", "src/cache.js"],
      meta: META,
    });
    expectValidReport(report);
    const reportJson = JSON.stringify(report, null, 2);

    const files = changesOf(report)?.files ?? [];
    expect(files.map((f) => f.path)).toEqual(["src/cache.js", "docs/cache.md"]);
    const source = files[0]?.addedLines;
    const notes = files[1]?.addedLines;
    expect(covers(source, 4) && covers(source, 5), "src/cache.js lines 4 and 5").toBe(true);
    expect(covers(notes, 2) && covers(notes, 3), "docs/cache.md lines 2 and 3").toBe(true);

    expect(reportJson.includes(key), "no key-shaped string").toBe(false);
    expect(reportJson.includes(marker), "no marker word").toBe(false);
  });
});
