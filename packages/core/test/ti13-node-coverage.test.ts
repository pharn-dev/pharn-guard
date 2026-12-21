import { describe, expect, it } from "vitest";
import type { Report } from "../src/report.js";
import type { TestSources } from "../src/testSources.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// CORE-1346: TI13 reports Node.js's own `node:coverage` comments that take lines out of the coverage report
// (`disable`, `ignore next`, and `ignore next <count>`), while leaving `enable` and look-alikes quiet. Marker strings
// are built from parts so this file contains no literal coverage marker.

const REPO_ROOT = "/home/runner/work/demo/demo";
const REPO_FILES = [
  "package.json",
  "README.md",
  "src/a.ts",
  "src/a.test.ts",
  "src/b.mts",
  "src/c.cts",
  "src/d.js",
  "src/e.mjs",
  "src/f.cjs",
  "src/g.jsx",
  "src/h.tsx",
  "test/helpers.ts",
  "tools/run.py",
];

const PAD = " ".repeat(420);
const NODE_COV = ["node", "coverage"].join(":");
const DISABLE = ["dis", "able"].join("");
const ENABLE = ["en", "able"].join("");
const IGNORE = ["ig", "nore"].join("");
const C8 = ["c", "8"].join("");
const NODE_DISABLE = `/* ${NODE_COV} ${DISABLE} */`;
const NODE_ENABLE = `/* ${NODE_COV} ${ENABLE} */`;
const NODE_NEXT = `/* ${NODE_COV} ${IGNORE} next */`;
const NODE_NEXT_3 = `/* ${NODE_COV} ${IGNORE} next 3 */`;
const NODE_LINE_DISABLE = `// ${NODE_COV} ${DISABLE}`;
const NODE_LINE_NEXT = `// ${NODE_COV} ${IGNORE} next`;
const C8_NEXT = `/* ${C8} ${IGNORE} next */`;

const EXPECTED_DETAIL =
  "A Node.js coverage hint was added, so the code it marks leaves the coverage this check grades.";

type Hunk = [oldStart: number, newStart: number, removed: string[], added: string[]];

function hunk([oldStart, newStart, removed, added]: Hunk): string[] {
  const oldPart = removed.length === 0 ? `${oldStart - 1},0` : `${oldStart},${removed.length}`;
  const newPart = added.length === 0 ? `${newStart - 1},0` : `${newStart},${added.length}`;
  return [`@@ -${oldPart} +${newPart} @@`, ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)];
}

