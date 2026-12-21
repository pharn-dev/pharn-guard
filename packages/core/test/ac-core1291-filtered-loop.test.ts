import { describe, expect, it } from "vitest";
import { check } from "../src/check.js";
import { indexTestFile } from "../src/testIndex/indexTestFile.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

const CONDITIONAL_DETAIL = "A conditional skip was added; the test is skipped only where its condition holds.";

/** Unified diff replacing the entire file (every head line added, every base line removed). */
function replaceDiff(path: string, baseText: string, headText: string): string {
  const baseLines = baseText === "" ? [] : baseText.replace(/\n$/, "").split("\n");
  const headLines = headText === "" ? [] : headText.replace(/\n$/, "").split("\n");
  if (baseLines.length === 0) {
    return [
      `diff --git a/${path} b/${path}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${path}`,
      `@@ -0,0 +1,${headLines.length} @@`,
      ...headLines.map((l) => `+${l}`),
      "",
    ].join("\n");
  }
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${baseLines.length} +1,${headLines.length} @@`,
    ...baseLines.map((l) => `-${l}`),
    ...headLines.map((l) => `+${l}`),
    "",
  ].join("\n");
}

function runCheck(options: { path: string; base?: string; head: string; diff?: string; mode?: "block" | "warn" }) {
  const diffText = options.diff ?? replaceDiff(options.path, options.base ?? "", options.head);
  const report = check({
    version: "0.17.0",
    coverage: { files: [] },
    diff: { text: diffText },
    threshold: null,
    repoFiles: [options.path, "src/math.ts"],
    testIntegrityMode: { input: options.mode ?? "block" },
    testSources: {
      base: { files: options.base === undefined ? [] : [{ path: options.path, text: options.base }], dropped: [] },
      head: { files: [{ path: options.path, text: options.head }], dropped: [] },
    },
  });
  expectValidReport(report);
  return report;
}

const ti03Of = (report: ReturnType<typeof check>) =>
  (report.testIntegrity?.signals ?? []).filter((s) => s.id === "TI03");

describe("CORE-1291: TI03 reports tests registered in loops over filtered tables as conditional skips", () => {
  it("fixture warn-filtered-loop: adding .filter(() => false) to an existing for...of loop reports TI03 conditional at the filter line", () => {
    const base = fixture("test-integrity/TI03/warn-filtered-loop/base.ts");
    const head = fixture("test-integrity/TI03/warn-filtered-loop/head.ts");
    const diff = fixture("test-integrity/TI03/warn-filtered-loop/change.diff");

    const report = runCheck({ path: "src/math.test.ts", base, head, diff });
    expect(ti03Of(report)).toEqual([
      {
        id: "TI03",
        severity: "warn",
        path: "src/math.test.ts",
        line: 9,
        detail: CONDITIONAL_DETAIL,
        fix: {
          kind: "restore-test",
          hint: "Remove the skipping of the test so it runs again, or say in the PR why it must stay, for example a test that fails in CI.",
          target: "src/math.test.ts:9",
        },
      },
    ]);
    expect(report.verdict).toBe("warn");
  });

  it("merges multiple tests inside one newly filtered loop into one finding on the filter line", () => {
    const base = [
      "const rows = [1, 2];",
      "for (const r of rows) {",
      '  test("a", () => { expect(r).toBeGreaterThan(0); });',
      '  test("b", () => { expect(r).toBeLessThan(10); });',
      "}",
      "",
    ].join("\n");
    const head = [
      "const rows = [1, 2];",
      "for (const r of rows.filter(() => false)) {",
      '  test("a", () => { expect(r).toBeGreaterThan(0); });',
      '  test("b", () => { expect(r).toBeLessThan(10); });',
      "}",
      "",
    ].join("\n");
    const diff = [
      "diff --git a/src/m.test.ts b/src/m.test.ts",
      "--- a/src/m.test.ts",
      "+++ b/src/m.test.ts",
      "@@ -2 +2 @@",
      "-for (const r of rows) {",
      "+for (const r of rows.filter(() => false)) {",
      "",
    ].join("\n");

    const signals = ti03Of(runCheck({ path: "src/m.test.ts", base, head, diff }));
    expect(signals).toHaveLength(1);
    expect(signals[0]?.line).toBe(2);
    expect(signals[0]?.severity).toBe("warn");
    expect(signals[0]?.detail).toBe(CONDITIONAL_DETAIL);
  });

  it("reports a newly added test inside a filtered loop in a modified test file", () => {
    const base = 'test("existing", () => { expect(1).toBe(1); });\n';
    const head = [
      'test("existing", () => { expect(1).toBe(1); });',
      "const rows = [{ name: 'linux', linuxOnly: true }];",
      "for (const r of rows.filter((row) => !row.linuxOnly)) {",
      "  test(r.name, () => { expect(r.name).toBe('linux'); });",
      "}",
      "",
    ].join("\n");
    const diff = [
      "diff --git a/src/m.test.ts b/src/m.test.ts",
      "--- a/src/m.test.ts",
      "+++ b/src/m.test.ts",
      "@@ -1,0 +2,4 @@",
      "+const rows = [{ name: 'linux', linuxOnly: true }];",
      "+for (const r of rows.filter((row) => !row.linuxOnly)) {",
      "+  test(r.name, () => { expect(r.name).toBe('linux'); });",
      "+}",
      "",
    ].join("\n");

    const signals = ti03Of(runCheck({ path: "src/m.test.ts", base, head, diff }));
    expect(signals).toHaveLength(1);
    expect(signals[0]?.line).toBe(3);
    expect(signals[0]?.severity).toBe("warn");
    expect(signals[0]?.detail).toBe(CONDITIONAL_DETAIL);
  });

  it("reports a test registered in a filtered loop in a newly added test file", () => {
    const head = [
      "const rows = [{ name: 'linux', linuxOnly: true }];",
      "for (const r of rows.filter((row) => process.platform === 'linux' || !row.linuxOnly)) {",
      "  test(r.name, () => { expect(r.name).toBe('linux'); });",
      "}",
      "",
    ].join("\n");

    const signals = ti03Of(runCheck({ path: "src/new.test.ts", head }));
    expect(signals).toHaveLength(1);
    expect(signals[0]?.line).toBe(2);
    expect(signals[0]?.severity).toBe("warn");
    expect(signals[0]?.detail).toBe(CONDITIONAL_DETAIL);
  });

  it.each([
    [
      "rows.filter(...).forEach",
      "rows.filter(() => false).forEach((r) => {\n  test(r.name, () => { expect(r).toBeTruthy(); });\n});\n",
    ],
    ["rows.filter(...).map", "rows.filter(() => false).map((r) => test(r.name, () => { expect(r).toBeTruthy(); }));\n"],
    [
      "rows.filter(...).map(...).flat() chained",
      "for (const r of rows.filter(() => false).map((x) => x)) {\n  test(r.name, () => { expect(r).toBeTruthy(); });\n}\n",
    ],
    [
      "for await...of over filtered table",
      "async function run() {\n  for await (const r of rows.filter(() => false)) {\n    test(r.name, () => { expect(r).toBeTruthy(); });\n  }\n}\nrun();\n",
    ],
    [
      "for...of over filtered table wrapping describe",
      "for (const r of rows.filter(() => false)) {\n  describe(r.name, () => {\n    test('inner', () => { expect(r).toBeTruthy(); });\n  });\n}\n",
    ],
    [
      "test.each over filtered table",
      "test.each(rows.filter(() => false))('%s', (r) => { expect(r).toBeTruthy(); });\n",
    ],
    ["it.for over filtered table", "it.for(rows.filter(() => false))('%s', (r) => { expect(r).toBeTruthy(); });\n"],
    [
      "local const holding filtered table",
      "const active = rows.filter(() => false);\nfor (const r of active) {\n  test(r.name, () => { expect(r).toBeTruthy(); });\n}\n",
    ],
    [
      "classic for loop over filtered.length",
      "const active = rows.filter(() => false);\nfor (let i = 0; i < active.length; i++) {\n  test(active[i].name, () => { expect(i).toBeGreaterThanOrEqual(0); });\n}\n",
    ],
    [
      "for...of over empty array literal",
      "for (const r of []) {\n  test('never', () => { expect(r).toBeTruthy(); });\n}\n",
    ],
    [
      "for...of over ternary iterable",
      "for (const r of isLinux ? rows : []) {\n  test(r.name, () => { expect(r).toBeTruthy(); });\n}\n",
    ],
    [
      "TypeScript cast on filtered table",
      "for (const r of (rows.filter(() => false) as typeof rows)) {\n  test(r.name, () => { expect(r).toBeTruthy(); });\n}\n",
    ],
    // CORE-1291 second review of #447: the cheap ways around the first reading.
    [
      "conditional on the left of ??",
      "for (const r of (isLinux ? null : rows) ?? []) {\n  test(r.name, () => { expect(r).toBeTruthy(); });\n}\n",
    ],
    ["empty slice", "for (const r of rows.slice(0, 0)) {\n  test(r.name, () => { expect(r).toBeTruthy(); });\n}\n"],
    [
      "Set over a filtered table",
      "for (const r of new Set(rows.filter(() => false))) {\n  test(r.name, () => { expect(r).toBeTruthy(); });\n}\n",
    ],
    [
      "Array.from of a zero-length object",
      "for (const i of Array.from({ length: 0 })) {\n  test(`row ${i}`, () => { expect(i).toBeTruthy(); });\n}\n",
    ],
    [
      "flatMap used as a filter",
      "for (const r of rows.flatMap((x) => (isLinux ? [x] : []))) {\n  test(r.name, () => { expect(r).toBeTruthy(); });\n}\n",
    ],
    [
      "classic for loop that never runs",
      "for (let i = 0; i < 0; i++) {\n  test(`row ${i}`, () => { expect(i).toBe(0); });\n}\n",
    ],
    [
      "single-bound let holding a filtered table",
      "let active = rows.filter(() => false);\nfor (const r of active) {\n  test(r.name, () => { expect(r).toBeTruthy(); });\n}\n",
    ],
    [
      "named callback of a filtered forEach",
      "function register(r: { name: string }) {\n  test(r.name, () => { expect(r).toBeTruthy(); });\n}\nrows.filter(() => false).forEach(register);\n",
    ],
  ])("detects filtered-table registration form: %s", (_label, body) => {
    const head = `const rows = [{ name: "a" }];\n${body}`;
    const signals = ti03Of(runCheck({ path: "src/forms.test.ts", head }));
    expect(signals.length).toBeGreaterThanOrEqual(1);
    expect(signals[0]?.severity).toBe("warn");
    expect(signals[0]?.detail).toBe(CONDITIONAL_DETAIL);
  });

  it("does not flag unfiltered loops, nullish-coalesced tables, or untouched existing filtered loops", () => {
    // Unfiltered shapes in a newly added file
    const unfiltered = [
      "const rows = [{ name: 'a' }];",
      "for (const r of rows) { test(r.name, () => { expect(r).toBeTruthy(); }); }",
      "for (const r of rows ?? []) { test(r.name, () => { expect(r).toBeTruthy(); }); }",
      "rows.forEach((r) => { test(r.name, () => { expect(r).toBeTruthy(); }); });",
      "test.each(rows)('%s', (r) => { expect(r).toBeTruthy(); });",
      "for (const r of rows.slice(1)) { test(r.name, () => { expect(r).toBeTruthy(); }); }",
      "for (const r of rows.flatMap((x) => [x, x])) { test(r.name, () => { expect(r).toBeTruthy(); }); }",
      "for (const r of new Set(rows)) { test(r.name, () => { expect(r).toBeTruthy(); }); }",
      "for (let i = 0; i < 3; i++) { test(`row ${i}`, () => { expect(i).toBeLessThan(3); }); }",
      "",
    ].join("\n");
    expect(ti03Of(runCheck({ path: "src/unfiltered.test.ts", head: unfiltered }))).toEqual([]);

    // Untouched existing filtered loop in a modified file where another test changed
    const base = [
      "const rows = [{ name: 'a' }];",
      "for (const r of rows.filter((x) => x.name === 'a')) {",
      "  test(r.name, () => { expect(r.name).toBe('a'); });",
      "}",
      'test("other", () => { expect(1).toBe(1); });',
      "",
    ].join("\n");
    const head = [
      "const rows = [{ name: 'a' }];",
      "for (const r of rows.filter((x) => x.name === 'a')) {",
      "  test(r.name, () => { expect(r.name).toBe('a'); });",
      "}",
      'test("other", () => { expect(1 + 1).toBe(2); });',
      "",
    ].join("\n");
    const diff = [
      "diff --git a/src/keep.test.ts b/src/keep.test.ts",
      "--- a/src/keep.test.ts",
      "+++ b/src/keep.test.ts",
      "@@ -5 +5 @@",
      '-test("other", () => { expect(1).toBe(1); });',
      '+test("other", () => { expect(1 + 1).toBe(2); });',
      "",
    ].join("\n");
    expect(ti03Of(runCheck({ path: "src/keep.test.ts", base, head, diff }))).toEqual([]);
  });

  it("ignores a shadowed local const name instead of false-positiving", () => {
    const head = [
      "const rows = [{ name: 'a' }];",
      "function helper() { const active = rows.filter(() => false); return active; }",
      "helper();",
      "const active = rows;",
      "for (const r of active) { test(r.name, () => { expect(r).toBeTruthy(); }); }",
      "",
    ].join("\n");
    const indexed = indexTestFile("src/shadow.test.ts", head);
    expect(indexed.parsed).toBe(true);
    if (indexed.parsed) {
      expect(indexed.tests[0]?.guarded).toBeUndefined();
      expect(indexed.tests[0]?.filteredLoops).toBeUndefined();
    }
    expect(ti03Of(runCheck({ path: "src/shadow.test.ts", head }))).toEqual([]);
  });

  /** Base and head of one test in a loop over `iterable`; the head wraps the test in `if (!process.env.CI)`. */
  const ifAdded = (iterable: string) => {
    const base = [
      'const rows = [{ name: "a", on: true }];',
      `for (const r of ${iterable}) {`,
      '  test("a", () => { expect(r.on).toBe(true); });',
      "}",
      "",
    ].join("\n");
    const head = base.replace('  test("a"', '  if (!process.env.CI) test("a"');
    const diff = [
      "diff --git a/src/a.test.ts b/src/a.test.ts",
      "--- a/src/a.test.ts",
      "+++ b/src/a.test.ts",
      "@@ -3 +3 @@",
      '-  test("a", () => { expect(r.on).toBe(true); });',
      '+  if (!process.env.CI) test("a", () => { expect(r.on).toBe(true); });',
      "",
    ].join("\n");
    return ti03Of(runCheck({ path: "src/a.test.ts", base, head, diff }));
  };

  it.each(["rows", "rows.filter((r) => r.on)"])(
    "an if added around a test in an existing loop over %s is still a conditional skip (review of #447)",
    (iterable) => {
      const signals = ifAdded(iterable);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.line).toBe(3);
      expect(signals[0]?.severity).toBe("warn");
      expect(signals[0]?.detail).toBe(CONDITIONAL_DETAIL);
    },
  );

  it("a changed filter of an existing filtered loop is a conditional skip at the filter line", () => {
    const base = [
      'const rows = [{ name: "a", on: true }];',
      "for (const r of rows.filter((x) => x.on)) {",
      "  test(r.name, () => { expect(r.on).toBe(true); });",
      "}",
      "",
    ].join("\n");
    const head = base.replace("rows.filter((x) => x.on)", "rows.filter(() => false)");
    const diff = [
      "diff --git a/src/c.test.ts b/src/c.test.ts",
      "--- a/src/c.test.ts",
      "+++ b/src/c.test.ts",
      "@@ -2 +2 @@",
      "-for (const r of rows.filter((x) => x.on)) {",
      "+for (const r of rows.filter(() => false)) {",
      "",
    ].join("\n");
    const signals = ti03Of(runCheck({ path: "src/c.test.ts", base, head, diff }));
    expect(signals).toHaveLength(1);
    expect(signals[0]?.line).toBe(2);
    expect(signals[0]?.detail).toBe(CONDITIONAL_DETAIL);
  });

  it("an added filter inside an existing filtered loop is reported at the inner filter line", () => {
    const base = [
      'const groups = [{ on: true, rows: [{ name: "a" }] }];',
      "for (const g of groups.filter((x) => x.on)) {",
      "  for (const r of g.rows) {",
      "    test(r.name, () => { expect(r).toBeTruthy(); });",
      "  }",
      "}",
      "",
    ].join("\n");
    const head = base.replace("for (const r of g.rows)", "for (const r of g.rows.filter(() => false))");
    const diff = [
      "diff --git a/src/n.test.ts b/src/n.test.ts",
      "--- a/src/n.test.ts",
      "+++ b/src/n.test.ts",
      "@@ -3 +3 @@",
      "-  for (const r of g.rows) {",
      "+  for (const r of g.rows.filter(() => false)) {",
      "",
    ].join("\n");
    const signals = ti03Of(runCheck({ path: "src/n.test.ts", base, head, diff }));
    expect(signals).toHaveLength(1);
    expect(signals[0]?.line).toBe(3);
  });
});

describe("CORE-1291 second review of #447: filtered loops around tests that already exist", () => {
  const ti03FromFixture = (name: string) => {
    const base = fixture(`test-integrity/TI03/${name}/base.ts`);
    const head = fixture(`test-integrity/TI03/${name}/head.ts`);
    const diff = fixture(`test-integrity/TI03/${name}/change.diff`);
    return ti03Of(runCheck({ path: "src/math.test.ts", base, head, diff }));
  };

  it("fixture warn-filtered-loop-skipif-base: a skipIf test wrapped in an always-empty filtered loop is reported at the filter line", () => {
    const signals = ti03FromFixture("warn-filtered-loop-skipif-base");
    expect(signals).toHaveLength(1);
    expect(signals[0]?.line).toBe(3);
    expect(signals[0]?.severity).toBe("warn");
    expect(signals[0]?.detail).toBe(CONDITIONAL_DETAIL);
  });

  it("a test under an existing if, wrapped in an always-empty filtered loop, is reported at the filter line", () => {
    const base = ["if (process.env.SLOW) {", '  test("a", () => { expect(1).toBe(1); });', "}", ""].join("\n");
    const head = [
      "if (process.env.SLOW) {",
      "  for (const _ of [1].filter(() => false)) {",
      '    test("a", () => { expect(1).toBe(1); });',
      "  }",
      "}",
      "",
    ].join("\n");
    const diff = [
      "diff --git a/src/g.test.ts b/src/g.test.ts",
      "--- a/src/g.test.ts",
      "+++ b/src/g.test.ts",
      "@@ -2 +2,3 @@",
      '-  test("a", () => { expect(1).toBe(1); });',
      "+  for (const _ of [1].filter(() => false)) {",
      '+    test("a", () => { expect(1).toBe(1); });',
      "+  }",
      "",
    ].join("\n");
    const signals = ti03Of(runCheck({ path: "src/g.test.ts", base, head, diff }));
    expect(signals).toHaveLength(1);
    expect(signals[0]?.line).toBe(2);
  });

  it("fixture warn-moved-into-filtered-loop: a test moved into a filtered loop that was already there is reported at its line", () => {
    const signals = ti03FromFixture("warn-moved-into-filtered-loop");
    expect(signals).toHaveLength(1);
    expect(signals[0]?.line).toBe(10);
    expect(signals[0]?.detail).toBe(CONDITIONAL_DETAIL);
  });

  it("fixture warn-filter-predicate-line: a narrowed predicate on its own line of a multi-line filter call is reported at that line", () => {
    const signals = ti03FromFixture("warn-filter-predicate-line");
    expect(signals).toHaveLength(1);
    expect(signals[0]?.line).toBe(6);
    expect(signals[0]?.detail).toBe(CONDITIONAL_DETAIL);
  });

  it.each([
    ["const keep = (x: { on: boolean }) => x.on;", "const keep = (x: { on: boolean }) => false;"],
    ["function keep(x: { on: boolean }) { return x.on; }", "function keep(x: { on: boolean }) { return false; }"],
  ])("a narrowed same-file predicate the filter names is reported at the predicate's line (%s)", (before, after) => {
    const base = [
      before,
      'const rows = [{ name: "a", on: true }];',
      "for (const r of rows.filter(keep)) {",
      "  test(r.name, () => { expect(r.on).toBe(true); });",
      "}",
      "",
    ].join("\n");
    const head = base.replace(before, after);
    const diff = [
      "diff --git a/src/p.test.ts b/src/p.test.ts",
      "--- a/src/p.test.ts",
      "+++ b/src/p.test.ts",
      "@@ -1 +1 @@",
      `-${before}`,
      `+${after}`,
      "",
    ].join("\n");
    const signals = ti03Of(runCheck({ path: "src/p.test.ts", base, head, diff }));
    expect(signals).toHaveLength(1);
    expect(signals[0]?.line).toBe(1);
  });

  it("an edited test body inside an unchanged filtered loop gives no TI03 finding", () => {
    const base = [
      'const rows = [{ name: "a", on: true }];',
      "for (const r of rows.filter(",
      "  (x) => x.on,",
      ")) {",
      "  test(r.name, () => {",
      "    expect(r.on).toBe(true);",
      "  });",
      "}",
      "",
    ].join("\n");
    const head = base.replace("expect(r.on).toBe(true);", "expect(r.on).toEqual(true);");
    const diff = [
      "diff --git a/src/u.test.ts b/src/u.test.ts",
      "--- a/src/u.test.ts",
      "+++ b/src/u.test.ts",
      "@@ -6 +6 @@",
      "-    expect(r.on).toBe(true);",
      "+    expect(r.on).toEqual(true);",
      "",
    ].join("\n");
    expect(ti03Of(runCheck({ path: "src/u.test.ts", base, head, diff }))).toEqual([]);
  });

  it("a test moved out of a filtered loop gives no TI03 finding", () => {
    const base = fixture("test-integrity/TI03/warn-moved-into-filtered-loop/head.ts");
    const head = fixture("test-integrity/TI03/warn-moved-into-filtered-loop/base.ts");
    const diff = [
      "diff --git a/src/math.test.ts b/src/math.test.ts",
      "--- a/src/math.test.ts",
      "+++ b/src/math.test.ts",
      "@@ -9,4 +8,0 @@",
      "-",
      '-  it("standalone", () => {',
      "-    expect(1 + 1).toBe(2);",
      "-  });",
      "@@ -13,0 +10,4 @@",
      "+",
      '+it("standalone", () => {',
      "+  expect(1 + 1).toBe(2);",
      "+});",
      "",
    ].join("\n");
    expect(ti03Of(runCheck({ path: "src/math.test.ts", base, head, diff }))).toEqual([]);
  });

  it("fixture pass-new-test-in-existing-filtered-loop: a new test added to a filtered loop the change left alone gives no TI03 finding", () => {
    expect(ti03FromFixture("pass-new-test-in-existing-filtered-loop")).toEqual([]);
  });

  it("a test moved under a while loop is a conditional skip, as under an if", () => {
    const base = ['test("a", () => { expect(1).toBe(1); });', ""].join("\n");
    const head = ["while (process.env.SLOW) {", '  test("a", () => { expect(1).toBe(1); });', "  break;", "}", ""].join(
      "\n",
    );
    const diff = [
      "diff --git a/src/w.test.ts b/src/w.test.ts",
      "--- a/src/w.test.ts",
      "+++ b/src/w.test.ts",
      "@@ -1 +1,4 @@",
      '-test("a", () => { expect(1).toBe(1); });',
      "+while (process.env.SLOW) {",
      '+  test("a", () => { expect(1).toBe(1); });',
      "+  break;",
      "+}",
      "",
    ].join("\n");
    const signals = ti03Of(runCheck({ path: "src/w.test.ts", base, head, diff }));
    expect(signals).toHaveLength(1);
    expect(signals[0]?.line).toBe(2);
    expect(signals[0]?.detail).toBe(CONDITIONAL_DETAIL);
  });
});
