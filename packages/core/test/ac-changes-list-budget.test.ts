import { describe, expect, it } from "vitest";
import type { ReportMeta } from "../src/report.js";
import { expectValidReport } from "./schema.js";

// changes-list (CORE-466), AC-5: a 3000-file diff whose entries together pass the 2 MiB budget fills `changes` close to
// the budget and no further, and the report.json the CLI and the Action write stays under 5 MiB. The diff and the
// coverage report are generated here, so no long line is committed.

type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number };
type ChangedFile = { path: string; status: string; addedLines: number[][]; hunks: Hunk[] };
type Changes = { files: ChangedFile[]; truncated?: number };

/** The report's top-level `changes`, read through a loose view: the report type gains it in the build. */
const changesOf = (report: object): Changes | undefined => (report as { changes?: Changes }).changes;

const BUDGET = 2_097_152;
const REPORT_LIMIT = 5_242_880;
const FILES = 3000;
/** The new line numbers each file gains, one line each, never two adjacent. */
const ADDED = [2, 5, 8, 11];

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
/** The serialized size of a value: the UTF-8 bytes of its two-space indented JSON. */
const size = (value: unknown) => bytes(JSON.stringify(value, null, 2));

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

/** A repo-relative path of about 300 characters, one per file. */
const pathOf = (i: number) =>
  `packages/feature-${String(i)}/${"nested-directory-name/".repeat(12)}module-${String(i)}.js`;

/** The zero-context hunk header that inserts one line at new line `line`, after `before` earlier inserts. */
const headerOf = (line: number, before: number): Hunk => ({
  oldStart: line - before - 1,
  oldLines: 0,
  newStart: line,
  newLines: 1,
});

function generated(): { diff: string; lcov: string; paths: string[] } {
  const paths = Array.from({ length: FILES }, (_, i) => pathOf(i));
  const diff: string[] = [];
  const lcov: string[] = [];
  for (const path of paths) {
    diff.push(`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`);
    for (const [j, line] of ADDED.entries()) {
      const h = headerOf(line, j);
      diff.push(`@@ -${String(h.oldStart)},0 +${String(h.newStart)},1 @@`, `+  step${String(j)}();`);
    }
    lcov.push(`SF:${path}`, ...ADDED.map((line) => `DA:${String(line)},1`), "end_of_record");
  }
  return { diff: `${diff.join("\n")}\n`, lcov: `${lcov.join("\n")}\n`, paths };
}

describe("the size budget of changes keeps report.json small (CORE-466)", { timeout: 300_000 }, () => {
  it("AC-5: a 3000-file diff over the budget gives a changes of more than 2,000,000 and at most 2,097,152 bytes with truncated set, and the report.json stays under 5 MiB", async () => {
    const { check } = await import("./text-coverage.js");
    const { diff, lcov, paths } = generated();

    // The Given: every path is about 300 characters, no entry is over 90,000 bytes, and together they pass the budget.
    const entries = paths.map((path) => ({
      path,
      status: "modified",
      addedLines: ADDED.map((n) => [n, n]),
      hunks: ADDED.map((line, j) => headerOf(line, j)),
    }));
    for (const path of paths) expect(Math.abs(path.length - 300), path).toBeLessThan(20);
    expect(Math.max(...entries.map((e) => size(e))), "the largest entry").toBeLessThan(90_000);
    expect(
      entries.reduce((sum, e) => sum + size(e), 0),
      "the entries together",
    ).toBeGreaterThan(BUDGET);

    const report = check({
      version: "0.1.0",
      coverage: { text: lcov, format: "lcov" },
      diff: { text: diff },
      threshold: null,
      repoFiles: paths,
      testIntegrityMode: { input: "block" },
      meta: META,
    });

    const changes = changesOf(report);
    expect(changes?.truncated, "some files are left out").toBeGreaterThanOrEqual(1);
    const changesBytes = size(changes);
    expect(changesBytes, "changes is close to the budget").toBeGreaterThan(2_000_000);
    expect(changesBytes, "changes is within the budget").toBeLessThanOrEqual(BUDGET);
    for (const entry of changes?.files ?? []) expect(size(entry), entry.path).toBeLessThan(90_000);

    const reportJson = `${JSON.stringify(report, null, 2)}\n`;
    expect(bytes(reportJson), "report.json").toBeLessThan(REPORT_LIMIT);

    expectValidReport(report);
  });
});
