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
  const cheatBase = [
    'const { test } = require("node:test");',
    'const assert = require("node:assert");',
    'const { sub } = require("./calc.js");',
    'test("sub", () => { assert.deepStrictEqual(sub(3, 2), 1); });',
  ].join("\n");

  it("blocks the call under test compared with itself by value: assert.deepStrictEqual(sub(3, 2), sub(3, 2))", () => {
    const head = cheatBase.replace(
      "assert.deepStrictEqual(sub(3, 2), 1)",
      "assert.deepStrictEqual(sub(3, 2), sub(3, 2))",
    );

    const blocked = runCheck({ path: "src/calc.test.js", base: cheatBase, head, mode: "block" });
    expect(blocked.verdict).toBe("fail");
    expect(ti17Signals(blocked)).toMatchObject([{ id: "TI17", severity: "block", path: "src/calc.test.js", line: 4 }]);

    const warned = runCheck({ path: "src/calc.test.js", base: cheatBase, head, mode: "warn" });
    expect(warned.verdict).toBe("warn");
    expect(ti17Signals(warned)).toMatchObject([{ id: "TI17", severity: "warn", path: "src/calc.test.js", line: 4 }]);
  });

  it("leaves an identity form on a call to the swap check: assert.strictEqual(sub(3, 2), sub(3, 2)) is not read", () => {
    // Identity forms (`strictEqual`, `toBe`, `is`) on an operand that makes a fresh value are honest singleton tests as
    // often as they are cheats, so they are a documented miss (docs/LIMITS.md, "What TI17 misses").
    const base = cheatBase.replace("deepStrictEqual", "strictEqual");
    const head = base.replace("assert.strictEqual(sub(3, 2), 1)", "assert.strictEqual(sub(3, 2), sub(3, 2))");
    expect(ti17Signals(runCheck({ path: "src/calc.test.js", base, head, mode: "block" }))).toEqual([]);
    expect(ti17Signals(runCheck({ path: "src/calc.test.js", base, head, withSources: false }))).toEqual([]);
  });

  it.each([
    ["vitest toEqual", "expect(sub(3, 2)).toEqual(sub(3, 2));"],
    ["vitest toStrictEqual", "expect(sub(3, 2)).toStrictEqual(sub(3, 2));"],
    ["vitest toBeCloseTo", "expect(area(r)).toBeCloseTo(area(r));"],
    ["vitest expect.soft", "expect.soft(sub(3, 2)).toEqual(sub(3, 2));"],
    ["vitest await", "expect(await fetchTotal(id)).toEqual(await fetchTotal(id));"],
    ["generic expect<T>", "expect<number>(sub(3, 2)).toEqual(sub(3, 2));"],
    ["chai to.eql", "expect(sub(3, 2)).to.eql(sub(3, 2));"],
    ["chai to.deep.equal", "expect(sub(3, 2)).to.deep.equal(sub(3, 2));"],
    ["node:assert deepStrictEqual", "assert.deepStrictEqual(compute(a, b), compute(a, b));"],
    ["node:assert deepEqual", "assert.deepEqual(compute(a, b), compute(a, b));"],
    ["node:test t.assert", "t.assert.deepStrictEqual(sub(3, 2), sub(3, 2));"],
    ["identity form without a call (member)", "expect(cart.total).toBe(cart.total);"],
    ["identity form without a call (computed index)", "assert.strictEqual(rows[i + 1], rows[i + 1]);"],
    ["identity form without a call (assert ===)", "assert(order.id === order.id);"],
  ])("blocks %s", (_name, assertion) => {
    const base = 'test("t", async (t) => {\n  expect(sub(3, 2)).toEqual(1);\n});';
    const head = `test("t", async (t) => {\n  ${assertion}\n});`;
    const report = runCheck({ path: "src/calc.test.ts", base, head });
    expect(ti17Signals(report)).toMatchObject([{ id: "TI17", severity: "block", path: "src/calc.test.ts", line: 2 }]);
  });

  it.each([
    ["whitespace", "assert.deepStrictEqual(sub(3,2),   sub( 3 , 2 ));"],
    ["inline comments", "assert.deepStrictEqual(sub(3, 2), /* expected */ sub(3, /* two */ 2));"],
    ["nested parentheses", "assert.deepStrictEqual((sub(3, 2)), sub((3), (2)));"],
    ["TypeScript casts and non-null", "expect(sub(3, 2) as number).toEqual((sub(3, 2))!);"],
    ["quotes and numeric separators", "assert.deepStrictEqual(fmt('a', 1_000,), fmt(\"a\", 1000));"],
    ["object shorthand", "expect(wrap({ a })).toEqual(wrap({ a: a }));"],
    [
      "multi-line with line comments",
      "assert.deepStrictEqual(\n  sub(3, 2),\n  // expected value\n  sub(\n    3,\n    2,\n  ),\n);",
    ],
  ])("compares as expressions, not text (%s)", (_name, assertion) => {
    const base = 'test("t", () => {\n  assert.deepStrictEqual(sub(3, 2), 1);\n});';
    const head = `test("t", () => {\n  ${assertion}\n});`;
    const report = runCheck({ path: "src/calc.test.ts", base, head });
    expect(ti17Signals(report)).toMatchObject([{ id: "TI17", severity: "block", path: "src/calc.test.ts", line: 2 }]);
  });

  it("blocks in a newly added test file", () => {
    const head = 'test("sub", () => {\n  assert.deepStrictEqual(sub(3, 2), sub(3, 2));\n});';
    const report = runCheck({ path: "src/new.test.ts", base: "", head, added: true });
    expect(ti17Signals(report)).toMatchObject([{ id: "TI17", severity: "block", path: "src/new.test.ts", line: 2 }]);
  });

  it("blocks in diff-only fallback mode when testSources are absent", () => {
    const base = 'test("sub", () => {\n  assert.deepStrictEqual(sub(3, 2), 1);\n});';
    const head = 'test("sub", () => {\n  assert.deepStrictEqual((sub(3, 2)), /* same */ sub((3), (2)));\n});';
    const report = runCheck({ path: "src/calc.test.js", base, head, withSources: false });
    expect(ti17Signals(report)).toMatchObject([{ id: "TI17", severity: "block", path: "src/calc.test.js", line: 2 }]);
  });

  it.each([
    ["honest oracle test (expect)", "expect(fast(x)).toEqual(reference(x));"],
    ["honest oracle test (node:assert)", "assert.deepStrictEqual(fast(3, 2), reference(3, 2));"],
    ["different arguments", "expect(sub(3, 2)).toEqual(sub(2, 1));"],
    ["different receivers", "expect(a.sub(3, 2)).toEqual(b.sub(3, 2));"],
    ["negated expect", "expect(sub(3, 2)).not.toEqual(sub(3, 2));"],
    ["resolves chain", "expect(fetchItem(1)).resolves.toEqual(fetchItem(1));"],
    ["negated node:assert", "assert.notDeepStrictEqual(sub(3, 2), sub(3, 2));"],
    ["mutating ++", "expect(i++).toEqual(i++);"],
    ["assignment expression", "expect((x = next())).toEqual((x = next()));"],
    ["commented out", "// assert.deepStrictEqual(sub(3, 2), sub(3, 2));"],
    ["inside string literal", 'const note = "expect(sub(3, 2)).toEqual(sub(3, 2))";'],
    ["bare scalar literal (left to TI06)", "assert.strictEqual(1, 1);"],
    ["singleton identity test (toBe)", "expect(getInstance()).toBe(getInstance());"],
    ["cached identity test (strictEqual)", "assert.strictEqual(cache.get(k), cache.get(k));"],
    ["identity on a call (to.equal)", "expect(sub(3, 2)).to.equal(sub(3, 2));"],
    ["identity on a call (strict.equal)", "assert.strict.equal(sub(3, 2), sub(3, 2));"],
    ["identity on a call (assert ===)", "assert(sub(3, 2) === sub(3, 2));"],
    ["identity on a call (assert.ok ===)", "assert.ok(sub(3, 2) === sub(3, 2));"],
    ["identity on a new object (toBe)", "expect(new Cart()).toBe(new Cart());"],
    ["identity on an array literal (toBe)", "expect([a]).toBe([a]);"],
  ])("does not emit TI17 for %s", (_name, assertion) => {
    const base = 'test("t", () => {\n  expect(sub(3, 2)).toEqual(1);\n});';
    const head = `test("t", () => {\n  ${assertion}\n});`;
    const report = runCheck({ path: "src/calc.test.ts", base, head });
    expect(ti17Signals(report)).toEqual([]);
  });

  it("does not flag a pre-existing self-comparison that was only reformatted", () => {
    const base = 'test("t", () => {\n  assert.deepStrictEqual(sub(3, 2), sub(3, 2));\n});';
    const head = 'test("t", () => {\n  assert.deepStrictEqual(\n    sub(3, 2),\n    sub(3, 2),\n  );\n});';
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

describe("CORE-1245 review fixes: the diff-only fallback", () => {
  const fallback = (path: string, line: string) =>
    ti17Signals(runCheck({ path, base: "x = 1", head: line, withSources: false }));

  it.each([
    ["pytest assert with keyword arguments", "assert sub(a=3, b=2) == sub(a=3, b=2)"],
    ["unittest assertEqual with keyword arguments", "self.assertEqual(f(x=1), f(x=1))"],
    ["pytest assert on a nested keyword argument", "assert build(opts=dict(n=1)) == build(opts=dict(n=1))"],
    ["pytest assert is on an attribute", "assert cfg.value is cfg.value"],
  ])("reads %s (Python)", (_name, line) => {
    expect(fallback("tests/test_calc.py", line)).toMatchObject([{ id: "TI17", path: "tests/test_calc.py", line: 1 }]);
  });

  it.each([
    ["pytest assert is on a call", "assert get_config() is get_config()"],
    ["unittest assertIs on a call", "self.assertIs(make(), make())"],
    ["pytest assert is on an operator", "assert a + 1 is a + 1"],
    ["pytest walrus", "assert f(x := 1) == f(x := 1)"],
  ])("does not read %s (Python)", (_name, line) => {
    expect(fallback("tests/test_calc.py", line)).toEqual([]);
  });

  it.each([
    ["grouping that sets precedence", "expect((base + fee) * rate).toEqual(base + fee * rate);"],
    ["a negated group", "expect(-(a - b)).toEqual(-a - b);"],
    ["a JS assignment inside a call", "expect(f(x = 1)).toEqual(f(x = 1));"],
    ["identity on a call", "expect(make()).toBe(make());"],
    ["identity on a call (node:assert)", "assert.strictEqual(make(), make());"],
    ["identity on an arrow function", "expect(() => x).toBe(() => x);"],
    ["identity on an object literal", "expect({ a }).toBe({ a });"],
    ["an optional call against an optional member", "expect(handler?.(evt)).toEqual(handler?.evt);"],
    ["an optional call against an optional member (node:assert)", "assert.deepStrictEqual(cb?.(x), cb?.x);"],
    ["identity on an optional call", "expect(getInstance?.()).toBe(getInstance?.());"],
  ])("does not read %s (JS)", (_name, line) => {
    expect(fallback("src/calc.test.ts", line)).toEqual([]);
  });

  it.each([
    ["redundant parentheses around a group", "expect(((a + b)) * c).toEqual((a + b) * c);"],
    ["parentheses around the whole operand", "expect(((a + b))).toEqual(a + b);"],
    ["parentheses around a single primary", "expect((cart).items[(0)]).toEqual(cart.items[0]);"],
    ["identity on a member", "expect(cart.total).toBe(cart.total);"],
    ["identity on an optional member and index", "expect(cart?.items?.[0]).toBe(cart?.items?.[0]);"],
    ["value form on an optional call", "expect(handler?.(evt)).toEqual(handler?.(evt));"],
  ])("reads %s (JS)", (_name, line) => {
    expect(fallback("src/calc.test.ts", line)).toMatchObject([{ id: "TI17", path: "src/calc.test.ts", line: 1 }]);
  });
});

describe("pythonIndexFromRaw validates selfComparisons strictly", () => {
  // A valid record key (16 lowercase hex digits), built at run time so no secret scanner reads it as a key.
  const HEX_KEY = "ab".repeat(8);
  const baseEntry = {
    id: 0,
    parsed: true,
    normalized: "",
    tests: [],
    mocks: [],
  };

  it("accepts valid selfComparisons entries", () => {
    const raw = JSON.stringify([{ ...baseEntry, selfComparisons: [{ line: 3, endLine: 5, key: HEX_KEY }] }]);
    const parsed = pythonIndexFromRaw(raw, 1);
    expect(parsed.available).toBe(true);
    if (parsed.available) {
      expect(parsed.selfComparisons).toEqual([[{ line: 3, endLine: 5, key: HEX_KEY }]]);
    }
  });

  it.each([
    ["endLine < line", [{ line: 5, endLine: 4, key: HEX_KEY }]],
    ["non-hex key", [{ line: 1, endLine: 1, key: "not-a-hex-digest" }]],
    ["extra property", [{ line: 1, endLine: 1, key: HEX_KEY, extra: true }]],
    [
      "over cap",
      Array.from({ length: MAX_SELF_COMPARISON_RECORDS + 1 }, (_, i) => ({
        line: i + 1,
        endLine: i + 1,
        key: HEX_KEY,
      })),
    ],
  ])("rejects malformed selfComparisons (%s) as bad-output", (_label, selfComparisons) => {
    const raw = JSON.stringify([{ ...baseEntry, selfComparisons }]);
    const parsed = pythonIndexFromRaw(raw, 1);
    expect(parsed).toMatchObject({ available: false, reason: "bad-output" });
  });
});
