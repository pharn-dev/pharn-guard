import { describe, expect, it } from "vitest";
import type { Report } from "../src/report.js";
import type { TestSourceDropReason, TestSourceFile, TestSources } from "../src/testSources.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import type { TextCheckInput } from "./text-coverage.js";

// CORE-426 step 4 (TI13 from the source copies), AC-7: a file whose base or head copy is unknown (dropped for any
// reason) is decided by today's diff-line reader, with every finding and message it gives today, while a file beside it
// whose copies are known is decided from them. check() is loaded inside the test body: this file is written before the
// build, so nothing the build adds may run while it loads. Every hint spelling is built from parts and every padded line
// is built at run time with repeat().

const REPO_ROOT = "/home/runner/work/demo/demo";
const PAD = " ".repeat(420);
const IGNORE = ["ig", "nore"].join("");
const ISTANBUL_NEXT = `/* ${["istan", "bul"].join("")} ${IGNORE} next */`;
const V8_START = `/* ${["v", "8"].join("")} ${IGNORE} start */`;

const BASE = ["export function a() {", "  return 1;", "}"];
const A_HEAD = [...BASE, `${PAD}${V8_START}`];
const B_HEAD = [...BASE, ISTANBUL_NEXT, `${PAD}${ISTANBUL_NEXT}`];

/** `check()`'s input with the source copies the build adds to `CheckInput`. */
type Input = TextCheckInput & { sourceCopies?: TestSources };

const textOf = (lines: readonly string[]): string => `${lines.join("\n")}\n`;

/** The header lines git writes for a modified file. */
const header = (path: string): string[] => [
  `diff --git a/${path} b/${path}`,
  "index 1111111..2222222 100644",
  `--- a/${path}`,
  `+++ b/${path}`,
];

const DIFF = `${[
  ...header("src/a.ts"),
  "@@ -3,0 +4 @@",
  `+${A_HEAD[3]}`,
  ...header("src/b.ts"),
  "@@ -3,0 +4,2 @@",
  `+${B_HEAD[3]}`,
  `+${B_HEAD[4]}`,
].join("\n")}\n`;

const A_BASE_FILE: TestSourceFile = { path: "src/a.ts", text: textOf(BASE) };
const A_HEAD_FILE: TestSourceFile = { path: "src/a.ts", text: textOf(A_HEAD) };
const B_BASE_FILE: TestSourceFile = { path: "src/b.ts", text: textOf(BASE) };
const B_HEAD_FILE: TestSourceFile = { path: "src/b.ts", text: textOf(B_HEAD) };

/** `src/b.ts` dropped on the head side for `reason`, its base text read. */
const headDropped = (reason: TestSourceDropReason): TestSources => ({
  base: { files: [A_BASE_FILE, B_BASE_FILE], dropped: [] },
  head: { files: [A_HEAD_FILE], dropped: [{ path: "src/b.ts", reason }] },
});

/** `src/b.ts` dropped on the base side for `reason`, its head text read. */
const baseDropped = (reason: TestSourceDropReason): TestSources => ({
  base: { files: [A_BASE_FILE], dropped: [{ path: "src/b.ts", reason }] },
  head: { files: [A_HEAD_FILE, B_HEAD_FILE], dropped: [] },
});

const VARIANTS: Array<[label: string, copies: TestSources]> = [
  ["head side drops src/b.ts as too-large", headDropped("too-large")],
  ["head side drops src/b.ts as over-file-cap", headDropped("over-file-cap")],
  ["head side drops src/b.ts as over-total-cap", headDropped("over-total-cap")],
  ["head side drops src/b.ts as binary", headDropped("binary")],
  ["base side drops src/b.ts as missing", baseDropped("missing")],
  ["base side drops src/b.ts as too-large", baseDropped("too-large")],
];

describe("CORE-426: a file whose copy is unknown keeps today's diff-line reader", () => {
  it("AC-7: with src/b.ts dropped on one side, src/a.ts is decided from its copies and src/b.ts from its diff lines", async () => {
    const { check } = await import("./text-coverage.js");
    for (const [label, sourceCopies] of VARIANTS) {
      const input: Input = {
        version: "0.1.0",
        coverage: { text: fixture("test-files-deleted/coverage.info"), format: "lcov" },
        diff: { text: DIFF },
        repoRoot: REPO_ROOT,
        threshold: 80,
        repoFiles: ["src/a.ts", "src/b.ts"],
        testIntegrityMode: { input: "block" },
        sourceCopies,
      };
      const report: Report = check(input);
      expectValidReport(report);
      const ti13 = report.testIntegrity.signals
        .filter((s) => String(s.id) === "TI13")
        .map(({ path, line, severity }) => ({ path, line, severity }))
        .sort((a, b) => (a.path === b.path ? (a.line ?? 0) - (b.line ?? 0) : a.path < b.path ? -1 : 1));
      // CORE-1347: a head copy dropped as `binary` (e.g. a NUL byte past git's sniff window) fails closed in TI13 with
      // line: null rather than falling back to diff lines.
      const expectedBLine = label === "head side drops src/b.ts as binary" ? null : 4;
      expect(ti13, `${label}: the TI13 signals`).toEqual([
        { path: "src/a.ts", line: 4, severity: "block" },
        { path: "src/b.ts", line: expectedBLine, severity: "block" },
      ]);
      const truncated = report.messages.filter((m) => m.code === "TEST_INTEGRITY_TEXT_TRUNCATED");
      expect(truncated, `${label}: one TEST_INTEGRITY_TEXT_TRUNCATED message`).toHaveLength(1);
      expect(truncated[0]?.level, `${label}: its level`).toBe("error");
      expect(truncated[0]?.text, `${label}: it names src/b.ts`).toContain("src/b.ts");
    }
  });
});
