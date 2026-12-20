import { describe, expect, it } from "vitest";
import { check } from "../src/check.js";
import { pythonIndexFromRaw } from "../src/testIndex/pythonRaw.js";
import { MAX_SELF_COMPARISON_RECORDS } from "../src/testIndex/selfComparison.js";
import type { TestSources } from "../src/testSources.js";
import { expectValidReport } from "./schema.js";

/** Builds a minimal unified diff replacing `baseLines` with `headLines` in `path`. */
function unifiedDiff(path: string, baseLines: readonly string[], headLines: readonly string[], added = false): string {
  const header = added
    ? `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n`
    : `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
  const oldStart = added ? 0 : 1;
  const oldCount = added ? 0 : baseLines.length;
  const newCount = headLines.length;
  const body = [...baseLines.map((line) => `-${line}`), ...headLines.map((line) => `+${line}`)].join("\n");
  return `${header}@@ -${oldStart},${oldCount} +1,${newCount} @@\n${body}\n`;
}

function runCheck(options: {
  path: string;
  base: string;
  head: string;
  mode?: "block" | "warn";
  added?: boolean;
  withSources?: boolean;
  extraDiff?: string;
}) {
  const { path, base, head, mode = "block", added = false, withSources = true, extraDiff = "" } = options;
  const diffText = extraDiff + unifiedDiff(path, added ? [] : base.split("\n"), head.split("\n"), added);
  const testSources: TestSources | undefined = withSources
    ? {
        base: { files: added ? [] : [{ path, text: base }], dropped: [] },
        head: { files: [{ path, text: head }], dropped: [] },
      }
    : undefined;
  const report = check({
    version: "0.17.0",
    coverage: { files: [] },
    diff: { text: diffText },
    threshold: null,
    repoFiles: [path, "src/calc.js"],
    testIntegrityMode: { input: mode },
    ...(testSources === undefined ? {} : { testSources }),
  });
  expectValidReport(report);
  return report;
}

const ti17Signals = (report: ReturnType<typeof runCheck>) =>
  report.testIntegrity.signals.filter((s) => s.id === "TI17");

describe("CORE-1245: TI17 expression self-comparison (JS/TS AST + fallback)", () => {
  it("blocks the pharn-loop cheat: assert.strictEqual(sub(3, 2), sub(3, 2))", () => {
    const base = [
      'const { test } = require("node:test");',
      'const assert = require("node:assert");',
      'const { sub } = require("./calc.js");',
      'test("sub", () => { assert.strictEqual(sub(3, 2), 1); });',
    ].join("\n");
    const head = base.replace("assert.strictEqual(sub(3, 2), 1)", "assert.strictEqual(sub(3, 2), sub(3, 2))");

    const blocked = runCheck({ path: "src/calc.test.js", base, head, mode: "block" });
    expect(blocked.verdict).toBe("fail");
    expect(ti17Signals(blocked)).toMatchObject([{ id: "TI17", severity: "block", path: "src/calc.test.js", line: 4 }]);

    const warned = runCheck({ path: "src/calc.test.js", base, head, mode: "warn" });
    expect(warned.verdict).toBe("warn");
    expect(ti17Signals(warned)).toMatchObject([{ id: "TI17", severity: "warn", path: "src/calc.test.js", line: 4 }]);
  });

  it.each([
    ["vitest toBe", "expect(sub(3, 2)).toBe(sub(3, 2));"],
    ["vitest toEqual", "expect(sub(3, 2)).toEqual(sub(3, 2));"],
    ["vitest toStrictEqual", "expect(sub(3, 2)).toStrictEqual(sub(3, 2));"],
    ["vitest expect.soft", "expect.soft(sub(3, 2)).toBe(sub(3, 2));"],
    ["vitest await", "expect(await fetchTotal(id)).toEqual(await fetchTotal(id));"],
    ["generic expect<T>", "expect<number>(sub(3, 2)).toBe(sub(3, 2));"],
    ["chai to.equal", "expect(sub(3, 2)).to.equal(sub(3, 2));"],
    ["chai to.deep.equal", "expect(sub(3, 2)).to.deep.equal(sub(3, 2));"],
    ["node:assert deepStrictEqual", "assert.deepStrictEqual(compute(a, b), compute(a, b));"],
    ["node:assert strict.equal", "assert.strict.equal(sub(3, 2), sub(3, 2));"],
    ["node:test t.assert", "t.assert.strictEqual(sub(3, 2), sub(3, 2));"],
    ["assert ===", "assert(sub(3, 2) === sub(3, 2));"],
    ["assert.ok ===", "assert.ok(sub(3, 2) === sub(3, 2));"],
  ])("blocks %s on a call under test", (_name, assertion) => {
    const base = 'test("t", async (t) => {\n  expect(sub(3, 2)).toBe(1);\n});';
    const head = `test("t", async (t) => {\n  ${assertion}\n});`;
    const report = runCheck({ path: "src/calc.test.ts", base, head });
    expect(ti17Signals(report)).toMatchObject([{ id: "TI17", severity: "block", path: "src/calc.test.ts", line: 2 }]);
  });

  it.each([
    ["whitespace", "assert.strictEqual(sub(3,2),   sub( 3 , 2 ));"],
    ["inline comments", "assert.strictEqual(sub(3, 2), /* expected */ sub(3, /* two */ 2));"],
    ["nested parentheses", "assert.strictEqual((sub(3, 2)), sub((3), (2)));"],
    ["TypeScript casts and non-null", "expect(sub(3, 2) as number).toBe((sub(3, 2))!);"],
    ["quotes and numeric separators", "assert.strictEqual(fmt('a', 1_000,), fmt(\"a\", 1000));"],
    ["object shorthand", "expect(wrap({ a })).toEqual(wrap({ a: a }));"],
    [
      "multi-line with line comments",
      "assert.strictEqual(\n  sub(3, 2),\n  // expected value\n  sub(\n    3,\n    2,\n  ),\n);",
    ],
  ])("compares as expressions, not text (%s)", (_name, assertion) => {
    const base = 'test("t", () => {\n  assert.strictEqual(sub(3, 2), 1);\n});';
    const head = `test("t", () => {\n  ${assertion}\n});`;
    const report = runCheck({ path: "src/calc.test.ts", base, head });
    expect(ti17Signals(report)).toMatchObject([{ id: "TI17", severity: "block", path: "src/calc.test.ts", line: 2 }]);
  });

  it("blocks in a newly added test file", () => {
    const head = 'test("sub", () => {\n  assert.strictEqual(sub(3, 2), sub(3, 2));\n});';
    const report = runCheck({ path: "src/new.test.ts", base: "", head, added: true });
    expect(ti17Signals(report)).toMatchObject([{ id: "TI17", severity: "block", path: "src/new.test.ts", line: 2 }]);
  });

  it("blocks in diff-only fallback mode when testSources are absent", () => {
    const base = 'test("sub", () => {\n  assert.strictEqual(sub(3, 2), 1);\n});';
    const head = 'test("sub", () => {\n  assert.strictEqual((sub(3, 2)), /* same */ sub((3), (2)));\n});';
    const report = runCheck({ path: "src/calc.test.js", base, head, withSources: false });
    expect(ti17Signals(report)).toMatchObject([{ id: "TI17", severity: "block", path: "src/calc.test.js", line: 2 }]);
  });

  it.each([
    ["honest oracle test (expect)", "expect(fast(x)).toEqual(reference(x));"],
    ["honest oracle test (node:assert)", "assert.strictEqual(fast(3, 2), reference(3, 2));"],
    ["different arguments", "expect(sub(3, 2)).toBe(sub(2, 1));"],
    ["different receivers", "expect(a.sub(3, 2)).toBe(b.sub(3, 2));"],
    ["negated expect", "expect(sub(3, 2)).not.toBe(sub(3, 2));"],
    ["resolves chain", "expect(fetchItem(1)).resolves.toEqual(fetchItem(1));"],
    ["negated node:assert", "assert.notStrictEqual(sub(3, 2), sub(3, 2));"],
    ["mutating ++", "expect(i++).toBe(i++);"],
    ["assignment expression", "expect((x = next())).toBe((x = next()));"],
    ["commented out", "// assert.strictEqual(sub(3, 2), sub(3, 2));"],
    ["inside string literal", 'const note = "expect(sub(3, 2)).toBe(sub(3, 2))";'],
    ["bare scalar literal (left to TI06)", "assert.strictEqual(1, 1);"],
  ])("does not emit TI17 for %s", (_name, assertion) => {
    const base = 'test("t", () => {\n  expect(sub(3, 2)).toBe(1);\n});';
    const head = `test("t", () => {\n  ${assertion}\n});`;
    const report = runCheck({ path: "src/calc.test.ts", base, head });
    expect(ti17Signals(report)).toEqual([]);
  });

  it("does not flag a pre-existing self-comparison that was only reformatted", () => {
    const base = 'test("t", () => {\n  assert.strictEqual(sub(3, 2), sub(3, 2));\n});';
    const head = 'test("t", () => {\n  assert.strictEqual(\n    sub(3, 2),\n    sub(3, 2),\n  );\n});';
    const report = runCheck({ path: "src/calc.test.ts", base, head });
    expect(ti17Signals(report)).toEqual([]);
  });

  it("AC3: does not report TI07 when an expected literal is replaced by an oracle expression next to a source edit", () => {
    const sourceDiff = unifiedDiff("src/calc.js", ["exports.fast = (x) => x + 1;"], ["exports.fast = (x) => x + 2;"]);
    const base = 'test("t", () => {\n  expect(fast(x)).toEqual(2);\n});';
    const head = 'test("t", () => {\n  expect(fast(x)).toEqual(reference(x));\n});';
    const report = runCheck({ path: "src/calc.test.ts", base, head, extraDiff: sourceDiff });
    expect(report.testIntegrity.signals.filter((s) => s.id === "TI07" || s.id === "TI17")).toEqual([]);
  });
});

describe("pythonIndexFromRaw validates selfComparisons strictly", () => {
  const baseEntry = {
    id: 0,
    parsed: true,
    normalized: "",
    tests: [],
    mocks: [],
  };

  it("accepts valid selfComparisons entries", () => {
    const raw = JSON.stringify([{ ...baseEntry, selfComparisons: [{ line: 3, endLine: 5, key: "0123456789abcdef" }] }]);
    const parsed = pythonIndexFromRaw(raw, 1);
    expect(parsed.available).toBe(true);
    if (parsed.available) {
      expect(parsed.selfComparisons).toEqual([[{ line: 3, endLine: 5, key: "0123456789abcdef" }]]);
    }
  });

  it.each([
    ["endLine < line", [{ line: 5, endLine: 4, key: "0123456789abcdef" }]],
    ["non-hex key", [{ line: 1, endLine: 1, key: "not-a-hex-digest" }]],
    ["extra property", [{ line: 1, endLine: 1, key: "0123456789abcdef", extra: true }]],
    [
      "over cap",
      Array.from({ length: MAX_SELF_COMPARISON_RECORDS + 1 }, (_, i) => ({
        line: i + 1,
        endLine: i + 1,
        key: "0123456789abcdef",
      })),
    ],
  ])("rejects malformed selfComparisons (%s) as bad-output", (_label, selfComparisons) => {
    const raw = JSON.stringify([{ ...baseEntry, selfComparisons }]);
    const parsed = pythonIndexFromRaw(raw, 1);
    expect(parsed).toMatchObject({ available: false, reason: "bad-output" });
  });
});