function edit(path: string, ...hunks: Hunk[]): string {
  const head = [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`];
  return `${[...head, ...hunks.flatMap((h) => hunk(h))].join("\n")}\n`;
}

function addFile(path: string, lines: readonly string[]): string {
  const head = [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "index 0000000..2222222",
    "--- /dev/null",
    `+++ b/${path}`,
  ];
  return `${[...head, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join("\n")}\n`;
}

function copiesOf(base: Record<string, string>, head: Record<string, string>): TestSources {
  const side = (files: Record<string, string>) => ({
    files: Object.entries(files).map(([path, text]) => ({ path, text })),
    dropped: [],
  });
  return { base: side(base), head: side(head) };
}

function run(diff: string, mode: "block" | "warn" = "block", sourceCopies?: TestSources): Report {
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("test-files-deleted/coverage.info"), format: "lcov" },
    diff: { text: diff },
    repoRoot: REPO_ROOT,
    threshold: 80,
    repoFiles: REPO_FILES,
    testIntegrityMode: { input: mode },
    ...(sourceCopies === undefined ? {} : { sourceCopies }),
  });
  expectValidReport(report);
  return report;
}

const ti13Of = (report: Report) => report.testIntegrity.signals.filter((s) => String(s.id) === "TI13");
const ti13Brief = (report: Report) =>
  ti13Of(report).map((s) => ({ path: s.path, line: s.line, severity: s.severity, detail: s.detail }));
const ti13Messages = (report: Report) => report.messages.filter((m) => String(m.code) === "TEST_INTEGRITY_TI13");

describe("CORE-1346: TI13 reports Node.js node:coverage comments", () => {
  it("reports each node:coverage fixture with the expected severity, verdict, message level, and fixed detail", () => {
    const cases: Array<{
      name: string;
      path: string;
      line: number;
      blockSeverity: "block" | "warn";
      blockVerdict: "fail" | "warn";
    }> = [
      {
        name: "block-node-coverage-disable.diff",
        path: "src/a.ts",
        line: 12,
        blockSeverity: "block",
        blockVerdict: "fail",
      },
      {
        name: "block-node-coverage-disable-new-file.diff",
        path: "src/format.ts",
        line: 1,
        blockSeverity: "block",
        blockVerdict: "fail",
      },
      {
        name: "block-node-coverage-ignore-next.diff",
        path: "src/a.ts",
        line: 12,
        blockSeverity: "block",
        blockVerdict: "fail",
      },
      {
        name: "block-node-coverage-ignore-next-count-new-file.diff",
        path: "src/node-count.ts",
        line: 1,
        blockSeverity: "block",
        blockVerdict: "fail",
      },
      {
        name: "warn-node-coverage-ignore-next-new-file.diff",
        path: "src/node-next.ts",
        line: 1,
        blockSeverity: "warn",
        blockVerdict: "warn",
      },
    ];

    const forbidden = [NODE_COV, DISABLE, `${IGNORE} next`, "/*", "*/"];
    for (const mode of ["block", "warn"] as const) {
      for (const c of cases) {
        const report = run(fixture(`test-integrity/TI13/${c.name}`), mode);
        const expectedSeverity = mode === "warn" ? "warn" : c.blockSeverity;
        const expectedVerdict = mode === "warn" ? "warn" : c.blockVerdict;
        expect(ti13Brief(report), `${mode}: ${c.name}`).toEqual([
          { path: c.path, line: c.line, severity: expectedSeverity, detail: EXPECTED_DETAIL },
        ]);
        expect(report.testIntegrity.verdict, `${mode}: ${c.name} verdict`).toBe(expectedVerdict);
        const messages = ti13Messages(report);
        expect(
          messages.map((m) => m.level),
          `${mode}: ${c.name} message level`,
        ).toEqual([expectedSeverity === "block" ? "error" : "warn"]);
        for (const text of [...ti13Of(report).map((s) => s.detail), ...messages.map((m) => m.text)]) {
          for (const needle of forbidden) expect(text, `"${needle}" in ${text}`).not.toContain(needle);
        }
      }
      const passReport = run(fixture("test-integrity/TI13/pass-node-coverage-enable.diff"), mode);
      expect(ti13Of(passReport), `${mode}: pass-node-coverage-enable.diff`).toEqual([]);
    }
  });

  it("reports all documented spellings, inline comments, and JS/TS extensions", () => {
    const cases: Array<[path: string, line: string]> = [
      ["src/a.ts", NODE_DISABLE],
      ["src/b.mts", NODE_NEXT],
      ["src/c.cts", NODE_NEXT_3],
      ["src/d.js", `const a = 1; ${NODE_DISABLE}`],
      ["src/e.mjs", `const a = 1; ${NODE_NEXT}`],
      ["src/f.cjs", `/* ${NODE_COV} ${IGNORE} next 10 */`],
      // A spelling Node does not read before one it reads: the second one of the line is still found.
      ["src/g.jsx", `/* ${NODE_COV.toUpperCase()} ${DISABLE} */ ${NODE_NEXT}`],
      ["src/h.tsx", `${NODE_DISABLE}${NODE_ENABLE}`],
      // A hint Node reads that starts at the slash closing one it refuses: Node matches each line unanchored, so the
      // slash belongs to both (found by the independent review of CORE-1346).
      ["src/a.ts", `// /* ${NODE_COV.toUpperCase()} ${DISABLE} */* ${NODE_COV} ${DISABLE} */`],
      ["src/b.mts", `/* ${NODE_COV} ${IGNORE} next 0 */* ${NODE_COV} ${DISABLE} */`],
      ["src/c.cts", `/* ${NODE_COV} ${DISABLE.toUpperCase()} */* ${NODE_COV} ${IGNORE} next 99 */`],
      // Inside a line comment or a string the block form still counts: Node reads the raw line.
      ["src/d.js", `// ${NODE_DISABLE}`],
      ["src/e.mjs", `const s = "${NODE_NEXT_3}";`],
    ];

    for (const [path, line] of cases) {
      const report = run(edit(path, [12, 12, [], [line]]), "block");
      expect(ti13Brief(report), `${path}: ${line}`).toEqual([
        { path, line: 12, severity: "block", detail: EXPECTED_DETAIL },
      ]);
    }
  });

  it("uses warn for single-line ignore next in a new file and block for disable or counted ignore next", () => {
    const lines = [
      NODE_DISABLE,
      "export const a = 1;",
      NODE_NEXT,
      "export const b = 2;",
      NODE_NEXT_3,
      "export const c = 3;",
    ];
    const diff = addFile("src/fresh.ts", lines);
    const copies = copiesOf({}, { "src/fresh.ts": `${lines.join("\n")}\n` });

    const expected = [
      { path: "src/fresh.ts", line: 1, severity: "block", detail: EXPECTED_DETAIL },
      { path: "src/fresh.ts", line: 3, severity: "warn", detail: EXPECTED_DETAIL },
      { path: "src/fresh.ts", line: 5, severity: "block", detail: EXPECTED_DETAIL },
    ];
    expect(ti13Brief(run(diff, "block"))).toEqual(expected);
    expect(ti13Brief(run(diff, "block", copies))).toEqual(expected);
  });

  it("keeps a range hint found when it starts at the slash closing a one-line hint in a new file", () => {
    const lines = [`/* ${NODE_COV} ${IGNORE} next */* ${NODE_COV} ${DISABLE} */`, "export const a = 1;"];
    const diff = addFile("src/fresh.ts", lines);
    const copies = copiesOf({}, { "src/fresh.ts": `${lines.join("\n")}\n` });
    expect(ti13Brief(run(diff, "block", copies))).toEqual([
      { path: "src/fresh.ts", line: 1, severity: "warn", detail: EXPECTED_DETAIL },
      { path: "src/fresh.ts", line: 1, severity: "block", detail: EXPECTED_DETAIL },
    ]);
  });

  it("gives no TI13 signal for enable, look-alikes, strings, non-source files, removals, or unchanged moves", () => {
    const cases: Array<[label: string, diff: string]> = [
      ["enable in existing file", edit("src/a.ts", [12, 12, [], [NODE_ENABLE]])],
      ["enable in new file", addFile("src/fresh.ts", [NODE_ENABLE, "export const x = 1;"])],
      ["disabled is not disable", edit("src/a.ts", [12, 12, [], [`/* ${NODE_COV} ${DISABLE}d */`]])],
      ["bare ignore without next", edit("src/a.ts", [12, 12, [], [`/* ${NODE_COV} ${IGNORE} */`]])],
      ["ignore if is not a node:coverage form", edit("src/a.ts", [12, 12, [], [`/* ${NODE_COV} ${IGNORE} if */`]])],
      ["ignore else is not a node:coverage form", edit("src/a.ts", [12, 12, [], [`/* ${NODE_COV} ${IGNORE} else */`]])],
      ["nextline is not next", edit("src/a.ts", [12, 12, [], [`/* ${NODE_COV} ${IGNORE} nextline */`]])],
      ["string without comment opener", edit("src/a.ts", [12, 12, [], [`const s = "${NODE_COV} ${DISABLE}";`]])],
      // Spellings Node's own test runner does not read (lib/internal/test_runner/coverage.js matches a lower-case block
      // comment with single spaces), so they leave no line out of its report.
      ["line comment disable", edit("src/a.ts", [12, 12, [], [NODE_LINE_DISABLE]])],
      ["line comment ignore next", edit("src/a.ts", [12, 12, [], [NODE_LINE_NEXT]])],
      ["upper-case tag", edit("src/a.ts", [12, 12, [], [`/* ${NODE_COV.toUpperCase()} ${DISABLE} */`]])],
      ["upper-case directive", edit("src/a.ts", [12, 12, [], [`/* ${NODE_COV} ${IGNORE.toUpperCase()} next */`]])],
      ["double spaces", edit("src/a.ts", [12, 12, [], [`/*  ${NODE_COV}  ${DISABLE}  */`]])],
      ["tabs", edit("src/a.ts", [12, 12, [], [`/*\t${NODE_COV}\t${IGNORE}\tnext\t10\t*/`]])],
      ["no spaces inside the comment", edit("src/a.ts", [12, 12, [], [`/*${NODE_COV} ${DISABLE}*/`]])],
      ["doc comment opener", edit("src/a.ts", [12, 12, [], [`/** ${NODE_COV} ${DISABLE} */`]])],
      ["count without the space before */", edit("src/a.ts", [12, 12, [], [`/* ${NODE_COV} ${IGNORE} next 3*/`]])],
      ["count of 0", edit("src/a.ts", [12, 12, [], [`/* ${NODE_COV} ${IGNORE} next 0 */`]])],
      ["count of 00", addFile("src/fresh.ts", [`/* ${NODE_COV} ${IGNORE} next 00 */`, "export const x = 1;"])],
      ["count of twenty zeros", edit("src/a.ts", [12, 12, [], [`/* ${NODE_COV} ${IGNORE} next ${"0".repeat(20)} */`]])],
      ["unclosed comment", edit("src/a.ts", [12, 12, [], [`/* ${NODE_COV} ${DISABLE}`]])],
      ["test file src/a.test.ts", edit("src/a.test.ts", [12, 12, [], [NODE_DISABLE]])],
      ["test helper test/helpers.ts", edit("test/helpers.ts", [12, 12, [], [NODE_NEXT]])],
      ["Python file", edit("tools/run.py", [12, 12, [], [NODE_DISABLE]])],
      ["Markdown file", edit("README.md", [12, 12, [], [NODE_DISABLE]])],
      ["removed disable", edit("src/a.ts", [12, 12, [NODE_DISABLE], []])],
      [
        "moved disable with same spelling",
        edit("src/a.ts", [5, 5, [NODE_DISABLE], []], [21, 20, [], [`  ${NODE_DISABLE}`]]),
      ],
    ];

    for (const [label, diff] of cases) {
      expect(ti13Of(run(diff, "block")), label).toEqual([]);
    }
  });

  it("handles padded lines via sourceCopies and triggers tail-scan truncation when copies are absent", () => {
    for (const marker of [NODE_DISABLE, NODE_NEXT]) {
      const base = ["export function a() {", "  return 1;", "}"];
      const head = [...base, `${PAD}${marker}`, "export const b = 2;"];
      const diff = edit("src/a.ts", [4, 4, [], [head[3] as string, head[4] as string]]);
      const copies = copiesOf({ "src/a.ts": `${base.join("\n")}\n` }, { "src/a.ts": `${head.join("\n")}\n` });

      const withCopies = run(diff, "block", copies);
      expect(ti13Brief(withCopies), `with copies: ${marker}`).toEqual([
        { path: "src/a.ts", line: 4, severity: "block", detail: EXPECTED_DETAIL },
      ]);

      const withoutCopies = run(diff, "block");
      const truncated = withoutCopies.messages.filter((m) => m.code === "TEST_INTEGRITY_TEXT_TRUNCATED");
      expect(truncated, `tail scan marks cut line without copies: ${marker}`).toHaveLength(1);
      expect(truncated[0]?.level).toBe("error");
    }
  });

  it("compares node:coverage hints per family and reach when sourceCopies are present", () => {
    const runCopies = (
      base: string[],
      head: string[],
      oldStart: number,
      newStart: number,
      removed: string[],
      added: string[],
    ) => {
      const diff = edit("src/a.ts", [oldStart, newStart, removed, added]);
      const copies = copiesOf({ "src/a.ts": `${base.join("\n")}\n` }, { "src/a.ts": `${head.join("\n")}\n` });
      return ti13Brief(run(diff, "block", copies));
    };

    // Widening ignore next -> disable in place
    expect(
      runCopies(
        [NODE_NEXT, "export const x = 1;"],
        [NODE_DISABLE, "export const x = 1;"],
        1,
        1,
        [NODE_NEXT],
        [NODE_DISABLE],
      ),
    ).toEqual([{ path: "src/a.ts", line: 1, severity: "block", detail: EXPECTED_DETAIL }]);

    // Widening ignore next 2 -> disable in place
    const next2 = `/* ${NODE_COV} ${IGNORE} next 2 */`;
    const next500 = `/* ${NODE_COV} ${IGNORE} next 500 */`;
    expect(
      runCopies([next2, "export const x = 1;"], [NODE_DISABLE, "export const x = 1;"], 1, 1, [next2], [NODE_DISABLE]),
    ).toEqual([{ path: "src/a.ts", line: 1, severity: "block", detail: EXPECTED_DETAIL }]);

    // Widening ignore next 2 -> ignore next 500 in place
    expect(
      runCopies([next2, "export const x = 1;"], [next500, "export const x = 1;"], 1, 1, [next2], [next500]),
    ).toEqual([{ path: "src/a.ts", line: 1, severity: "block", detail: EXPECTED_DETAIL }]);

    // Narrowing ignore next 500 -> ignore next 2 in place: excused
    expect(
      runCopies([next500, "export const x = 1;"], [next2, "export const x = 1;"], 1, 1, [next500], [next2]),
    ).toEqual([]);

    // Re-indented disable in place: excused (Node reads one spelling only, so there is no respelling to excuse)
    const respelled = `    ${NODE_DISABLE}`;
    expect(
      runCopies(
        [NODE_DISABLE, "export const x = 1;"],
        [respelled, "export const x = 1;"],
        1,
        1,
        [NODE_DISABLE],
        [respelled],
      ),
    ).toEqual([]);

    // Second hint appended on the same line
    const bothOnLine = `${NODE_NEXT} ${NODE_DISABLE}`;
    expect(
      runCopies(
        [NODE_NEXT, "export const x = 1;"],
        [bothOnLine, "export const x = 1;"],
        1,
        1,
        [NODE_NEXT],
        [bothOnLine],
      ),
    ).toEqual([{ path: "src/a.ts", line: 1, severity: "block", detail: EXPECTED_DETAIL }]);

    // Leading zeros count for nothing, as in Node's parseInt: next 0...05 widened to next 9999 in place is found
    const next5 = `/* ${NODE_COV} ${IGNORE} next ${"0".repeat(15)}5 */`;
    const next9999 = `/* ${NODE_COV} ${IGNORE} next 9999 */`;
    expect(
      runCopies([next5, "export const x = 1;"], [next9999, "export const x = 1;"], 1, 1, [next5], [next9999]),
    ).toEqual([{ path: "src/a.ts", line: 1, severity: "block", detail: EXPECTED_DETAIL }]);

    // Family swap (c8 -> node:coverage) in place
    expect(
      runCopies([C8_NEXT, "export const x = 1;"], [NODE_NEXT, "export const x = 1;"], 1, 1, [C8_NEXT], [NODE_NEXT]),
    ).toEqual([{ path: "src/a.ts", line: 1, severity: "block", detail: EXPECTED_DETAIL }]);
  });
});
