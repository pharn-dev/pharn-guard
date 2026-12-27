import { describe, expect, it } from "vitest";
import { ifExpression, ifExpressionWhole } from "../src/signals/ti11Compare.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// CORE-426 (ti11-parsed-workflow-2): `ifExpressionWhole` is the `if:` test of the parsed copies. It uses no regular
// expression, so a run of white space cannot make it quadratic, and it returns what `ifExpression` returns for every
// value of at most 400 characters. The two single-call checks at the end are not growth tests: they run one value that
// holds a 200,000-space run through `check()` and assert the result only.

/** The no-break space, written as a code point so no source line holds the character itself. */
const NBSP = String.fromCharCode(0xa0);
/** The opening of a `${{ }}` expression, built so no string literal holds a template placeholder. */
const OPEN = `${"$"}{{`;

const FIXED: readonly string[] = [
  "false",
  `${OPEN} false }}`,
  `${OPEN}false}}`,
  `'${OPEN} false }}'`,
  '"false"',
  `${OPEN}}}`,
  `${OPEN} }}`,
  `${OPEN}}}}`,
  `${OPEN}}`,
  `${OPEN} a`,
  "a }}",
  `${OPEN} 'x' }}`,
  `  ${OPEN} false }}  `,
  `\t${OPEN}\tfalse\t}}\t`,
  `${NBSP}${OPEN}${NBSP}false${NBSP}}}${NBSP}`,
  "",
  "   ",
];

describe("ifExpressionWhole", () => {
  it("equals ifExpression on a fixed table", () => {
    for (const value of FIXED) expect(ifExpressionWhole(value), JSON.stringify(value)).toBe(ifExpression(value));
  });

  it("equals ifExpression on every value built from the parts, each at most 400 characters", () => {
    const spaces = ["", " ", "\t", NBSP, "  ", ` \t${NBSP}`];
    const prefixes = ["", OPEN, `'${OPEN}`];
    const inners = ["", "false", "x", "github.event_name != 'pull_request'"];
    const suffixes = ["", "}}", "}}'"];
    let count = 0;
    for (const prefix of prefixes) {
      for (const before of spaces) {
        for (const inner of inners) {
          for (const after of spaces) {
            for (const suffix of suffixes) {
              const value = `${prefix}${before}${inner}${after}${suffix}`;
              expect(ifExpressionWhole(value), JSON.stringify(value)).toBe(ifExpression(value));
              // The same value padded to 400 characters with a run of white space inside the wrapper.
              const room = 400 - value.length;
              const padded = `${prefix}${before}${" ".repeat(Math.max(0, room))}${inner}${after}${suffix}`;
              expect(padded.length).toBeLessThanOrEqual(400);
              expect(ifExpressionWhole(padded), JSON.stringify(padded)).toBe(ifExpression(padded));
              count += 2;
            }
          }
        }
      }
    }
    expect(count).toBeGreaterThan(1000);
  }, 120_000);
});

const CI = ".github/workflows/ci.yml";
const PLAIN = [
  "name: CI",
  "on:",
  "  pull_request:",
  "jobs:",
  "  test:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: npx vitest run",
];

/** One modified workflow that gains `line` after line 6, with both copies in the test sources. */
function reportFor(line: string) {
  const head = [...PLAIN.slice(0, 6), line, ...PLAIN.slice(6)];
  const diff = [
    `diff --git a/${CI} b/${CI}`,
    "index 1111111..2222222 100644",
    `--- a/${CI}`,
    `+++ b/${CI}`,
    "@@ -6,0 +7,1 @@",
    `+${line}`,
    "",
  ].join("\n");
  const report = check({
    version: "0.1.0",
    coverage: { text: "SF:src/a.ts\nDA:1,1\nend_of_record\n", format: "lcov" },
    diff: { text: diff },
    repoRoot: "/home/runner/work/demo/demo",
    threshold: 80,
    repoFiles: ["src/a.ts", CI],
    testIntegrityMode: { input: "block" },
    testSources: {
      base: { files: [{ path: CI, text: `${PLAIN.join("\n")}\n` }], dropped: [] },
      head: { files: [{ path: CI, text: `${head.join("\n")}\n` }], dropped: [] },
    },
  });
  expectValidReport(report);
  return report.testIntegrity.signals.filter((s) => String(s.id) === "TI11");
}

describe("a 200,000-space run in an if: value (single calls, no time asserted)", () => {
  // Until CORE-1607 a condition that is no known disabling one gave nothing, even on the job that runs the tests.
  it("an unclosed expression is no disabling condition, but one the test job gained", () => {
    const line = `    if: ${OPEN} a${" ".repeat(200_000)}b`;
    const signals = reportFor(line);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ path: CI, line: 7, severity: "warn" });
    expect(signals[0]?.detail).toContain("An if: condition was added or changed on a step or job that runs tests");
  });

  it("a closed expression that reads false gives one condition warn at line 7", () => {
    const line = `    if: ${OPEN}${" ".repeat(200_000)}false }}`;
    const signals = reportFor(line);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ path: CI, line: 7, severity: "warn" });
    expect(signals[0]?.detail).toContain("An if: condition was added");
  });
});
